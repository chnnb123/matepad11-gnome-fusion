#!/usr/bin/env python3
"""Ensure MatePad 11 built-in display starts in landscape on GNOME login.

Zero-sudo, zero-third-party-dependency guard using org.gnome.Mutter.DisplayConfig
over the session D-Bus (PyGObject Gio/GLib) and read-only checks against
org.gnome.settings-daemon.peripherals.touchscreen (orientation-lock),
~/.config/monitors.xml, and net.hadess.SensorProxy.

Always uses ApplyMonitorsConfig method=1 (TEMPORARY) for unattended silent
application (no 20-second confirmation popup / auto-revert, does not write
monitors.xml, and never modifies orientation-lock).
"""

from __future__ import annotations

import argparse
import inspect
import math
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Optional, Sequence

DISPLAY_CONFIG_BUS = "org.gnome.Mutter.DisplayConfig"
DISPLAY_CONFIG_PATH = "/org/gnome/Mutter/DisplayConfig"
DISPLAY_CONFIG_IFACE = "org.gnome.Mutter.DisplayConfig"

SENSOR_PROXY_BUS = "net.hadess.SensorProxy"
SENSOR_PROXY_PATH = "/net/hadess/SensorProxy"
SENSOR_PROXY_IFACE = "net.hadess.SensorProxy"

TOUCHSCREEN_SCHEMA = "org.gnome.settings-daemon.peripherals.touchscreen"
ORIENTATION_LOCK_KEY = "orientation-lock"

LANDSCAPE_TRANSFORMS = (1, 3)
PORTRAIT_TRANSFORMS = (0, 2)
TARGET_LANDSCAPE_TRANSFORM = 3  # 270 deg ("right"), matches monitors.xml & right-up

# Mutter 46.2: method=1 (TEMPORARY) applies silently with no 20s confirmation dialog.
APPLY_METHOD_TEMPORARY = 1

PORTRAIT_SENSOR_ORIENTATIONS = ("normal", "bottom-up")
LANDSCAPE_SENSOR_ORIENTATIONS = ("right-up", "left-up")
UNKNOWN_SENSOR_ORIENTATIONS = (None, "", "undefined")

SCALE_MATCH_EPS = 1e-4
ADJACENCY_EPS_PX = 2

DEFAULT_DBUS_CALL_CAP_MS = 5000
DEFAULT_SENSOR_CALL_CAP_MS = 2000

TRANSIENT_DBUS_ERROR_TOKENS = (
    "ServiceUnknown",
    "NameHasNoOwner",
    "NoReply",
    "UnknownObject",
    "UnknownMethod",
    "UnknownInterface",
    "TimedOut",
    "Timeout",
)

INVALID_ARGS_ERROR_TOKENS = (
    "InvalidArgs",
    "InvalidArgument",
    "Invalid arguments",
)

# Mutter 46.2 (meta-monitor-manager.c:2553-2558): ApplyMonitorsConfig returns remote error
# org.freedesktop.DBus.Error.AccessDenied with exact body
# "The requested configuration is based on stale information" on outdated serial.
# Only matched on ApplyMonitorsConfig failures (never on ApplyMonitorsConfigAllowed).
MUTTER_STALE_CONFIG_RE = re.compile(
    r"^(?:g-dbus-error-quark:\s*)?"
    r"(?:GDBus\.Error:)?"
    r"(?:org\.freedesktop\.DBus\.Error\.)?AccessDenied:\s*"
    r"The requested configuration is based on stale information"
    r"(?:\s*\(\d+\))?\s*$"
)


class DisplayConfigUnavailableError(RuntimeError):
    """Raised when DisplayConfig cannot be reached yet or global timeout expires."""


@dataclass(frozen=True)
class SavedMonitorConfig:
    connector: str
    vendor: str
    product: str
    serial: str
    scale: Optional[float]
    rotation: Optional[str]


@dataclass(frozen=True)
class LogicalRect:
    x: int
    y: int
    w: int
    h: int


@dataclass(frozen=True)
class ActionPlan:
    status: str  # "noop", "apply", "skip"
    reason: str
    builtin_connector: Optional[str] = None
    current_transform: Optional[int] = None
    target_transform: Optional[int] = None
    current_scale: Optional[float] = None
    target_scale: Optional[float] = None
    current_mode_id: Optional[str] = None
    orientation_lock: Optional[bool] = None
    sensor_orientation: Optional[str] = None
    apply_method: Optional[int] = None
    serial: Optional[int] = None
    logical_monitors_payload: Optional[list[tuple[Any, ...]]] = None
    apply_properties: Optional[dict[str, tuple[str, Any]]] = None


def _unwrap(value: Any) -> Any:
    if hasattr(value, "unpack"):
        return value.unpack()
    return value


def _is_valid_positive_float(value: Any) -> bool:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return False
    return math.isfinite(num) and num > 0.0


def _is_invalid_args_error(exc: Exception) -> bool:
    msg = str(exc)
    return any(tok in msg for tok in INVALID_ARGS_ERROR_TOKENS)


def _is_stale_serial_error(exc: Exception) -> bool:
    """Match ONLY Mutter 46.2 ApplyMonitorsConfig AccessDenied + exact stale-config body."""
    if _is_invalid_args_error(exc):
        return False
    candidates = [str(exc)]
    msg_attr = getattr(exc, "message", None)
    if isinstance(msg_attr, str):
        candidates.append(msg_attr)
    return any(bool(MUTTER_STALE_CONFIG_RE.match(text.strip())) for text in candidates)


def compute_clamped_timeout_ms(
    deadline: float,
    monotonic_fn: Callable[[], float],
    cap_ms: int = DEFAULT_DBUS_CALL_CAP_MS,
) -> int:
    """Return remaining timeout in milliseconds clamped to cap_ms; raises if expired."""
    remaining_sec = deadline - monotonic_fn()
    if remaining_sec <= 0.0:
        raise DisplayConfigUnavailableError("global monotonic timeout reached")
    rem_ms = max(1, int(math.floor(remaining_sec * 1000.0)))
    return min(rem_ms, cap_ms) if cap_ms > 0 else rem_ms


def _invoke_with_optional_timeout(
    fn: Callable[..., Any],
    timeout_ms: int,
    *args: Any,
) -> Any:
    """Pass timeout_ms kwarg when supported by backend method (never double-invoke on error)."""
    accepts_timeout = False
    try:
        sig = inspect.signature(fn)
        accepts_timeout = "timeout_ms" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
    except (TypeError, ValueError):
        accepts_timeout = False
    if accepts_timeout:
        return fn(*args, timeout_ms=timeout_ms)
    return fn(*args)


def match_supported_scale(
    scale: Optional[float],
    supported_scales: Sequence[float],
    tolerance: float = SCALE_MATCH_EPS,
) -> Optional[float]:
    """Return the exact supported scale if `scale` is within tolerance, else None."""
    if not _is_valid_positive_float(scale) or not supported_scales:
        return None
    target = float(scale)  # type: ignore[arg-type]
    best = min(supported_scales, key=lambda s: abs(float(s) - target))
    if abs(float(best) - target) <= tolerance:
        return float(best)
    return None


