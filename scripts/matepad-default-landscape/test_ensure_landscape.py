#!/usr/bin/env python3
"""Unit tests for ensure-landscape.py and restore-matepad11-landscape.sh."""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Callable, Optional

SCRIPT_PATH = Path(__file__).with_name("ensure-landscape.py")
RESTORE_SCRIPT_CANDIDATES = [
    Path(__file__).with_name("restore-matepad11-landscape.sh"),
]


def _load_module():
    spec = importlib.util.spec_from_file_location("ensure_landscape", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


EL = _load_module()

SUPPORTED_SCALES_MATEPAD = [
    1.0,
    1.25,
    1.502347469329834,
    1.748633861541748,
    2.0,
    2.253521203994751,
    2.5,
    2.7586207389831543,
    2.9906542301177979,
    3.2653062343597412,
]

SAMPLE_MONITORS_XML = """<monitors version="2">
  <configuration>
    <logicalmonitor>
      <x>0</x>
      <y>0</y>
      <scale>1.748633861541748</scale>
      <primary>yes</primary>
      <transform>
        <rotation>right</rotation>
        <flipped>no</flipped>
      </transform>
      <monitor>
        <monitorspec>
          <connector>DSI-1</connector>
          <vendor>unknown</vendor>
          <product>unknown</product>
          <serial>unknown</serial>
        </monitorspec>
        <mode>
          <width>1600</width>
          <height>2560</height>
          <rate>120.000</rate>
        </mode>
      </monitor>
    </logicalmonitor>
  </configuration>
</monitors>
"""


def make_builtin_monitor(current_mode: str = "1600x2560@120.000"):
    modes = [
        (
            "1600x2560@120.000",
            1600,
            2560,
            119.99984741210938,
            2.0,
            list(SUPPORTED_SCALES_MATEPAD),
            {"is-current": current_mode == "1600x2560@120.000", "is-preferred": True},
        ),
        (
            "1600x2560@60.000",
            1600,
            2560,
            59.999923706054688,
            2.0,
            list(SUPPORTED_SCALES_MATEPAD),
            {"is-current": current_mode == "1600x2560@60.000"},
        ),
    ]
    return (
        ("DSI-1", "unknown", "unknown", "unknown"),
        modes,
        {"is-builtin": True, "display-name": "内置显示器"},
    )


def make_external_monitor(connector: str = "DP-1", underscanning: bool = False):
    modes = [
        (
            "1920x1080@60.000",
            1920,
            1080,
            60.0,
            1.0,
            [1.0, 1.25, 1.5, 2.0],
            {"is-current": True, "is-preferred": True},
        ),
    ]
    props: dict[str, Any] = {"is-builtin": False, "display-name": "External Monitor"}
    if underscanning:
        props["is-underscanning"] = True
    return ((connector, "DEL", "U2419H", "ABC123"), modes, props)


def make_state(
    transform: int = 3,
    scale: float = 1.748633861541748,
    serial: int = 1,
    include_builtin: bool = True,
    external_pos: Optional[tuple[int, int]] = None,
    builtin_pos: tuple[int, int] = (0, 0),
    external_underscan: bool = False,
    external_scale: float = 1.0,
    external_primary: Optional[bool] = None,
    mirrored: bool = False,
):
    monitors = []
    logical = []
    if mirrored:
        monitors.append(make_builtin_monitor())
        monitors.append(make_external_monitor("DP-1", underscanning=external_underscan))
        logical.append(
            (
                builtin_pos[0],
                builtin_pos[1],
                scale,
                transform,
                True,
                [
                    ("DSI-1", "unknown", "unknown", "unknown"),
                    ("DP-1", "DEL", "U2419H", "ABC123"),
                ],
                {},
            )
        )
    else:
        if include_builtin:
            monitors.append(make_builtin_monitor())
            logical.append(
                (
                    builtin_pos[0],
                    builtin_pos[1],
                    scale,
                    transform,
                    True,
                    [("DSI-1", "unknown", "unknown", "unknown")],
                    {},
                )
            )
        if external_pos is not None:
            monitors.append(
                make_external_monitor("DP-1", underscanning=external_underscan)
            )
            ext_is_primary = (
                external_primary if external_primary is not None else (not include_builtin)
            )
            logical.append(
                (
                    external_pos[0],
                    external_pos[1],
                    external_scale,
                    0,
                    ext_is_primary,
                    [("DP-1", "DEL", "U2419H", "ABC123")],
                    {},
                )
            )
    props = {
        "renderer": "native",
        "layout-mode": 1,
        "supports-changing-layout-mode": True,
        "legacy-ui-scaling-factor": 1,
    }
    return (serial, monitors, logical, props)


class FakeClock:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, sec: float) -> None:
        self.sleeps.append(sec)
        self.now += sec

    def advance(self, sec: float) -> None:
        self.now += sec


