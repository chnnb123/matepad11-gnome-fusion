#!/usr/bin/env bash
set -euo pipefail

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
export XDG_CURRENT_DESKTOP="ubuntu:GNOME"

EXT_ID="matepad-recents@matepad11.local"
EXT_BASE="${HOME}/.local/share/gnome-shell/extensions"
EXT_DIR="${EXT_BASE}/${EXT_ID}"
BACKUP_BASE="${HOME}/.local/share/dby-theme-backup"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${BACKUP_BASE}/restore-recents-${TS}"

# [1/4] Strict pre-flight read-only validation BEFORE any mutation (zero changes on abort).
# Verifies: dby-osk presence, ancestor dirs (no symlinks), archive destination, and lstat file types
# rejecting symlinks, FIFOs, sockets, device nodes, or any manifest mismatch.
echo "[1/4] Pre-flight read-only validation..."
python3 - "${HOME}" "${EXT_BASE}" "${EXT_ID}" "${BACKUP_BASE}" "${BACKUP_DIR}" <<'PY'
import ast
import os
import stat
import subprocess
import sys

home_dir, ext_base, ext_id, backup_base, backup_dir = sys.argv[1:6]

# 1a. Verify dby-osk@dby.w09 exists in enabled-extensions BEFORE changing anything
raw_enabled = subprocess.check_output(
    ["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
    text=True,
).strip()
if raw_enabled.startswith("@as "):
    raw_enabled = raw_enabled[4:]
enabled_list = ast.literal_eval(raw_enabled)
if not isinstance(enabled_list, list) or "dby-osk@dby.w09" not in enabled_list:
    raise SystemExit("ERROR: Safety abort before changes: dby-osk@dby.w09 missing from enabled-extensions!")


def check_ancestor_chain(target_path: str, stop_at: str) -> None:
    cur = os.path.abspath(target_path)
    stop = os.path.abspath(stop_at)
    while True:
        if os.path.lexists(cur):
            st = os.lstat(cur)
            if stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing symlink in path chain: {cur} (zero changes made)")
            if not stat.S_ISDIR(st.st_mode):
                raise SystemExit(f"ERROR: Non-directory in path chain: {cur} (zero changes made)")
        if cur == stop or os.path.dirname(cur) == cur:
            break
        cur = os.path.dirname(cur)


# 1b. Verify ancestor chains for extensions base and backup archive base
check_ancestor_chain(ext_base, home_dir)
check_ancestor_chain(backup_base, home_dir)
if os.path.lexists(backup_dir):
    raise SystemExit(f"ERROR: Backup target already exists: {backup_dir} (zero changes made)")

# 1c. Strict lstat + manifest check on extension directory (if present)
ext_dir = os.path.join(ext_base, ext_id)
if os.path.lexists(ext_dir):
    root_st = os.lstat(ext_dir)
    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SystemExit(f"ERROR: Extension path is not a regular directory: {ext_dir} (zero changes made)")
    if os.path.dirname(os.path.realpath(ext_dir)) != os.path.realpath(ext_base):
        raise SystemExit(f"ERROR: Path escapes extensions base: {ext_dir} (zero changes made)")

    expected_dirs = {
        "icons",
        "schemas",
    }
    expected_files = {
        "metadata.json",
        "extension.js",
        "logic.js",
        "stylesheet.css",
        "icons/matepad-recents-symbolic.svg",
        "icons/recents-locked-symbolic.svg",
        "icons/recents-unlocked-symbolic.svg",
        "icons/recents-clean-symbolic.svg",
        "schemas/org.gnome.shell.extensions.matepad-recents.gschema.xml",
        "schemas/gschemas.compiled",
    }

    found_dirs = set()
    found_files = set()

    for root, dirs, files in os.walk(ext_dir, followlinks=False):
        for name in dirs:
            full = os.path.join(root, name)
            st = os.lstat(full)
            if not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing non-regular directory/symlink: {full} (zero changes made)")
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            if rel not in expected_dirs:
                raise SystemExit(f"ERROR: Unexpected directory in manifest: {rel} (zero changes made)")
            found_dirs.add(rel)

        for name in files:
            full = os.path.join(root, name)
            st = os.lstat(full)
            # Strictly require regular file — rejects symlinks, FIFOs, sockets, char/block devices
            if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing special/non-regular file: {full} (zero changes made)")
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            if rel not in expected_files:
                raise SystemExit(f"ERROR: Unexpected file in manifest: {rel} (zero changes made)")
            found_files.add(rel)

    missing = sorted(expected_files - found_files)
    if missing:
        raise SystemExit(f"ERROR: Missing expected manifest files: {missing} (zero changes made)")

    print(f"Pre-flight OK (dby-osk intact, {len(found_files)} regular files, {len(found_dirs)} dirs, 0 special/symlinks).")
else:
    print("Pre-flight OK (dby-osk intact; extension directory absent, will only clean gsettings residue if any).")
PY

echo "[2/4] Disabling ${EXT_ID} if loaded..."
gnome-extensions disable "${EXT_ID}" 2>/dev/null || true

echo "[3/4] Filtering ${EXT_ID} out of enabled-extensions and disabled-extensions..."
python3 - "${EXT_ID}" <<'PY'
import ast
import subprocess
import sys

ext_id = sys.argv[1]


def read_list(key: str) -> list[str]:
    raw = subprocess.check_output(
        ["gsettings", "get", "org.gnome.shell", key],
        text=True,
    ).strip()
    if raw.startswith("@as "):
        raw = raw[4:]
    parsed = ast.literal_eval(raw)
    if not isinstance(parsed, list):
        raise SystemExit(f"Unexpected {key} format: {raw}")
    return parsed


def write_list(key: str, items: list[str]) -> None:
    formatted = "[" + ", ".join(repr(x) for x in items) + "]"
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", key, formatted])


for key in ("enabled-extensions", "disabled-extensions"):
    current = read_list(key)
    filtered = [x for x in current if x != ext_id]
    if key == "enabled-extensions" and "dby-osk@dby.w09" not in filtered:
        raise SystemExit("Safety abort: dby-osk@dby.w09 missing from enabled-extensions!")
    if filtered != current:
        write_list(key, filtered)
        print(f"Removed {ext_id} from {key}.")
    else:
        print(f"{ext_id} not present in {key}.")
PY

echo "[4/4] Archiving verified extension directory to backup..."
if [ -d "${EXT_DIR}" ]; then
    mkdir -p "${BACKUP_DIR}"
    mv "${EXT_DIR}" "${BACKUP_DIR}/${EXT_ID}"
    echo "Moved ${EXT_DIR} -> ${BACKUP_DIR}/${EXT_ID}"
else
    echo "Extension directory already absent."
fi

echo "Current enabled-extensions:"
gsettings get org.gnome.shell enabled-extensions
echo "Current disabled-extensions:"
gsettings get org.gnome.shell disabled-extensions
echo "Done. Log out and log back in if the extension was active in the current Wayland session."