def nearest_supported_scale(
    scale: Optional[float],
    supported_scales: Sequence[float],
) -> Optional[float]:
    """Return the closest valid entry in `supported_scales` to `scale`."""
    if not _is_valid_positive_float(scale):
        return None
    valid = [float(s) for s in supported_scales if _is_valid_positive_float(s)]
    if not valid:
        return float(scale)  # type: ignore[arg-type]
    target = float(scale)  # type: ignore[arg-type]
    return min(valid, key=lambda s: abs(s - target))


def read_saved_scale_from_monitors_xml(
    xml_path: str,
    active_specs: Sequence[tuple[str, str, str, str]],
    builtin_spec: tuple[str, str, str, str],
) -> Optional[float]:
    """Read the user's saved scale for the built-in monitor from monitors.xml."""
    if not xml_path or not os.path.isfile(xml_path):
        return None
    try:
        tree = ET.parse(xml_path)
        root = tree.getroot()
    except (OSError, ET.ParseError):
        return None

    active_spec_set = set(active_specs)
    active_connector_set = {s[0] for s in active_specs}
    builtin_connector = builtin_spec[0]

    candidates: list[tuple[int, float]] = []

    for config in root.findall("configuration"):
        entries: list[SavedMonitorConfig] = []
        for lm in config.findall("logicalmonitor"):
            scale_text = lm.findtext("scale")
            scale_val: Optional[float] = None
            if scale_text is not None and _is_valid_positive_float(scale_text.strip()):
                scale_val = float(scale_text.strip())
            rotation_text = lm.findtext("transform/rotation")
            rotation = rotation_text.strip() if rotation_text else None
            for mon in lm.findall("monitor"):
                spec_el = mon.find("monitorspec")
                if spec_el is None:
                    continue
                conn = (spec_el.findtext("connector") or "").strip()
                vend = (spec_el.findtext("vendor") or "").strip()
                prod = (spec_el.findtext("product") or "").strip()
                ser = (spec_el.findtext("serial") or "").strip()
                if not conn:
                    continue
                entries.append(SavedMonitorConfig(conn, vend, prod, ser, scale_val, rotation))

        if not entries:
            continue

        cfg_specs = {(e.connector, e.vendor, e.product, e.serial) for e in entries}
        cfg_connectors = {e.connector for e in entries}

        builtin_entry: Optional[SavedMonitorConfig] = None
        for entry in entries:
            if (entry.connector, entry.vendor, entry.product, entry.serial) == builtin_spec:
                builtin_entry = entry
                break
        if builtin_entry is None:
            for entry in entries:
                if entry.connector == builtin_connector:
                    builtin_entry = entry
                    break
        if builtin_entry is None or builtin_entry.scale is None:
            continue

        is_landscape = builtin_entry.rotation in ("right", "left")
        if cfg_specs == active_spec_set:
            rank = 0 if is_landscape else 1
        elif cfg_connectors == active_connector_set:
            rank = 2 if is_landscape else 3
        elif (
            builtin_entry.connector,
            builtin_entry.vendor,
            builtin_entry.product,
            builtin_entry.serial,
        ) == builtin_spec:
            rank = 4 if is_landscape else 5
        else:
            rank = 6 if is_landscape else 7
        candidates.append((rank, builtin_entry.scale))

    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0])
    return candidates[0][1]


def select_mode(modes: Sequence[tuple[Any, ...]]) -> Optional[tuple[Any, ...]]:
    """Select active mode (is-current -> is-preferred -> first mode)."""
    if not modes:
        return None
    for mode in modes:
        props = mode[6] if len(mode) > 6 and isinstance(mode[6], dict) else {}
        if bool(_unwrap(props.get("is-current", False))):
            return mode
    for mode in modes:
        props = mode[6] if len(mode) > 6 and isinstance(mode[6], dict) else {}
        if bool(_unwrap(props.get("is-preferred", False))):
            return mode
    return modes[0]


def choose_target_scale(
    current_scale: float,
    preferred_scale: float,
    supported_scales: Sequence[float],
    saved_scale: Optional[float],
) -> float:
    """Preserve valid user scale; recover saved monitors.xml scale if portrait fallback lost it."""
    matched_current = match_supported_scale(current_scale, supported_scales)
    snapped_saved = nearest_supported_scale(saved_scale, supported_scales)
    matched_preferred = nearest_supported_scale(preferred_scale, supported_scales)

    if matched_current is not None:
        is_fallback_default = (
            abs(matched_current - 1.0) <= SCALE_MATCH_EPS
            or (
                matched_preferred is not None
                and abs(matched_current - matched_preferred) <= SCALE_MATCH_EPS
            )
        )
        if (
            is_fallback_default
            and snapped_saved is not None
            and abs(snapped_saved - matched_current) > SCALE_MATCH_EPS
        ):
            return snapped_saved
        return matched_current

    if snapped_saved is not None:
        return snapped_saved
    if matched_preferred is not None:
        return matched_preferred
    if supported_scales:
        valid = [float(s) for s in supported_scales if _is_valid_positive_float(s)]
        if valid:
            return valid[0]
    return 1.0


def _logical_dimensions(
    mode_width: int,
    mode_height: int,
    scale: float,
    transform: int,
    layout_mode: int,
) -> tuple[int, int]:
    """Compute logical monitor width/height for a given transform and layout mode."""
    rotated = (transform % 4) in (1, 3)
    phys_w = mode_height if rotated else mode_width
    phys_h = mode_width if rotated else mode_height
    if layout_mode == 1 and scale > 0:
        return (int(round(phys_w / scale)), int(round(phys_h / scale)))
    return (int(phys_w), int(phys_h))


def _rects_overlap(a: LogicalRect, b: LogicalRect) -> bool:
    return (
        a.x < b.x + b.w
        and b.x < a.x + a.w
        and a.y < b.y + b.h
        and b.y < a.y + a.h
    )


def _rects_touch_edge(a: LogicalRect, b: LogicalRect) -> bool:
    """Return True iff rectangles share a positive-length horizontal or vertical edge."""
    horiz_touch = (a.x + a.w == b.x) or (b.x + b.w == a.x)
    vert_overlap = min(a.y + a.h, b.y + b.h) > max(a.y, b.y)
    if horiz_touch and vert_overlap:
        return True

    vert_touch = (a.y + a.h == b.y) or (b.y + b.h == a.y)
    horiz_overlap = min(a.x + a.w, b.x + b.w) > max(a.x, b.x)
    if vert_touch and horiz_overlap:
        return True

    return False