class FakeBackend:
    def __init__(
        self,
        states: list[Any],
        orientation_lock: Any = False,
        sensor_orientations: Optional[list[Optional[str]]] = None,
        apply_allowed: Any = True,
        apply_exceptions: Optional[list[Optional[Exception]]] = None,
        on_get_state: Optional[Callable[[int, Optional[int]], None]] = None,
        on_get_allowed: Optional[Callable[[int, Optional[int]], None]] = None,
        on_apply: Optional[Callable[[int, Optional[int]], None]] = None,
    ) -> None:
        self._states = list(states)
        self._state_idx = 0
        self._lock_seq = (
            list(orientation_lock) if isinstance(orientation_lock, list) else [orientation_lock]
        )
        self._lock_idx = 0
        self._sensor_orientations = list(sensor_orientations or ["right-up"])
        self._sensor_idx = 0
        self._allowed_seq = (
            list(apply_allowed) if isinstance(apply_allowed, list) else [apply_allowed]
        )
        self._allowed_idx = 0
        self._apply_exceptions = list(apply_exceptions or [])
        self._apply_attempt = 0
        self._on_get_state = on_get_state
        self._on_get_allowed = on_get_allowed
        self._on_apply = on_apply
        self.apply_calls: list[dict[str, Any]] = []
        self.call_trace: list[tuple[str, Optional[int]]] = []

    @property
    def orientation_lock(self) -> bool:
        return bool(self._lock_seq[min(self._lock_idx, len(self._lock_seq) - 1)])

    def get_current_state(self, timeout_ms: Optional[int] = None):
        self.call_trace.append(("get_current_state", timeout_ms))
        call_num = self._state_idx
        if self._on_get_state is not None:
            self._on_get_state(call_num, timeout_ms)
        item = self._states[min(self._state_idx, len(self._states) - 1)]
        self._state_idx += 1
        if isinstance(item, Exception):
            raise item
        return item

    def get_apply_allowed(self, timeout_ms: Optional[int] = None) -> bool:
        self.call_trace.append(("get_apply_allowed", timeout_ms))
        call_num = self._allowed_idx
        if self._on_get_allowed is not None:
            self._on_get_allowed(call_num, timeout_ms)
        item = self._allowed_seq[min(self._allowed_idx, len(self._allowed_seq) - 1)]
        self._allowed_idx += 1
        if isinstance(item, Exception):
            raise item
        return bool(item)

    def apply_monitors_config(
        self, serial, method, logical_monitors, properties, timeout_ms: Optional[int] = None
    ):
        self.call_trace.append(("apply_monitors_config", timeout_ms))
        idx = self._apply_attempt
        self._apply_attempt += 1
        if self._on_apply is not None:
            self._on_apply(idx, timeout_ms)
        if idx < len(self._apply_exceptions) and self._apply_exceptions[idx] is not None:
            raise self._apply_exceptions[idx]  # type: ignore[misc]
        self.apply_calls.append(
            {
                "serial": serial,
                "method": method,
                "logical_monitors": logical_monitors,
                "properties": properties,
                "timeout_ms": timeout_ms,
            }
        )

    def get_orientation_lock(self, timeout_ms: Optional[int] = None) -> bool:
        self.call_trace.append(("get_orientation_lock", timeout_ms))
        item = self._lock_seq[min(self._lock_idx, len(self._lock_seq) - 1)]
        self._lock_idx += 1
        return bool(item)

    def get_sensor_orientation(self, timeout_ms: Optional[int] = None) -> Optional[str]:
        self.call_trace.append(("get_sensor_orientation", timeout_ms))
        val = self._sensor_orientations[
            min(self._sensor_idx, len(self._sensor_orientations) - 1)
        ]
        self._sensor_idx += 1
        return val