def validate_logical_layout(
    logical_entries: Sequence[dict[str, Any]],
    monitors_by_spec: dict[tuple[str, str, str, str], dict[str, Any]],
    monitors_by_connector: dict[str, dict[str, Any]],
    layout_mode: int,
) -> Optional[str]:
    """Strictly validate multi-monitor layout invariants; return error string or None if valid."""
    if not logical_entries:
        return "empty logical monitor list"

    primary_count = sum(1 for entry in logical_entries if entry["primary"])
    if primary_count != 1:
        return f"expected exactly 1 primary logical monitor, found {primary_count}"

    rects: list[LogicalRect] = []
    for entry in logical_entries:
        specs = entry["specs"]
        if len(specs) != 1:
            return f"mirrored/shared logical monitor ({len(specs)} outputs) not modified"
        spec = specs[0]
        minfo = monitors_by_spec.get(spec) or monitors_by_connector.get(spec[0])
        if minfo is None or minfo["mode"] is None:
            return f"monitor {spec[0]} missing active mode"
        mode = minfo["mode"]
        supported_scales = [float(s) for s in (mode[5] or [])]
        if match_supported_scale(entry["scale"], supported_scales) is None:
            return (
                f"monitor {spec[0]} scale {entry['scale']} not in supported_scales"
            )
        w, h = _logical_dimensions(
            int(mode[1]),
            int(mode[2]),
            float(entry["scale"]),
            int(entry["transform"]),
            layout_mode,
        )
        if w <= 0 or h <= 0:
            return f"monitor {spec[0]} computed invalid logical size {w}x{h}"
        rects.append(LogicalRect(int(entry["x"]), int(entry["y"]), w, h))

    n = len(rects)
    if n == 1:
        return None

    for i in range(n):
        for j in range(i + 1, n):
            if _rects_overlap(rects[i], rects[j]):
                return (
                    f"logical monitors {i} ({rects[i]}) and {j} ({rects[j]}) overlap"
                )

    visited = {0}
    queue: deque[int] = deque([0])
    while queue:
        cur = queue.popleft()
        for nxt in range(n):
            if nxt not in visited and _rects_touch_edge(rects[cur], rects[nxt]):
                visited.add(nxt)
                queue.append(nxt)

    if len(visited) != n:
        return (
            f"logical monitors are not contiguous/edge-adjacent after rotation "
            f"(connected {len(visited)}/{n}: {rects})"
        )

    return None


def _adjust_external_positions(
    logical_entries: list[dict[str, Any]],
    builtin_index: int,
    old_w: int,
    old_h: int,
    new_w: int,
    new_h: int,
) -> None:
    """Shift adjacent right/bottom external monitors by built-in size delta."""
    if len(logical_entries) <= 1:
        return
    dx = new_w - old_w
    dy = new_h - old_h
    if dx == 0 and dy == 0:
        return

    builtin = logical_entries[builtin_index]
    bx = builtin["x"]
    by = builtin["y"]
    old_right = bx + old_w
    old_bottom = by + old_h

    has_right_neighbor = any(
        idx != builtin_index and abs(entry["x"] - old_right) <= ADJACENCY_EPS_PX
        for idx, entry in enumerate(logical_entries)
    )
    has_bottom_neighbor = any(
        idx != builtin_index and abs(entry["y"] - old_bottom) <= ADJACENCY_EPS_PX
        for idx, entry in enumerate(logical_entries)
    )

    for idx, entry in enumerate(logical_entries):
        if idx == builtin_index:
            continue
        ox = entry["x"]
        oy = entry["y"]
        if has_right_neighbor and ox >= old_right - ADJACENCY_EPS_PX:
            entry["x"] = ox + dx
        if has_bottom_neighbor and oy >= old_bottom - ADJACENCY_EPS_PX:
            entry["y"] = oy + dy


def evaluate_sensor_policy(
    orientation_lock: bool,
    sensor_orientation: Optional[str],
) -> Optional[str]:
    """Return skip reason if sensor policy forbids rotating, else None to allow apply."""
    if orientation_lock:
        return None
    if sensor_orientation in PORTRAIT_SENSOR_ORIENTATIONS:
        return (
            f"orientation-lock=False and sensor reports active portrait hold "
            f"({sensor_orientation}); skipping with zero ApplyMonitorsConfig calls"
        )
    if sensor_orientation in UNKNOWN_SENSOR_ORIENTATIONS:
        return (
            f"orientation-lock=False and sensor remains unknown ({sensor_orientation}); "
            f"skipping safely to avoid fighting user orientation"
        )
    return None


def plan_display_action(
    state: tuple[Any, ...],
    orientation_lock: bool,
    monitors_xml_path: str,
    sensor_orientation: Optional[str] = "right-up",
    target_transform: int = TARGET_LANDSCAPE_TRANSFORM,
) -> ActionPlan:
    """Pure decision function: inspect GetCurrentState output and build an ActionPlan."""
    if not isinstance(state, (tuple, list)) or len(state) < 4:
        return ActionPlan(status="skip", reason="unexpected DisplayConfig state structure")

    serial = int(state[0])
    monitors_raw = state[1] or []
    logical_monitors_raw = state[2] or []
    state_props_raw = state[3] if isinstance(state[3], dict) else {}
    state_props = {k: _unwrap(v) for k, v in state_props_raw.items()}

    if not monitors_raw or not logical_monitors_raw:
        return ActionPlan(status="skip", reason="no active monitors in DisplayConfig state")

    monitors_by_spec: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    monitors_by_connector: dict[str, dict[str, Any]] = {}
    builtin_spec: Optional[tuple[str, str, str, str]] = None

    for mon in monitors_raw:
        spec_raw, modes_raw, mprops_raw = mon[0], mon[1], mon[2]
        spec = (
            str(spec_raw[0]),
            str(spec_raw[1]),
            str(spec_raw[2]),
            str(spec_raw[3]),
        )
        mprops = {k: _unwrap(v) for k, v in (mprops_raw or {}).items()}
        selected_mode = select_mode(modes_raw or [])
        info = {
            "spec": spec,
            "modes": modes_raw or [],
            "mode": selected_mode,
            "props": mprops,
            "is_builtin": bool(mprops.get("is-builtin", False)),
        }
        monitors_by_spec[spec] = info
        monitors_by_connector[spec[0]] = info
        if info["is_builtin"] and builtin_spec is None:
            builtin_spec = spec

    if builtin_spec is None:
        return ActionPlan(status="skip", reason="no built-in display found")

    builtin_info = monitors_by_spec[builtin_spec]
    builtin_mode = builtin_info["mode"]
    if builtin_mode is None:
        return ActionPlan(
            status="skip",
            reason=f"built-in display {builtin_spec[0]} has no active/available mode",
            builtin_connector=builtin_spec[0],
        )

    builtin_mode_id = str(builtin_mode[0])
    builtin_mode_w = int(builtin_mode[1])
    builtin_mode_h = int(builtin_mode[2])
    builtin_pref_scale = float(builtin_mode[4])
    builtin_supported_scales = [float(s) for s in (builtin_mode[5] or [])]

    builtin_lm_idx: Optional[int] = None
    active_specs: list[tuple[str, str, str, str]] = []
    parsed_logical: list[dict[str, Any]] = []

    for idx, lm in enumerate(logical_monitors_raw):
        x, y, scale, transform, primary, lm_specs_raw = (
            int(lm[0]),
            int(lm[1]),
            float(lm[2]),
            int(lm[3]),
            bool(lm[4]),
            lm[5] or [],
        )
        lm_specs = [
            (str(s[0]), str(s[1]), str(s[2]), str(s[3]))
            for s in lm_specs_raw
        ]
        active_specs.extend(lm_specs)
        contains_builtin = any(
            s == builtin_spec or s[0] == builtin_spec[0] for s in lm_specs
        )
        if contains_builtin and builtin_lm_idx is None:
            builtin_lm_idx = idx
        parsed_logical.append(
            {
                "x": x,
                "y": y,
                "scale": scale,
                "transform": transform,
                "primary": primary,
                "specs": lm_specs,
            }
        )

    if builtin_lm_idx is None:
        return ActionPlan(
            status="skip",
            reason=f"built-in display {builtin_spec[0]} is not active in any logical monitor",
            builtin_connector=builtin_spec[0],
        )

    builtin_lm = parsed_logical[builtin_lm_idx]
    cur_transform = builtin_lm["transform"]
    cur_scale = builtin_lm["scale"]
    matched_cur_scale = match_supported_scale(cur_scale, builtin_supported_scales)

    if cur_transform in LANDSCAPE_TRANSFORMS and matched_cur_scale is not None:
        return ActionPlan(
            status="noop",
            reason=(
                f"{builtin_spec[0]} already landscape "
                f"(transform={cur_transform}, scale={matched_cur_scale}, mode={builtin_mode_id})"
            ),
            builtin_connector=builtin_spec[0],
            current_transform=cur_transform,
            target_transform=cur_transform,
            current_scale=cur_scale,
            target_scale=matched_cur_scale,
            current_mode_id=builtin_mode_id,
            orientation_lock=orientation_lock,
            sensor_orientation=sensor_orientation,
            serial=serial,
        )

    if cur_transform not in PORTRAIT_TRANSFORMS:
        return ActionPlan(
            status="skip",
            reason=(
                f"{builtin_spec[0]} has non-standard transform={cur_transform} "
                f"(scale={cur_scale}); leaving untouched"
            ),
            builtin_connector=builtin_spec[0],
            current_transform=cur_transform,
            current_scale=cur_scale,
            current_mode_id=builtin_mode_id,
            orientation_lock=orientation_lock,
            sensor_orientation=sensor_orientation,
            serial=serial,
        )

    for entry in parsed_logical:
        if len(entry["specs"]) > 1:
            return ActionPlan(
                status="skip",
                reason=(
                    f"mirrored/shared logical monitor detected ({len(entry['specs'])} monitors); "
                    "skipping safely without altering display topology"
                ),
                builtin_connector=builtin_spec[0],
                current_transform=cur_transform,
                current_scale=cur_scale,
                current_mode_id=builtin_mode_id,
                orientation_lock=orientation_lock,
                sensor_orientation=sensor_orientation,
                serial=serial,
            )

    policy_skip = evaluate_sensor_policy(orientation_lock, sensor_orientation)
    if policy_skip is not None:
        return ActionPlan(
            status="skip",
            reason=policy_skip,
            builtin_connector=builtin_spec[0],
            current_transform=cur_transform,
            current_scale=cur_scale,
            current_mode_id=builtin_mode_id,
            orientation_lock=orientation_lock,
            sensor_orientation=sensor_orientation,
            serial=serial,
        )

    saved_scale = read_saved_scale_from_monitors_xml(
        monitors_xml_path, active_specs, builtin_spec
    )
    target_scale = choose_target_scale(
        current_scale=cur_scale,
        preferred_scale=builtin_pref_scale,
        supported_scales=builtin_supported_scales,
        saved_scale=saved_scale,
    )

    layout_mode = int(state_props.get("layout-mode", 1))
    old_w, old_h = _logical_dimensions(
        builtin_mode_w, builtin_mode_h, cur_scale, cur_transform, layout_mode
    )
    new_w, new_h = _logical_dimensions(
        builtin_mode_w, builtin_mode_h, target_scale, target_transform, layout_mode
    )

    builtin_lm["transform"] = int(target_transform)
    builtin_lm["scale"] = float(target_scale)

    _adjust_external_positions(
        parsed_logical, builtin_lm_idx, old_w, old_h, new_w, new_h
    )

    layout_err = validate_logical_layout(
        parsed_logical, monitors_by_spec, monitors_by_connector, layout_mode
    )
    if layout_err is not None:
        return ActionPlan(
            status="skip",
            reason=f"multi-monitor layout safety check skipped apply: {layout_err}",
            builtin_connector=builtin_spec[0],
            current_transform=cur_transform,
            current_scale=cur_scale,
            current_mode_id=builtin_mode_id,
            orientation_lock=orientation_lock,
            sensor_orientation=sensor_orientation,
            serial=serial,
        )

    payload_logical: list[tuple[Any, ...]] = []
    for entry in parsed_logical:
        mon_tuples: list[tuple[str, str, dict[str, tuple[str, Any]]]] = []
        for spec in entry["specs"]:
            minfo = monitors_by_spec.get(spec) or monitors_by_connector.get(spec[0])
            if minfo is None or minfo["mode"] is None:
                return ActionPlan(
                    status="skip",
                    reason=f"monitor {spec[0]} missing active mode; aborting apply safely",
                    builtin_connector=builtin_spec[0],
                    current_transform=cur_transform,
                    current_scale=cur_scale,
                    current_mode_id=builtin_mode_id,
                    orientation_lock=orientation_lock,
                    sensor_orientation=sensor_orientation,
                    serial=serial,
                )
            mon_apply_props: dict[str, tuple[str, Any]] = {}
            # Mutter 46.2 ApplyMonitorsConfig monitor property key is "underscanning"
            if bool(minfo["props"].get("is-underscanning", False)):
                mon_apply_props["underscanning"] = ("b", True)
            mon_tuples.append((spec[0], str(minfo["mode"][0]), mon_apply_props))

        payload_logical.append(
            (
                int(entry["x"]),
                int(entry["y"]),
                float(entry["scale"]),
                int(entry["transform"]),
                bool(entry["primary"]),
                mon_tuples,
            )
        )

    apply_props: dict[str, tuple[str, Any]] = {}
    if bool(state_props.get("supports-changing-layout-mode", False)) and "layout-mode" in state_props:
        apply_props["layout-mode"] = ("u", layout_mode)

    method = APPLY_METHOD_TEMPORARY

    return ActionPlan(
        status="apply",
        reason=(
            f"{builtin_spec[0]} is portrait (transform={cur_transform}, scale={cur_scale}); "
            f"will apply transform={target_transform}, scale={target_scale}, "
            f"mode={builtin_mode_id}, method=TEMPORARY(1) "
            f"(silent temporary apply; orientation-lock={orientation_lock}, "
            f"sensor={sensor_orientation}, logical_monitors={len(payload_logical)})"
        ),
        builtin_connector=builtin_spec[0],
        current_transform=cur_transform,
        target_transform=target_transform,
        current_scale=cur_scale,
        target_scale=target_scale,
        current_mode_id=builtin_mode_id,
        orientation_lock=orientation_lock,
        sensor_orientation=sensor_orientation,
        apply_method=method,
        serial=serial,
        logical_monitors_payload=payload_logical,
        apply_properties=apply_props,
    )