class TestEnsureLandscape(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.xml_path = os.path.join(self.tmpdir.name, "monitors.xml")
        with open(self.xml_path, "w", encoding="utf-8") as fh:
            fh.write(SAMPLE_MONITORS_XML)
        self.logs: list[str] = []
        self.errs: list[str] = []

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def test_delayed_readiness_retries_until_ready(self) -> None:
        clock = FakeClock()
        backend = FakeBackend(
            states=[
                EL.DisplayConfigUnavailableError("ServiceUnknown"),
                EL.DisplayConfigUnavailableError("NameHasNoOwner"),
                (1, [], [], {}),
                make_state(transform=3, scale=1.748633861541748),
            ],
            orientation_lock=False,
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            total_timeout_sec=5.0,
            interval_sec=0.25,
            readonly_recheck_delay_sec=0.3,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(len(backend.apply_calls), 0)
        self.assertEqual(clock.sleeps, [0.25, 0.25, 0.25, 0.3])

    def test_already_landscape_bounded_readonly_recheck_never_overrides_manual_rotation(
        self,
    ) -> None:
        for initial_transform in (1, 3):
            with self.subTest(initial_transform=initial_transform):
                clock = FakeClock()
                backend = FakeBackend(
                    states=[
                        make_state(transform=initial_transform, scale=1.748633861541748),
                        make_state(transform=0, scale=1.748633861541748),
                    ],
                    orientation_lock=True,
                    sensor_orientations=["right-up", "normal"],
                )
                rc = EL.run_guard(
                    backend=backend,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    readonly_recheck_delay_sec=0.3,
                    sleep_fn=clock.sleep,
                    monotonic_fn=clock.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc, 0)
                self.assertEqual(backend.apply_calls, [])
                self.assertEqual(clock.sleeps, [0.3])

    def test_active_portrait_hold_when_unlocked_makes_zero_requests(self) -> None:
        for sensor in ("normal", "bottom-up"):
            with self.subTest(sensor=sensor):
                clock = FakeClock()
                backend = FakeBackend(
                    states=[
                        make_state(transform=0, scale=1.748633861541748),
                        make_state(transform=0, scale=1.748633861541748),
                    ],
                    orientation_lock=False,
                    sensor_orientations=[sensor],
                )
                rc = EL.run_guard(
                    backend=backend,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    sleep_fn=clock.sleep,
                    monotonic_fn=clock.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc, 0)
                self.assertEqual(backend.apply_calls, [])
                self.assertEqual(clock.sleeps, [])

    def test_p1_1_permission_and_topology_delay_sensor_flips_to_normal_zero_requests(
        self,
    ) -> None:
        # P1-1 counterexample 1: unlocked, sensor starts right-up; permission + topology refresh
        # takes 2.5s during which user rotates tablet to portrait ("normal").
        # Strict order (1) permission -> (2) topology -> (3) sensor & lock must skip with 0 applies!
        clock = FakeClock()
        live_sensor = ["right-up"]

        def slow_allowed(_idx, _ms):
            clock.advance(1.5)

        def slow_state(idx, _ms):
            if idx == 1:  # topology refresh after permission check
                clock.advance(1.0)
                live_sensor[0] = "normal"

        class DynamicSensorBackend(FakeBackend):
            def get_sensor_orientation(self, timeout_ms: Optional[int] = None):
                self.call_trace.append(("get_sensor_orientation", timeout_ms))
                return live_sensor[0]

        backend = DynamicSensorBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),
                make_state(transform=0, scale=1.748633861541748, serial=1),
            ],
            orientation_lock=False,
            apply_allowed=True,
            on_get_allowed=slow_allowed,
            on_get_state=slow_state,
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            total_timeout_sec=20.0,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(backend.apply_calls, [])
        self.assertAlmostEqual(clock.now, 2.5, places=6)
        # Verify strict pre-apply sequence order
        names = [name for name, _ in backend.call_trace]
        self.assertEqual(
            names,
            [
                "get_current_state",  # initial poll
                "get_apply_allowed",  # Step 1: permission
                "get_current_state",  # Step 2: refresh topology
                "get_sensor_orientation",  # Step 3: latest sensor
                "get_orientation_lock",  # Step 3: latest lock
            ],
        )

    def test_p1_1_permission_and_topology_delay_lock_flips_true_to_false_under_normal_zero_requests(
        self,
    ) -> None:
        # P1-1 counterexample 2: sensor is "normal" and lock starts True; during 2.5s delay
        # user toggles orientation-lock True -> False -> MUST skip with 0 applies!
        clock = FakeClock()
        live_lock = [True]

        def slow_allowed(_idx, _ms):
            clock.advance(1.5)

        def slow_state(idx, _ms):
            if idx == 1:
                clock.advance(1.0)
                live_lock[0] = False

        class DynamicLockBackend(FakeBackend):
            def get_orientation_lock(self, timeout_ms: Optional[int] = None) -> bool:
                self.call_trace.append(("get_orientation_lock", timeout_ms))
                return live_lock[0]

        backend = DynamicLockBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),
                make_state(transform=0, scale=1.748633861541748, serial=1),
            ],
            sensor_orientations=["normal"],
            apply_allowed=True,
            on_get_allowed=slow_allowed,
            on_get_state=slow_state,
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            total_timeout_sec=20.0,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(backend.apply_calls, [])
        self.assertAlmostEqual(clock.now, 2.5, places=6)

    def test_p1_1_permission_access_denied_fail_closed_zero_requests(self) -> None:
        # P1-1 counterexample 3: AccessDenied on ApplyMonitorsConfigAllowed (even with stale body)
        # MUST remain fail-closed with 0 applies and 0 retries!
        for err_msg in (
            "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: Denied",
            "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: The requested configuration is based on stale information",
        ):
            with self.subTest(err_msg=err_msg):
                clock = FakeClock()
                backend = FakeBackend(
                    states=[make_state(transform=0, scale=1.748633861541748, serial=1)],
                    orientation_lock=True,
                    sensor_orientations=["right-up"],
                    apply_allowed=[RuntimeError(err_msg)],
                )
                rc = EL.run_guard(
                    backend=backend,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    sleep_fn=clock.sleep,
                    monotonic_fn=clock.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc, 0)
                self.assertEqual(backend.apply_calls, [])
                self.assertTrue(any("fail-closed" in line for line in self.logs))

    def test_sensor_undefined_stabilization_sampling(self) -> None:
        # Case A: undefined x3, orientation-lock=False -> SAFE SKIP (0 applies)
        clock_unlocked = FakeClock()
        backend_unlocked = FakeBackend(
            states=[make_state(transform=0, scale=1.748633861541748)],
            orientation_lock=False,
            sensor_orientations=["undefined", "undefined", "undefined", "undefined"],
        )
        rc_u = EL.run_guard(
            backend=backend_unlocked,
            apply=True,
            monitors_xml_path=self.xml_path,
            sensor_samples=3,
            sensor_sample_interval_sec=0.3,
            sleep_fn=clock_unlocked.sleep,
            monotonic_fn=clock_unlocked.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_u, 0)
        self.assertEqual(backend_unlocked.apply_calls, [])
        self.assertEqual(clock_unlocked.sleeps, [0.3, 0.3])

        # Case B: undefined x3, orientation-lock=True -> APPLY method=1
        clock_locked = FakeClock()
        backend_locked = FakeBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),  # poll
                make_state(transform=0, scale=1.748633861541748, serial=1),  # step 2
                make_state(transform=0, scale=1.748633861541748, serial=1),  # post-sample refresh
                make_state(transform=3, scale=1.748633861541748, serial=2),  # recheck
            ],
            orientation_lock=True,
            sensor_orientations=["undefined", "undefined", "undefined", "undefined", "undefined"],
        )
        rc_l = EL.run_guard(
            backend=backend_locked,
            apply=True,
            monitors_xml_path=self.xml_path,
            sensor_samples=3,
            sensor_sample_interval_sec=0.3,
            recheck_delay_sec=1.5,
            sleep_fn=clock_locked.sleep,
            monotonic_fn=clock_locked.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_l, 0)
        self.assertEqual(len(backend_locked.apply_calls), 1)
        self.assertEqual(backend_locked.apply_calls[0]["method"], 1)
        self.assertEqual(clock_locked.sleeps, [0.3, 0.3, 1.5])

        # Case C: undefined -> normal (unlocked) -> stops early & 0 applies
        clock_hold = FakeClock()
        backend_hold = FakeBackend(
            states=[make_state(transform=0, scale=1.748633861541748)],
            orientation_lock=False,
            sensor_orientations=["undefined", "normal", "normal"],
        )
        rc_h = EL.run_guard(
            backend=backend_hold,
            apply=True,
            monitors_xml_path=self.xml_path,
            sensor_samples=3,
            sensor_sample_interval_sec=0.3,
            sleep_fn=clock_hold.sleep,
            monotonic_fn=clock_hold.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_h, 0)
        self.assertEqual(backend_hold.apply_calls, [])
        self.assertEqual(clock_hold.sleeps, [0.3])

    def test_both_orientation_lock_states_use_temporary_method_1(self) -> None:
        for lock_state in (True, False):
            with self.subTest(orientation_lock=lock_state):
                clock = FakeClock()
                backend = FakeBackend(
                    states=[
                        make_state(transform=0, scale=1.748633861541748, serial=7),
                        make_state(transform=0, scale=1.748633861541748, serial=7),
                        make_state(transform=3, scale=1.748633861541748, serial=8),
                    ],
                    orientation_lock=lock_state,
                    sensor_orientations=["right-up", "right-up"],
                )
                rc = EL.run_guard(
                    backend=backend,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    recheck_delay_sec=1.5,
                    sleep_fn=clock.sleep,
                    monotonic_fn=clock.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc, 0)
                self.assertEqual(len(backend.apply_calls), 1)
                call = backend.apply_calls[0]
                self.assertEqual(call["method"], 1)
                self.assertEqual(call["logical_monitors"][0][3], 3)
                self.assertAlmostEqual(
                    call["logical_monitors"][0][2], 1.748633861541748, places=6
                )
                self.assertEqual(
                    call["logical_monitors"][0][5],
                    [("DSI-1", "1600x2560@120.000", {})],
                )
                self.assertEqual(backend.orientation_lock, lock_state)

    def test_invalid_args_plain_access_denied_and_serialize_error_never_retry(self) -> None:
        for err_msg in (
            "GDBus.Error:org.freedesktop.DBus.Error.InvalidArgs: Bad layout",
            "GDBus.Error:org.freedesktop.DBus.Error.InvalidArgs: The requested configuration is based on stale information",
            "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: Configuration changes are not allowed",
            "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: Not authorized",
            "The requested configuration is based on stale information",
            "Failed to serialize message body",
        ):
            with self.subTest(err_msg=err_msg):
                clock = FakeClock()
                backend = FakeBackend(
                    states=[
                        make_state(transform=0, scale=1.748633861541748, serial=1),
                        make_state(transform=0, scale=1.748633861541748, serial=1),
                        make_state(transform=0, scale=1.748633861541748, serial=2),
                    ],
                    orientation_lock=True,
                    sensor_orientations=["right-up"],
                    apply_exceptions=[RuntimeError(err_msg)],
                )
                rc = EL.run_guard(
                    backend=backend,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    sleep_fn=clock.sleep,
                    monotonic_fn=clock.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc, 1)
                self.assertEqual(backend._apply_attempt, 1)
                self.assertEqual(backend.apply_calls, [])

    def test_stale_serial_retries_once_and_catches_refresh_noreply_and_global_budget(
        self,
    ) -> None:
        mutter_stale_gdbus = (
            "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: "
            "The requested configuration is based on stale information"
        )
        mutter_stale_glib = (
            "g-dbus-error-quark: GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: "
            "The requested configuration is based on stale information (9)"
        )

        # Case A: real Mutter 46.2 AccessDenied + stale body, serial 1 -> 2 -> succeeds on 1 retry
        for stale_msg in (mutter_stale_gdbus, mutter_stale_glib):
            with self.subTest(stale_msg=stale_msg):
                clock_ok = FakeClock()
                backend_ok = FakeBackend(
                    states=[
                        make_state(transform=0, scale=1.748633861541748, serial=1),  # poll
                        make_state(transform=0, scale=1.748633861541748, serial=1),  # pre-apply
                        make_state(transform=0, scale=1.748633861541748, serial=2),  # retry refresh
                        make_state(transform=3, scale=1.748633861541748, serial=3),  # recheck
                    ],
                    orientation_lock=False,
                    sensor_orientations=["right-up", "right-up", "right-up"],
                    apply_exceptions=[RuntimeError(stale_msg), None],
                )
                rc_ok = EL.run_guard(
                    backend=backend_ok,
                    apply=True,
                    monitors_xml_path=self.xml_path,
                    recheck_delay_sec=1.5,
                    sleep_fn=clock_ok.sleep,
                    monotonic_fn=clock_ok.monotonic,
                    log_fn=self.logs.append,
                    err_fn=self.errs.append,
                )
                self.assertEqual(rc_ok, 0)
                self.assertEqual(backend_ok._apply_attempt, 2)
                self.assertEqual(len(backend_ok.apply_calls), 1)
                self.assertEqual(backend_ok.apply_calls[0]["serial"], 2)

        # Case B: serial did NOT change (1 -> 1) -> abort without retry
        clock_same = FakeClock()
        backend_same = FakeBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),
                make_state(transform=0, scale=1.748633861541748, serial=1),
                make_state(transform=0, scale=1.748633861541748, serial=1),
            ],
            orientation_lock=True,
            sensor_orientations=["right-up", "right-up"],
            apply_exceptions=[RuntimeError(mutter_stale_gdbus)],
        )
        rc_same = EL.run_guard(
            backend=backend_same,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock_same.sleep,
            monotonic_fn=clock_same.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_same, 1)
        self.assertEqual(backend_same._apply_attempt, 1)

        # Case C: refresh throws NoReply -> caught cleanly, no crash, 0 retry attempts
        clock_nr = FakeClock()
        backend_nr = FakeBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),
                make_state(transform=0, scale=1.748633861541748, serial=1),
                EL.DisplayConfigUnavailableError("org.freedesktop.DBus.Error.NoReply"),
            ],
            orientation_lock=True,
            sensor_orientations=["right-up"],
            apply_exceptions=[RuntimeError(mutter_stale_gdbus)],
        )
        rc_nr = EL.run_guard(
            backend=backend_nr,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock_nr.sleep,
            monotonic_fn=clock_nr.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_nr, 1)
        self.assertEqual(backend_nr._apply_attempt, 1)
        self.assertTrue(any("NoReply" in e for e in self.errs))

        # Case D: Global retry budget = 1 across entire run (initial consumes it -> recheck cannot retry)
        clock_gb = FakeClock()
        backend_gb = FakeBackend(
            states=[
                make_state(transform=0, scale=1.748633861541748, serial=1),  # poll
                make_state(transform=0, scale=1.748633861541748, serial=1),  # initial pre-apply
                make_state(transform=0, scale=1.748633861541748, serial=2),  # initial retry refresh
                make_state(transform=0, scale=1.748633861541748, serial=3),  # recheck pre-apply
                make_state(transform=0, scale=1.748633861541748, serial=4),  # would be 2nd retry
            ],
            orientation_lock=True,
            sensor_orientations=["right-up", "right-up", "right-up", "right-up"],
            apply_exceptions=[
                RuntimeError(mutter_stale_gdbus),  # initial fails -> uses 1st retry
                None,  # initial retry succeeds
                RuntimeError(mutter_stale_gdbus),  # recheck fails -> budget exhausted!
            ],
        )
        rc_gb = EL.run_guard(
            backend=backend_gb,
            apply=True,
            monitors_xml_path=self.xml_path,
            recheck_delay_sec=1.5,
            sleep_fn=clock_gb.sleep,
            monotonic_fn=clock_gb.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc_gb, 1)
        self.assertEqual(backend_gb._apply_attempt, 3)  # initial + 1 retry + recheck (NO 2nd retry!)
        self.assertTrue(any("budget exhausted" in e for e in self.errs))

    def test_p2_invoke_with_optional_timeout_does_not_double_call_on_type_or_value_error(
        self,
    ) -> None:
        for exc_cls in (TypeError, ValueError):
            with self.subTest(exc_cls=exc_cls.__name__):
                calls = [0]

                def target_fn(arg, timeout_ms=None):
                    calls[0] += 1
                    raise exc_cls(f"inner {exc_cls.__name__}: {arg}, {timeout_ms}")

                with self.assertRaises(exc_cls):
                    EL._invoke_with_optional_timeout(target_fn, 500, "payload")
                self.assertEqual(calls[0], 1)

    def test_p1_2_sync_call_latency_and_clamped_timeouts_prevent_second_apply_past_20s(
        self,
    ) -> None:
        # P1-2: First apply runs at t=19.5s (clamped timeout_ms <= 500ms), fails with stale serial;
        # refresh topology takes 1.0s (clock reaches 20.5s > 20.0s) -> MUST NOT send 2nd apply!
        clock = FakeClock()
        observed_timeouts: list[tuple[str, float, Optional[int]]] = []

        def on_state(idx, ms):
            observed_timeouts.append(("get_current_state", clock.now, ms))
            if idx == 2:  # stale-serial refresh call takes 1.0s -> pushes clock from 19.5s to 20.5s
                clock.advance(1.0)

        def on_allowed(_idx, ms):
            observed_timeouts.append(("get_apply_allowed", clock.now, ms))

        def on_apply(_idx, ms):
            observed_timeouts.append(("apply_monitors_config", clock.now, ms))

        unavail = [EL.DisplayConfigUnavailableError("ServiceUnknown")] * 78  # 78 * 0.25s = 19.5s
        states = unavail + [
            make_state(transform=0, scale=1.748633861541748, serial=1),  # poll succeeds at 19.5s
            make_state(transform=0, scale=1.748633861541748, serial=1),  # pre-apply at 19.5s
            make_state(transform=0, scale=1.748633861541748, serial=2),  # retry refresh -> 20.5s
        ]

        # Track remaining time right before each call
        def wrapped_on_state(idx, ms):
            if idx == 79:  # pre-apply state at 19.5s
                self.assertIsNotNone(ms)
                self.assertLessEqual(ms, 500)
            if idx == 80:  # stale-serial refresh at 19.5s -> takes 1.0s
                self.assertIsNotNone(ms)
                self.assertLessEqual(ms, 500)
                clock.advance(1.0)
            observed_timeouts.append(("get_current_state", clock.now, ms))

        backend = FakeBackend(
            states=states,
            orientation_lock=True,
            sensor_orientations=["right-up", "right-up"],
            apply_exceptions=[
                RuntimeError(
                    "GDBus.Error:org.freedesktop.DBus.Error.AccessDenied: "
                    "The requested configuration is based on stale information"
                ),
                None,
            ],
            on_get_state=wrapped_on_state,
            on_get_allowed=on_allowed,
            on_apply=on_apply,
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            total_timeout_sec=20.0,
            interval_sec=0.25,
            recheck_delay_sec=1.5,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 1)
        # First apply ran at t=19.5s with timeout_ms clamped to 500ms; NO second apply after t=20.5s!
        self.assertEqual(backend._apply_attempt, 1)
        self.assertEqual(backend.apply_calls, [])
        apply_entries = [x for x in observed_timeouts if x[0] == "apply_monitors_config"]
        self.assertEqual(len(apply_entries), 1)
        self.assertLessEqual(apply_entries[0][2], 500)
        self.assertAlmostEqual(clock.now, 20.5, places=6)

    def test_recovers_saved_scale_from_monitors_xml_when_fallback_lost_it(self) -> None:
        clock = FakeClock()
        backend = FakeBackend(
            states=[
                make_state(transform=2, scale=2.0, serial=10),
                make_state(transform=2, scale=2.0, serial=10),
                make_state(transform=3, scale=1.748633861541748, serial=11),
            ],
            orientation_lock=True,
            sensor_orientations=["right-up", "right-up"],
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(len(backend.apply_calls), 1)
        self.assertAlmostEqual(
            backend.apply_calls[0]["logical_monitors"][0][2],
            1.748633861541748,
            places=6,
        )

    def test_external_monitor_valid_layout_uses_underscanning_key(self) -> None:
        clock = FakeClock()
        backend = FakeBackend(
            states=[
                make_state(
                    transform=0,
                    scale=1.748633861541748,
                    serial=20,
                    builtin_pos=(0, 0),
                    external_pos=(915, 0),
                    external_underscan=True,
                ),
                make_state(
                    transform=0,
                    scale=1.748633861541748,
                    serial=20,
                    builtin_pos=(0, 0),
                    external_pos=(915, 0),
                    external_underscan=True,
                ),
                make_state(
                    transform=3,
                    scale=1.748633861541748,
                    serial=21,
                    builtin_pos=(0, 0),
                    external_pos=(1464, 0),
                    external_underscan=True,
                ),
            ],
            orientation_lock=False,
            sensor_orientations=["right-up", "right-up"],
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(len(backend.apply_calls), 1)
        lms = backend.apply_calls[0]["logical_monitors"]
        self.assertEqual(len(lms), 2)
        self.assertEqual(lms[0][0:2], (0, 0))
        self.assertEqual(lms[0][3], 3)
        self.assertEqual(lms[1][0:2], (1464, 0))
        self.assertEqual(
            lms[1][5],
            [("DP-1", "1920x1080@60.000", {"underscanning": ("b", True)})],
        )

    def test_mirrored_logical_monitor_skips_safely(self) -> None:
        clock = FakeClock()
        backend = FakeBackend(
            states=[make_state(transform=0, scale=1.748633861541748, mirrored=True)],
            orientation_lock=True,
            sensor_orientations=["right-up"],
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(backend.apply_calls, [])

    def test_external_monitor_losing_adjacency_at_915_1000_skips_safely(self) -> None:
        clock = FakeClock()
        backend = FakeBackend(
            states=[
                make_state(
                    transform=0,
                    scale=1.748633861541748,
                    serial=25,
                    builtin_pos=(0, 0),
                    external_pos=(915, 1000),
                )
            ],
            orientation_lock=True,
            sensor_orientations=["right-up"],
        )
        rc = EL.run_guard(
            backend=backend,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc, 0)
        self.assertEqual(backend.apply_calls, [])
        self.assertTrue(any("not contiguous" in line for line in self.logs))

    def test_external_monitor_invalid_primary_or_scale_skips_safely(self) -> None:
        clock = FakeClock()
        backend_dup_primary = FakeBackend(
            states=[
                make_state(
                    transform=0,
                    scale=1.748633861541748,
                    external_pos=(915, 0),
                    external_primary=True,
                )
            ],
            orientation_lock=True,
            sensor_orientations=["right-up"],
        )
        rc1 = EL.run_guard(
            backend=backend_dup_primary,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc1, 0)
        self.assertEqual(backend_dup_primary.apply_calls, [])

        backend_bad_scale = FakeBackend(
            states=[
                make_state(
                    transform=0,
                    scale=1.748633861541748,
                    external_pos=(915, 0),
                    external_scale=1.333,
                )
            ],
            orientation_lock=True,
            sensor_orientations=["right-up"],
        )
        rc2 = EL.run_guard(
            backend=backend_bad_scale,
            apply=True,
            monitors_xml_path=self.xml_path,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
            log_fn=self.logs.append,
            err_fn=self.errs.append,
        )
        self.assertEqual(rc2, 0)
        self.assertEqual(backend_bad_scale.apply_calls, [])

    def test_check_mode_and_no_builtin_and_apply_disallowed(self) -> None:
        clock = FakeClock()
        backend_check = FakeBackend(
            states=[make_state(transform=0, scale=1.748633861541748)],
            orientation_lock=True,
            sensor_orientations=["right-up"],
        )
        self.assertEqual(
            EL.run_guard(
                backend=backend_check,
                apply=False,
                monitors_xml_path=self.xml_path,
                sleep_fn=clock.sleep,
                monotonic_fn=clock.monotonic,
                log_fn=self.logs.append,
                err_fn=self.errs.append,
            ),
            0,
        )
        self.assertEqual(backend_check.apply_calls, [])

        backend_nobuiltin = FakeBackend(
            states=[make_state(include_builtin=False, external_pos=(0, 0))],
        )
        self.assertEqual(
            EL.run_guard(
                backend=backend_nobuiltin,
                apply=True,
                monitors_xml_path=self.xml_path,
                sleep_fn=clock.sleep,
                monotonic_fn=clock.monotonic,
                log_fn=self.logs.append,
                err_fn=self.errs.append,
            ),
            0,
        )
        self.assertEqual(backend_nobuiltin.apply_calls, [])

        backend_dis = FakeBackend(
            states=[make_state(transform=0, scale=1.748633861541748)],
            orientation_lock=True,
            sensor_orientations=["right-up"],
            apply_allowed=False,
        )
        self.assertEqual(
            EL.run_guard(
                backend=backend_dis,
                apply=True,
                monitors_xml_path=self.xml_path,
                sleep_fn=clock.sleep,
                monotonic_fn=clock.monotonic,
                log_fn=self.logs.append,
                err_fn=self.errs.append,
            ),
            0,
        )
        self.assertEqual(backend_dis.apply_calls, [])


def _find_restore_script() -> Optional[Path]:
    env_override = os.environ.get("RESTORE_SCRIPT_PATH")
    if env_override:
        p = Path(env_override)
        if p.is_file():
            return p
    for cand in RESTORE_SCRIPT_CANDIDATES:
        if cand.is_file():
            return cand
    return None


def _find_posix_bash() -> Optional[str]:
    if os.name != "nt":
        return shutil.which("bash")
    git_bash = Path(r"C:\Program Files\Git\bin\bash.exe")
    if git_bash.is_file():
        return str(git_bash)
    return shutil.which("bash")


@unittest.skipIf(
    os.name == "nt",
    "Restore script POSIX symlink & mock systemctl execution tests run on Linux/tablet",
)
class TestRestoreScriptLinux(unittest.TestCase):
    """End-to-end tests for restore-matepad11-landscape.sh in an isolated fake HOME."""

    def setUp(self) -> None:
        self.restore_script = _find_restore_script()
        if self.restore_script is None:
            self.skipTest("restore-matepad11-landscape.sh not present")
        self.bash = _find_posix_bash()
        if not self.bash:
            self.skipTest("bash not available")
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        self.bin_dir = Path(self.tmp.name) / "bin"
        self.home.mkdir()
        self.bin_dir.mkdir()
        self.unit_dir = self.home / ".config" / "systemd" / "user"
        self.wants_dir = self.unit_dir / "graphical-session.target.wants"
        self.script_dir = self.home / ".local" / "share" / "matepad-default-landscape"
        self.unit_file = self.unit_dir / "matepad-default-landscape.service"
        self.wants_link = self.wants_dir / "matepad-default-landscape.service"
        self._populate_valid_install()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _populate_valid_install(self) -> None:
        self.wants_dir.mkdir(parents=True, exist_ok=True)
        self.script_dir.mkdir(parents=True, exist_ok=True)
        self.unit_file.write_text("[Unit]\nDescription=test\n", encoding="utf-8")
        (self.script_dir / "ensure-landscape.py").write_text(
            "#!/usr/bin/env python3\n", encoding="utf-8"
        )
        if self.wants_link.is_symlink() or self.wants_link.exists():
            self.wants_link.unlink()
        os.symlink(str(self.unit_file), str(self.wants_link))

    def _install_mock_systemctl(self, body: str) -> None:
        mock = self.bin_dir / "systemctl"
        mock.write_text("#!/usr/bin/env bash\n" + body + "\n", encoding="utf-8")
        mock.chmod(0o755)

    def _run_restore(self) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env["HOME"] = str(self.home)
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        env["XDG_RUNTIME_DIR"] = str(self.home / "run")
        return subprocess.run(
            [self.bash, str(self.restore_script)],  # type: ignore[list-item]
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def test_preflight_rejects_unexpected_file_outside_manifest(self) -> None:
        self._install_mock_systemctl("exit 0")
        (self.script_dir / "unexpected.txt").write_text("rogue", encoding="utf-8")
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("outside manifest", res.stderr + res.stdout)
        self.assertTrue(self.unit_file.is_file())
        self.assertTrue(self.wants_link.is_symlink())
        self.assertTrue(self.script_dir.is_dir())

    def test_preflight_rejects_missing_expected_manifest_file(self) -> None:
        self._install_mock_systemctl("exit 0")
        (self.script_dir / "ensure-landscape.py").unlink()
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Missing expected manifest files", res.stderr + res.stdout)
        self.assertTrue(self.unit_file.is_file())
        self.assertTrue(self.wants_link.is_symlink())

    def test_preflight_rejects_wrong_wants_symlink_target(self) -> None:
        self._install_mock_systemctl("exit 0")
        self.wants_link.unlink()
        other = self.home / "other.service"
        other.write_text("x", encoding="utf-8")
        os.symlink(str(other), str(self.wants_link))
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("target mismatch", res.stderr + res.stdout)
        self.assertTrue(self.unit_file.is_file())

    def test_stop_failure_blocks_archiving(self) -> None:
        self._install_mock_systemctl(
            """
case "$2" in
  is-active) exit 0 ;;
  stop) echo "mock stop failure" >&2; exit 1 ;;
  *) exit 0 ;;
esac
"""
        )
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("stop", res.stderr + res.stdout)
        self.assertTrue(self.unit_file.is_file())
        self.assertTrue(self.script_dir.is_dir())
        self.assertFalse((self.home / ".local" / "share" / "dby-theme-backup").exists())

    def test_disable_failure_blocks_archiving(self) -> None:
        self._install_mock_systemctl(
            """
case "$2" in
  is-active) exit 3 ;;
  is-enabled) echo "enabled"; exit 0 ;;
  stop) exit 0 ;;
  disable) echo "mock disable failure" >&2; exit 1 ;;
  *) exit 0 ;;
esac
"""
        )
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("disable", res.stderr + res.stdout)
        self.assertTrue(self.unit_file.is_file())
        self.assertTrue(self.script_dir.is_dir())
        self.assertFalse((self.home / ".local" / "share" / "dby-theme-backup").exists())

    def test_empty_output_or_bus_error_fails_final_verification(self) -> None:
        wants_link = str(self.wants_link)
        # Empty output with exit 1 (bus error) on is-active / is-enabled MUST fail!
        self._install_mock_systemctl(
            f"""
case "$2" in
  stop) exit 0 ;;
  disable) rm -f "{wants_link}"; exit 0 ;;
  daemon-reload) exit 0 ;;
  is-active) exit 1 ;;
  is-enabled) exit 1 ;;
  *) exit 0 ;;
esac
"""
        )
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("Verification failed", res.stderr + res.stdout)

    def test_residual_wants_link_fails_final_verification(self) -> None:
        # disable returns 0 but leaves wants_link behind -> MUST fail verification!
        self._install_mock_systemctl(
            """
case "$2" in
  stop|disable|daemon-reload) exit 0 ;;
  is-active) echo "inactive"; exit 4 ;;
  is-enabled) echo "not-found"; exit 4 ;;
  *) exit 0 ;;
esac
"""
        )
        res = self._run_restore()
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("residual wants link", res.stderr + res.stdout)

    def test_happy_path_disables_archives_and_verifies_clean_state(self) -> None:
        wants_link = str(self.wants_link)
        self._install_mock_systemctl(
            f"""
case "$2" in
  stop) exit 0 ;;
  disable) rm -f "{wants_link}"; exit 0 ;;
  daemon-reload) exit 0 ;;
  is-active) echo "inactive"; exit 4 ;;
  is-enabled)
    if [ -L "{wants_link}" ]; then echo "enabled"; exit 0; else echo "not-found"; exit 4; fi
    ;;
  *) exit 0 ;;
esac
"""
        )
        res = self._run_restore()
        self.assertEqual(res.returncode, 0, msg=res.stdout + res.stderr)
        self.assertIn("Verification OK", res.stdout)
        self.assertFalse(self.unit_file.exists())
        self.assertFalse(self.wants_link.is_symlink())
        self.assertFalse(self.script_dir.exists())
        backup_base = self.home / ".local" / "share" / "dby-theme-backup"
        archives = list(backup_base.glob("restore-default-landscape-*"))
        self.assertEqual(len(archives), 1)
        self.assertTrue((archives[0] / "matepad-default-landscape.service").is_file())
        self.assertTrue(
            (archives[0] / "matepad-default-landscape" / "ensure-landscape.py").is_file()
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