class GioDisplayBackend:
    """Real D-Bus / GSettings backend powered by system python3-gi (no pip deps).

    Every synchronous D-Bus call clamps timeout_msec to remaining time before `deadline`.
    Permission checks are strictly fail-closed (any error -> False).
    """

    def __init__(
        self,
        deadline: Optional[float] = None,
        default_timeout_ms: int = DEFAULT_DBUS_CALL_CAP_MS,
        monotonic_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._deadline = deadline
        self._default_timeout_ms = default_timeout_ms
        self._monotonic_fn = monotonic_fn

        if self._deadline is not None and self._monotonic_fn() >= self._deadline:
            raise DisplayConfigUnavailableError("global monotonic timeout reached before D-Bus init")

        from gi.repository import Gio, GLib  # type: ignore

        self._Gio = Gio
        self._GLib = GLib
        self._session_bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        if self._deadline is not None and self._monotonic_fn() >= self._deadline:
            raise DisplayConfigUnavailableError("global monotonic timeout reached after session bus init")
        try:
            self._system_bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        except Exception:
            self._system_bus = None

    def _effective_timeout_ms(
        self,
        timeout_ms: Optional[int],
        cap_ms: int = DEFAULT_DBUS_CALL_CAP_MS,
    ) -> int:
        bound = cap_ms if timeout_ms is None else min(cap_ms, max(1, int(timeout_ms)))
        if self._deadline is not None:
            return compute_clamped_timeout_ms(self._deadline, self._monotonic_fn, bound)
        return bound

    def _is_transient_error(self, exc: Exception) -> bool:
        msg = str(exc)
        return any(tok in msg for tok in TRANSIENT_DBUS_ERROR_TOKENS)

    def get_current_state(self, timeout_ms: Optional[int] = None) -> tuple[Any, ...]:
        eff_ms = self._effective_timeout_ms(timeout_ms, self._default_timeout_ms)
        try:
            res = self._session_bus.call_sync(
                DISPLAY_CONFIG_BUS,
                DISPLAY_CONFIG_PATH,
                DISPLAY_CONFIG_IFACE,
                "GetCurrentState",
                None,
                None,
                self._Gio.DBusCallFlags.NONE,
                eff_ms,
                None,
            )
            return res.unpack()
        except Exception as exc:
            if self._is_transient_error(exc):
                raise DisplayConfigUnavailableError(str(exc)) from exc
            raise

    def get_apply_allowed(self, timeout_ms: Optional[int] = None) -> bool:
        """Fail-closed permission check: AccessDenied or ANY exception returns False."""
        try:
            eff_ms = self._effective_timeout_ms(timeout_ms, self._default_timeout_ms)
            res = self._session_bus.call_sync(
                DISPLAY_CONFIG_BUS,
                DISPLAY_CONFIG_PATH,
                "org.freedesktop.DBus.Properties",
                "Get",
                self._GLib.Variant("(ss)", (DISPLAY_CONFIG_IFACE, "ApplyMonitorsConfigAllowed")),
                None,
                self._Gio.DBusCallFlags.NONE,
                eff_ms,
                None,
            )
            unpacked = res.unpack()
            return bool(_unwrap(unpacked[0]))
        except Exception:
            return False

    def apply_monitors_config(
        self,
        serial: int,
        method: int,
        logical_monitors: list[tuple[Any, ...]],
        properties: dict[str, tuple[str, Any]],
        timeout_ms: Optional[int] = None,
    ) -> None:
        GLib = self._GLib
        encoded_lms = []
        for x, y, scale, transform, primary, mons in logical_monitors:
            encoded_mons = []
            for connector, mode_id, mprops in mons:
                encoded_mprops = {
                    k: GLib.Variant(sig, val) for k, (sig, val) in mprops.items()
                }
                encoded_mons.append((connector, mode_id, encoded_mprops))
            encoded_lms.append((x, y, scale, transform, primary, encoded_mons))

        encoded_props = {
            k: GLib.Variant(sig, val) for k, (sig, val) in properties.items()
        }
        variant = GLib.Variant(
            "(uua(iiduba(ssa{sv}))a{sv})",
            (serial, method, encoded_lms, encoded_props),
        )
        eff_ms = self._effective_timeout_ms(timeout_ms, self._default_timeout_ms)
        self._session_bus.call_sync(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_IFACE,
            "ApplyMonitorsConfig",
            variant,
            None,
            self._Gio.DBusCallFlags.NONE,
            eff_ms,
            None,
        )

    def get_orientation_lock(self, timeout_ms: Optional[int] = None) -> bool:
        """Read-only lookup of touchscreen orientation-lock; never writes."""
        del timeout_ms  # GSettings local dconf lookup is synchronous in-process
        try:
            source = self._Gio.SettingsSchemaSource.get_default()
            if source is not None and source.lookup(TOUCHSCREEN_SCHEMA, True) is not None:
                settings = self._Gio.Settings.new(TOUCHSCREEN_SCHEMA)
                return bool(settings.get_boolean(ORIENTATION_LOCK_KEY))
        except Exception:
            pass
        return False

    def get_sensor_orientation(self, timeout_ms: Optional[int] = None) -> Optional[str]:
        """Read-only lookup of net.hadess.SensorProxy AccelerometerOrientation."""
        if self._system_bus is None:
            return None
        try:
            eff_ms = self._effective_timeout_ms(timeout_ms, DEFAULT_SENSOR_CALL_CAP_MS)
            res = self._system_bus.call_sync(
                SENSOR_PROXY_BUS,
                SENSOR_PROXY_PATH,
                "org.freedesktop.DBus.Properties",
                "Get",
                self._GLib.Variant("(ss)", (SENSOR_PROXY_IFACE, "AccelerometerOrientation")),
                None,
                self._Gio.DBusCallFlags.NONE,
                eff_ms,
                None,
            )
            unpacked = res.unpack()
            val = _unwrap(unpacked[0])
            return str(val) if val is not None else None
        except Exception:
            return None


def _sleep_bounded(
    duration_sec: float,
    deadline: float,
    sleep_fn: Callable[[float], None],
    monotonic_fn: Callable[[], float],
) -> bool:
    """Sleep up to duration_sec without exceeding deadline; returns False if expired."""
    remaining = deadline - monotonic_fn()
    if remaining <= 0.0:
        return False
    if duration_sec > 0.0:
        sleep_fn(min(duration_sec, remaining))
    return monotonic_fn() < deadline


def wait_for_display_state(
    backend: Any,
    deadline: float,
    interval_sec: float,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    log_fn: Callable[[str], None] = print,
) -> tuple[Any, ...]:
    """Poll GetCurrentState until DisplayConfig is ready or global deadline expires."""
    attempts = 0
    last_err: Optional[str] = None

    while True:
        attempts += 1
        try:
            call_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
            state = _invoke_with_optional_timeout(backend.get_current_state, call_ms)
            if (
                isinstance(state, (tuple, list))
                and len(state) >= 4
                and state[1]
                and state[2]
            ):
                if attempts > 1:
                    log_fn(f"DisplayConfig ready after {attempts} attempts")
                return state
            last_err = "DisplayConfig returned empty monitors/logical_monitors"
        except DisplayConfigUnavailableError as exc:
            last_err = str(exc)

        remaining = deadline - monotonic_fn()
        if remaining <= 0.0:
            raise DisplayConfigUnavailableError(
                f"DisplayConfig not ready before deadline "
                f"({attempts} attempts; last error: {last_err})"
            )
        sleep_fn(min(interval_sec, remaining))


def sample_sensor_orientation(
    backend: Any,
    deadline: float,
    max_samples: int = 3,
    sample_interval_sec: float = 0.3,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
) -> tuple[Optional[str], bool]:
    """Read sensor orientation; if unknown/undefined, briefly stabilize within global deadline."""
    call_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS)
    val = _invoke_with_optional_timeout(backend.get_sensor_orientation, call_ms)
    if val not in UNKNOWN_SENSOR_ORIENTATIONS:
        return (val, False)
    waited = False
    for _ in range(max(0, max_samples - 1)):
        remaining = deadline - monotonic_fn()
        if remaining <= 0.0:
            break
        sleep_fn(min(sample_interval_sec, remaining))
        waited = True
        if monotonic_fn() >= deadline:
            break
        call_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS)
        val = _invoke_with_optional_timeout(backend.get_sensor_orientation, call_ms)
        if val not in UNKNOWN_SENSOR_ORIENTATIONS:
            return (val, waited)
    return (val, waited)


def _check_apply_allowed_fail_closed(
    backend: Any,
    deadline: float,
    monotonic_fn: Callable[[], float],
) -> tuple[bool, Optional[str]]:
    """Fail-closed permission lookup: AccessDenied or ANY exception denies apply."""
    call_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
    if not hasattr(backend, "get_apply_allowed"):
        return (False, "backend missing get_apply_allowed (fail-closed)")
    try:
        allowed = bool(_invoke_with_optional_timeout(backend.get_apply_allowed, call_ms))
        return (allowed, None if allowed else "ApplyMonitorsConfigAllowed=false")
    except Exception as exc:
        return (False, f"ApplyMonitorsConfigAllowed query failed (fail-closed): {exc}")


def _is_builtin_portrait(state: tuple[Any, ...]) -> bool:
    probe = plan_display_action(
        state=state,
        orientation_lock=True,
        monitors_xml_path="",
        sensor_orientation="right-up",
    )
    return probe.current_transform in PORTRAIT_TRANSFORMS


def _prepare_apply_strict(
    backend: Any,
    monitors_xml_path: str,
    deadline: float,
    sensor_samples: int,
    sensor_sample_interval_sec: float,
    sleep_fn: Callable[[float], None],
    monotonic_fn: Callable[[], float],
    reuse_topology: Optional[tuple[Any, ...]] = None,
) -> ActionPlan:
    """Strictly ordered pre-send verification right before ApplyMonitorsConfig:

      1) Check ApplyMonitorsConfigAllowed (fail-closed on AccessDenied / any error)
      2) Refresh DisplayConfig topology (GetCurrentState) + deadline check
      3) Immediately before send: re-read orientation-lock & AccelerometerOrientation
         (with bounded stabilization if sensor is unknown, then final re-verification)
    """
    if monotonic_fn() >= deadline:
        raise DisplayConfigUnavailableError("global monotonic timeout reached before permission check")

    # Step 1: Permission check (fail-closed)
    allowed, deny_reason = _check_apply_allowed_fail_closed(backend, deadline, monotonic_fn)
    if monotonic_fn() >= deadline:
        raise DisplayConfigUnavailableError("global monotonic timeout reached after permission check")
    if not allowed:
        return ActionPlan(
            status="skip",
            reason=f"permission check denied ({deny_reason}); skipping with zero ApplyMonitorsConfig calls",
        )

    # Step 2: Refresh topology (or use fresh topology just polled in the same instant)
    if reuse_topology is not None:
        state = reuse_topology
    else:
        topo_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
        state = _invoke_with_optional_timeout(backend.get_current_state, topo_ms)
    if monotonic_fn() >= deadline:
        raise DisplayConfigUnavailableError("global monotonic timeout reached after topology refresh")

    # Quick check if topology is no longer portrait (noop / no-builtin / mirrored)
    if not _is_builtin_portrait(state):
        lock_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
        orientation_lock = bool(_invoke_with_optional_timeout(backend.get_orientation_lock, lock_ms))
        sensor_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS)
        sensor_orientation = _invoke_with_optional_timeout(backend.get_sensor_orientation, sensor_ms)
        return plan_display_action(
            state=state,
            orientation_lock=orientation_lock,
            monitors_xml_path=monitors_xml_path,
            sensor_orientation=sensor_orientation,
        )

    # Step 3: Immediately before send, re-read orientation-lock & sensor orientation
    sensor_orientation, waited = sample_sensor_orientation(
        backend=backend,
        deadline=deadline,
        max_samples=sensor_samples,
        sample_interval_sec=sensor_sample_interval_sec,
        sleep_fn=sleep_fn,
        monotonic_fn=monotonic_fn,
    )
    if monotonic_fn() >= deadline:
        raise DisplayConfigUnavailableError("global monotonic timeout reached after sensor sampling")

    if waited:
        # After stabilization wait, re-verify strictly: (1) permission -> (2) topology -> (3) lock & sensor
        allowed2, deny_reason2 = _check_apply_allowed_fail_closed(backend, deadline, monotonic_fn)
        if monotonic_fn() >= deadline:
            raise DisplayConfigUnavailableError("global monotonic timeout reached after post-sample permission check")
        if not allowed2:
            return ActionPlan(
                status="skip",
                reason=f"post-sample permission denied ({deny_reason2}); skipping safely",
            )
        topo_ms2 = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
        state = _invoke_with_optional_timeout(backend.get_current_state, topo_ms2)
        if monotonic_fn() >= deadline:
            raise DisplayConfigUnavailableError("global monotonic timeout reached after post-sample topology refresh")
        sensor_ms2 = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS)
        sensor_orientation = _invoke_with_optional_timeout(backend.get_sensor_orientation, sensor_ms2)
        if monotonic_fn() >= deadline:
            raise DisplayConfigUnavailableError("global monotonic timeout reached after post-sample sensor read")

    lock_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
    orientation_lock = bool(_invoke_with_optional_timeout(backend.get_orientation_lock, lock_ms))
    if monotonic_fn() >= deadline:
        raise DisplayConfigUnavailableError("global monotonic timeout reached after orientation-lock read")

    return plan_display_action(
        state=state,
        orientation_lock=orientation_lock,
        monitors_xml_path=monitors_xml_path,
        sensor_orientation=sensor_orientation,
    )


def _execute_apply_with_global_retry_budget(
    backend: Any,
    plan: ActionPlan,
    monitors_xml_path: str,
    deadline: float,
    retry_budget: list[int],
    sensor_samples: int,
    sensor_sample_interval_sec: float,
    sleep_fn: Callable[[float], None],
    monotonic_fn: Callable[[], float],
    log_fn: Callable[[str], None],
    err_fn: Callable[[str], None],
) -> tuple[bool, int]:
    """Send ApplyMonitorsConfig; abort immediately on InvalidArgs; max 1 retry per entire run on confirmed stale serial."""
    assert plan.serial is not None
    assert plan.apply_method is not None
    assert plan.logical_monitors_payload is not None
    assert plan.apply_properties is not None

    if monotonic_fn() >= deadline:
        err_fn("ERROR: global monotonic timeout reached right before ApplyMonitorsConfig")
        return (False, 1)

    try:
        call_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
        _invoke_with_optional_timeout(
            backend.apply_monitors_config,
            call_ms,
            plan.serial,
            plan.apply_method,
            plan.logical_monitors_payload,
            plan.apply_properties,
        )
        return (True, 0)
    except Exception as exc:
        if _is_invalid_args_error(exc):
            err_fn(f"ERROR: ApplyMonitorsConfig rejected with InvalidArgs (no retry): {exc}")
            return (False, 1)
        if not _is_stale_serial_error(exc):
            err_fn(f"ERROR: ApplyMonitorsConfig failed (non-serial error, no retry): {exc}")
            return (False, 1)
        if retry_budget[0] <= 0:
            err_fn(f"ERROR: stale serial encountered but global retry budget exhausted: {exc}")
            return (False, 1)
        if monotonic_fn() >= deadline:
            err_fn(f"ERROR: stale serial and global monotonic timeout reached (no retry): {exc}")
            return (False, 1)

        retry_budget[0] -= 1
        log_fn(f"[apply] stale serial reported ({exc}); refreshing strictly for 1 allowed retry")

        try:
            fresh_plan = _prepare_apply_strict(
                backend=backend,
                monitors_xml_path=monitors_xml_path,
                deadline=deadline,
                sensor_samples=sensor_samples,
                sensor_sample_interval_sec=sensor_sample_interval_sec,
                sleep_fn=sleep_fn,
                monotonic_fn=monotonic_fn,
                reuse_topology=None,
            )
        except Exception as refresh_exc:
            err_fn(f"ERROR: refresh before stale-serial retry failed ({refresh_exc}); aborting")
            return (False, 1)

        if monotonic_fn() >= deadline:
            err_fn("ERROR: global monotonic timeout reached after stale-serial refresh; aborting retry")
            return (False, 1)

        if fresh_plan.status != "apply":
            log_fn(f"[apply] retry skipped after strict refresh: {fresh_plan.reason}")
            return (False, 0)

        if fresh_plan.serial is None or fresh_plan.serial == plan.serial:
            err_fn(
                f"ERROR: serial did not change ({fresh_plan.serial} == {plan.serial}); "
                "aborting without retry"
            )
            return (False, 1)

        assert fresh_plan.apply_method is not None
        assert fresh_plan.logical_monitors_payload is not None
        assert fresh_plan.apply_properties is not None
        try:
            retry_ms = compute_clamped_timeout_ms(deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS)
            _invoke_with_optional_timeout(
                backend.apply_monitors_config,
                retry_ms,
                fresh_plan.serial,
                fresh_plan.apply_method,
                fresh_plan.logical_monitors_payload,
                fresh_plan.apply_properties,
            )
            return (True, 0)
        except Exception as retry_exc:
            err_fn(f"ERROR: ApplyMonitorsConfig retry failed: {retry_exc}")
            return (False, 1)


def run_guard(
    backend: Any,
    apply: bool,
    monitors_xml_path: str,
    total_timeout_sec: float = 20.0,
    interval_sec: float = 0.25,
    sensor_samples: int = 3,
    sensor_sample_interval_sec: float = 0.3,
    recheck_delay_sec: float = 1.5,
    readonly_recheck_delay_sec: float = 0.3,
    deadline: Optional[float] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
    log_fn: Callable[[str], None] = print,
    err_fn: Callable[[str], None] = lambda msg: print(msg, file=sys.stderr),
) -> int:
    """Execute one guarded check/apply pass bounded by a unified global monotonic deadline."""
    effective_deadline = (
        deadline if deadline is not None else monotonic_fn() + max(0.0, total_timeout_sec)
    )
    # Single run-wide stale-serial retry budget (max 1 retry across the entire run)
    retry_budget = [1]

    try:
        initial_state = wait_for_display_state(
            backend=backend,
            deadline=effective_deadline,
            interval_sec=interval_sec,
            sleep_fn=sleep_fn,
            monotonic_fn=monotonic_fn,
            log_fn=log_fn,
        )
    except DisplayConfigUnavailableError as exc:
        err_fn(f"ERROR: {exc}")
        return 1
    except Exception as exc:
        err_fn(f"ERROR: failed to query DisplayConfig: {exc}")
        return 1

    # Fast read-only path when initial state is already landscape (no permission mutation, zero apply)
    if not _is_builtin_portrait(initial_state):
        try:
            lock_ms = compute_clamped_timeout_ms(
                effective_deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS
            )
            orientation_lock = bool(
                _invoke_with_optional_timeout(backend.get_orientation_lock, lock_ms)
            )
            sensor_ms = compute_clamped_timeout_ms(
                effective_deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS
            )
            sensor_orientation = _invoke_with_optional_timeout(
                backend.get_sensor_orientation, sensor_ms
            )
        except DisplayConfigUnavailableError as exc:
            err_fn(f"ERROR: {exc}")
            return 1
        plan = plan_display_action(
            state=initial_state,
            orientation_lock=orientation_lock,
            monitors_xml_path=monitors_xml_path,
            sensor_orientation=sensor_orientation,
        )
        mode_tag = "apply" if apply else "check"
        log_fn(
            f"[{mode_tag}] status={plan.status} sensor={plan.sensor_orientation} "
            f"orientation-lock={plan.orientation_lock} | {plan.reason}"
        )
        if (
            plan.status == "noop"
            and apply
            and readonly_recheck_delay_sec > 0
            and _sleep_bounded(readonly_recheck_delay_sec, effective_deadline, sleep_fn, monotonic_fn)
        ):
            try:
                ro_ms = compute_clamped_timeout_ms(
                    effective_deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS
                )
                ro_state = _invoke_with_optional_timeout(backend.get_current_state, ro_ms)
                ro_lock_ms = compute_clamped_timeout_ms(
                    effective_deadline, monotonic_fn, DEFAULT_DBUS_CALL_CAP_MS
                )
                ro_lock = bool(
                    _invoke_with_optional_timeout(backend.get_orientation_lock, ro_lock_ms)
                )
                ro_sensor_ms = compute_clamped_timeout_ms(
                    effective_deadline, monotonic_fn, DEFAULT_SENSOR_CALL_CAP_MS
                )
                ro_sensor = _invoke_with_optional_timeout(
                    backend.get_sensor_orientation, ro_sensor_ms
                )
                ro_plan = plan_display_action(
                    ro_state, ro_lock, monitors_xml_path, sensor_orientation=ro_sensor
                )
                log_fn(
                    f"[readonly-recheck] observed transform={ro_plan.current_transform} "
                    f"sensor={ro_sensor} orientation-lock={ro_lock} (read-only, no apply)"
                )
            except Exception as exc:
                log_fn(f"[readonly-recheck] skipped due to transient query/timeout: {exc}")
        return 0

    # Built-in is portrait: execute strict pre-send verification sequence:
    # (1) permission (fail-closed) -> (2) refresh topology -> (3) orientation-lock & sensor
    try:
        plan = _prepare_apply_strict(
            backend=backend,
            monitors_xml_path=monitors_xml_path,
            deadline=effective_deadline,
            sensor_samples=sensor_samples,
            sensor_sample_interval_sec=sensor_sample_interval_sec,
            sleep_fn=sleep_fn,
            monotonic_fn=monotonic_fn,
            reuse_topology=None,
        )
    except DisplayConfigUnavailableError as exc:
        err_fn(f"ERROR: {exc}")
        return 1
    except Exception as exc:
        err_fn(f"ERROR: failed during strict pre-apply verification: {exc}")
        return 1

    mode_tag = "apply" if apply else "check"
    log_fn(
        f"[{mode_tag}] status={plan.status} sensor={plan.sensor_orientation} "
        f"orientation-lock={plan.orientation_lock} | {plan.reason}"
    )

    if plan.status != "apply" or not apply:
        return 0

    applied, rc = _execute_apply_with_global_retry_budget(
        backend=backend,
        plan=plan,
        monitors_xml_path=monitors_xml_path,
        deadline=effective_deadline,
        retry_budget=retry_budget,
        sensor_samples=sensor_samples,
        sensor_sample_interval_sec=sensor_sample_interval_sec,
        sleep_fn=sleep_fn,
        monotonic_fn=monotonic_fn,
        log_fn=log_fn,
        err_fn=err_fn,
    )
    if rc != 0 or not applied:
        return rc

    log_fn(
        f"[apply] applied landscape via TEMPORARY(1) on {plan.builtin_connector} "
        f"(transform={plan.target_transform}, scale={plan.target_scale})"
    )

    if recheck_delay_sec > 0:
        if not _sleep_bounded(recheck_delay_sec, effective_deadline, sleep_fn, monotonic_fn):
            log_fn("[recheck] global timeout reached; skipping post-apply recheck")
            return 0

        try:
            recheck_plan = _prepare_apply_strict(
                backend=backend,
                monitors_xml_path=monitors_xml_path,
                deadline=effective_deadline,
                sensor_samples=sensor_samples,
                sensor_sample_interval_sec=sensor_sample_interval_sec,
                sleep_fn=sleep_fn,
                monotonic_fn=monotonic_fn,
                reuse_topology=None,
            )
        except DisplayConfigUnavailableError:
            log_fn("[recheck] global timeout reached during recheck; exiting gracefully")
            return 0
        except Exception as exc:
            log_fn(f"[recheck] skipped due to transient query error: {exc}")
            return 0

        if recheck_plan.status != "apply":
            log_fn(
                f"[recheck] status={recheck_plan.status} sensor={recheck_plan.sensor_orientation} "
                f"orientation-lock={recheck_plan.orientation_lock} | {recheck_plan.reason}"
            )
            return 0

        if monotonic_fn() >= effective_deadline:
            log_fn("[recheck] global timeout reached before re-apply; exiting gracefully")
            return 0

        re_applied, re_rc = _execute_apply_with_global_retry_budget(
            backend=backend,
            plan=recheck_plan,
            monitors_xml_path=monitors_xml_path,
            deadline=effective_deadline,
            retry_budget=retry_budget,
            sensor_samples=sensor_samples,
            sensor_sample_interval_sec=sensor_sample_interval_sec,
            sleep_fn=sleep_fn,
            monotonic_fn=monotonic_fn,
            log_fn=log_fn,
            err_fn=err_fn,
        )
        if re_rc != 0:
            return re_rc
        if re_applied:
            log_fn(
                f"[recheck] re-applied landscape via TEMPORARY(1) on {recheck_plan.builtin_connector} "
                f"(sensor={recheck_plan.sensor_orientation}, orientation-lock={recheck_plan.orientation_lock})"
            )

    return 0


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Ensure MatePad 11 built-in display starts in landscape on GNOME login."
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--check",
        action="store_true",
        help="Read-only check: print current DisplayConfig state and proposed action.",
    )
    group.add_argument(
        "--apply",
        action="store_true",
        help="Apply landscape orientation silently (TEMPORARY) if built-in display is portrait.",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=20.0,
        help="Unified global monotonic timeout in seconds across init, D-Bus calls, sampling, and recheck (default: 20.0).",
    )
    parser.add_argument(
        "--interval",
        type=float,
        default=0.25,
        help="Polling interval in seconds while waiting for DisplayConfig (default: 0.25).",
    )
    parser.add_argument(
        "--sensor-samples",
        type=int,
        default=3,
        help="Stabilization sample count when SensorProxy reports undefined (default: 3).",
    )
    parser.add_argument(
        "--sensor-sample-interval",
        type=float,
        default=0.3,
        help="Interval in seconds between sensor stabilization samples (default: 0.3).",
    )
    parser.add_argument(
        "--recheck-delay",
        type=float,
        default=1.5,
        help="Seconds to wait before post-apply recheck (default: 1.5; 0 to disable).",
    )
    parser.add_argument(
        "--readonly-recheck-delay",
        type=float,
        default=0.3,
        help="Seconds to wait for bounded read-only recheck when already landscape (default: 0.3; 0 to disable).",
    )
    parser.add_argument(
        "--monitors-xml",
        default=os.path.expanduser("~/.config/monitors.xml"),
        help="Path to GNOME monitors.xml for saved scale recovery.",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    apply_mode = bool(args.apply)

    # Establish unified monotonic deadline BEFORE any D-Bus connection or I/O
    deadline = time.monotonic() + max(0.0, args.timeout)

    try:
        backend = GioDisplayBackend(deadline=deadline)
    except Exception as exc:
        print(f"ERROR: cannot initialize D-Bus/Gio backend: {exc}", file=sys.stderr)
        return 1

    return run_guard(
        backend=backend,
        apply=apply_mode,
        monitors_xml_path=args.monitors_xml,
        total_timeout_sec=args.timeout,
        interval_sec=args.interval,
        sensor_samples=args.sensor_samples,
        sensor_sample_interval_sec=args.sensor_sample_interval,
        recheck_delay_sec=args.recheck_delay,
        readonly_recheck_delay_sec=args.readonly_recheck_delay,
        deadline=deadline,
    )


if __name__ == "__main__":
    raise SystemExit(main())
