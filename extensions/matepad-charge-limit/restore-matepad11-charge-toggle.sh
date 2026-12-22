#!/usr/bin/env bash
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"
export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-ubuntu:GNOME}"

EXT_ID="matepad-charge-limit@matepad11.local"
EXT_BASE="${HOME}/.local/share/gnome-shell/extensions"
EXT_DIR="${EXT_BASE}/${EXT_ID}"
BACKUP_BASE="${HOME}/.local/share/dby-theme-backup"
TS="$(date +%Y%m%d-%H%M%S)"

# [1/4] Strict pre-flight read-only validation BEFORE ANY mutation (zero changes on abort).
# Uses explicit os.lstat (catching ONLY FileNotFoundError; any EACCES/OSError aborts immediately),
# validates dby-osk presence, ancestor chains, source & archive parent traversability/writability,
# and exact lstat file/dir manifest.
echo "[1/4] Pre-flight read-only validation..."
EXT_PRESENT="$(python3 - "${HOME}" "${EXT_BASE}" "${EXT_ID}" "${BACKUP_BASE}" <<'PY'
import ast
import os
import stat
import subprocess
import sys

home_dir, ext_base, ext_id, backup_base = sys.argv[1:5]

EXPECTED_DIRS = {
    "schemas",
}
EXPECTED_FILES = {
    "metadata.json",
    "extension.js",
    "logic.js",
    "schemas/org.gnome.shell.extensions.matepad-charge-limit.gschema.xml",
    "schemas/gschemas.compiled",
}


def lstat_or_none(path: str):
    """Return os.lstat(path) or None strictly on FileNotFoundError; abort on EACCES/other OSError."""
    try:
        return os.lstat(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise SystemExit(f"ERROR: lstat failed on {path}: {exc} (zero changes made)")


def read_extension_list(key: str) -> list[str]:
    try:
        raw = subprocess.check_output(
            ["gsettings", "get", "org.gnome.shell", key],
            text=True,
        ).strip()
    except Exception as exc:
        raise SystemExit(f"ERROR: Failed reading {key}: {exc} (zero changes made)")
    if raw.startswith("@as "):
        raw = raw[4:]
    try:
        parsed = ast.literal_eval(raw)
    except Exception as exc:
        raise SystemExit(f"ERROR: Unexpected {key} format ({raw!r}): {exc} (zero changes made)")
    if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
        raise SystemExit(f"ERROR: Invalid {key} value: {raw!r} (zero changes made)")
    return parsed


def check_ancestor_chain(target_path: str, stop_at: str) -> str:
    """Validate every existing ancestor from target_path up to stop_at via explicit os.lstat.
    Returns the nearest existing directory path.
    """
    cur = os.path.abspath(target_path)
    stop = os.path.abspath(stop_at)
    nearest_existing = None
    while True:
        st = lstat_or_none(cur)
        if st is not None:
            if stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing symlink in path chain: {cur} (zero changes made)")
            if not stat.S_ISDIR(st.st_mode):
                raise SystemExit(f"ERROR: Non-directory in path chain: {cur} (zero changes made)")
            if nearest_existing is None:
                nearest_existing = cur
        if cur == stop or os.path.dirname(cur) == cur:
            break
        cur = os.path.dirname(cur)
    if nearest_existing is None:
        raise SystemExit(f"ERROR: No existing ancestor found for {target_path} (zero changes made)")
    return nearest_existing


def require_traversable_and_writable(dir_path: str, label: str) -> None:
    st = lstat_or_none(dir_path)
    if st is None:
        raise SystemExit(f"ERROR: Expected existing {label} directory missing: {dir_path} (zero changes made)")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise SystemExit(f"ERROR: {label} is not a regular directory: {dir_path} (zero changes made)")
    try:
        os.listdir(dir_path)
    except OSError as exc:
        raise SystemExit(f"ERROR: Cannot traverse/read {label} ({dir_path}): {exc} (zero changes made)")
    if not os.access(dir_path, os.R_OK | os.W_OK | os.X_OK):
        raise SystemExit(f"ERROR: {label} is not readable/writable/traversable: {dir_path} (zero changes made)")


# 1a. Verify both gsettings lists are readable and dby-osk@dby.w09 exists in enabled-extensions
enabled_list = read_extension_list("enabled-extensions")
_disabled_list = read_extension_list("disabled-extensions")
if "dby-osk@dby.w09" not in enabled_list:
    raise SystemExit("ERROR: Safety abort before changes: dby-osk@dby.w09 missing from enabled-extensions!")

# 1b. Verify ancestor chains for extensions base and backup archive base (strict os.lstat)
nearest_ext_ancestor = check_ancestor_chain(ext_base, home_dir)
nearest_backup_ancestor = check_ancestor_chain(backup_base, home_dir)

# Always ensure archive target parent chain is traversable & writable BEFORE any gsettings mutation
require_traversable_and_writable(nearest_backup_ancestor, "backup archive parent")

# 1c. Explicit lstat on extension directory (FileNotFoundError -> absent; EACCES/other -> abort!)
ext_dir = os.path.join(ext_base, ext_id)
ext_base_st = lstat_or_none(ext_base)
if ext_base_st is not None:
    # Even if ext_dir is absent, verify ext_base can be traversed before inspecting ext_dir
    try:
        os.listdir(ext_base)
    except OSError as exc:
        raise SystemExit(f"ERROR: Cannot traverse extensions base ({ext_base}): {exc} (zero changes made)")

root_st = lstat_or_none(ext_dir)
if root_st is not None:
    # Source exists: parent ext_base AND ext_dir itself MUST be R/W/X (rename(2) across parents updates ext_dir/..)
    require_traversable_and_writable(ext_base, "extensions parent")

    if stat.S_ISLNK(root_st.st_mode) or not stat.S_ISDIR(root_st.st_mode):
        raise SystemExit(f"ERROR: Extension path is not a regular directory: {ext_dir} (zero changes made)")
    if os.path.dirname(os.path.realpath(ext_dir)) != os.path.realpath(ext_base):
        raise SystemExit(f"ERROR: Path escapes extensions base: {ext_dir} (zero changes made)")
    require_traversable_and_writable(ext_dir, "extension directory")

    found_dirs = set()
    found_files = set()

    def on_walk_error(exc: OSError) -> None:
        raise SystemExit(
            f"ERROR: Directory scan failed during pre-flight ({exc.filename}: {exc}); "
            "aborting with zero changes"
        )

    for root, dirs, files in os.walk(ext_dir, followlinks=False, onerror=on_walk_error):
        for name in dirs:
            full = os.path.join(root, name)
            st = lstat_or_none(full)
            if st is None or not stat.S_ISDIR(st.st_mode) or stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing non-regular directory/symlink: {full} (zero changes made)")
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            if rel not in EXPECTED_DIRS:
                raise SystemExit(f"ERROR: Unexpected directory in manifest: {rel} (zero changes made)")
            require_traversable_and_writable(full, f"extension subdirectory {rel}")
            found_dirs.add(rel)

        for name in files:
            full = os.path.join(root, name)
            st = lstat_or_none(full)
            if st is None or not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
                raise SystemExit(f"ERROR: Refusing special/non-regular file: {full} (zero changes made)")
            if st.st_size <= 0:
                raise SystemExit(f"ERROR: Refusing zero-byte manifest file: {full} (zero changes made)")
            rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
            if rel not in EXPECTED_FILES:
                raise SystemExit(f"ERROR: Unexpected file in manifest: {rel} (zero changes made)")
            found_files.add(rel)

    missing_files = sorted(EXPECTED_FILES - found_files)
    missing_dirs = sorted(EXPECTED_DIRS - found_dirs)
    if missing_files or missing_dirs:
        raise SystemExit(
            f"ERROR: Incomplete manifest (missing_files={missing_files}, missing_dirs={missing_dirs}; zero changes made)"
        )

    sys.stderr.write(
        f"Pre-flight OK (dby-osk intact, {len(found_files)} regular files, {len(found_dirs)} dirs, "
        f"ext_base & backup parent writable, 0 specials/symlinks).\n"
    )
    print("1")
else:
    sys.stderr.write(
        "Pre-flight OK (dby-osk intact; extension directory absent, backup parent writable, "
        "will only clean gsettings residue if any).\n"
    )
    print("0")
PY
)"

echo "[2/4] Disabling ${EXT_ID} if loaded..."
gnome-extensions disable "${EXT_ID}" 2>/dev/null || true

echo "[3/4] Filtering ONLY ${EXT_ID} out of enabled-extensions and disabled-extensions..."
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
    if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
        raise SystemExit(f"ERROR: Unexpected {key} format: {raw!r}")
    return parsed


def write_list(key: str, items: list[str]) -> None:
    formatted = "[" + ", ".join(repr(x) for x in items) + "]"
    subprocess.check_call(["gsettings", "set", "org.gnome.shell", key, formatted])


for key in ("enabled-extensions", "disabled-extensions"):
    current = read_list(key)
    filtered = [x for x in current if x != ext_id]
    if key == "enabled-extensions" and "dby-osk@dby.w09" not in filtered:
        raise SystemExit("ERROR: Safety abort: dby-osk@dby.w09 missing from enabled-extensions!")
    if filtered != current:
        write_list(key, filtered)
        print(f"Removed {ext_id} from {key}.")
    else:
        print(f"{ext_id} not present in {key}.")
PY

echo "[4/4] Exclusively archiving verified extension directory (zero rm -rf) and strict post-check..."
BACKUP_DIR=""
ARCHIVED_PATH=""
if [ "${EXT_PRESENT}" = "1" ]; then
    mkdir -p "${BACKUP_BASE}"
    BACKUP_DIR="$(mktemp -d "${BACKUP_BASE}/restore-charge-limit-${TS}.XXXXXX")"
    ARCHIVED_PATH="${BACKUP_DIR}/${EXT_ID}"
    mv -- "${EXT_DIR}" "${ARCHIVED_PATH}"
    echo "Moved ${EXT_DIR} -> ${ARCHIVED_PATH}"
else
    echo "Extension directory already absent."
fi

# Strict post-restore read-back verification:
# 1. Re-read both enabled-extensions and disabled-extensions via gsettings; abort on any error or residue.
# 2. Explicit os.lstat(EXT_DIR) MUST raise FileNotFoundError (any EACCES or remaining entry aborts).
# 3. If archived, verify complete archived manifest via explicit os.lstat + os.walk(onerror=...).
python3 - "${EXT_ID}" "${EXT_DIR}" "${ARCHIVED_PATH}" <<'PY'
import ast
import os
import stat
import subprocess
import sys

ext_id, ext_dir, archived_path = sys.argv[1:4]

EXPECTED_DIRS = {
    "schemas",
}
EXPECTED_FILES = {
    "metadata.json",
    "extension.js",
    "logic.js",
    "schemas/org.gnome.shell.extensions.matepad-charge-limit.gschema.xml",
    "schemas/gschemas.compiled",
}


def read_list_strict(key: str) -> list[str]:
    try:
        raw = subprocess.check_output(
            ["gsettings", "get", "org.gnome.shell", key],
            text=True,
        ).strip()
    except Exception as exc:
        raise SystemExit(f"ERROR: Post-check read-back failed for {key}: {exc}")
    if raw.startswith("@as "):
        raw = raw[4:]
    try:
        parsed = ast.literal_eval(raw)
    except Exception as exc:
        raise SystemExit(f"ERROR: Post-check invalid {key} syntax ({raw!r}): {exc}")
    if not isinstance(parsed, list) or not all(isinstance(x, str) for x in parsed):
        raise SystemExit(f"ERROR: Post-check invalid {key} type: {raw!r}")
    return parsed


enabled_after = read_list_strict("enabled-extensions")
disabled_after = read_list_strict("disabled-extensions")

if "dby-osk@dby.w09" not in enabled_after:
    raise SystemExit("ERROR: Post-check failed: dby-osk@dby.w09 missing from enabled-extensions!")
if ext_id in enabled_after:
    raise SystemExit(f"ERROR: Post-check failed: {ext_id} still present in enabled-extensions!")
if ext_id in disabled_after:
    raise SystemExit(f"ERROR: Post-check failed: {ext_id} still present in disabled-extensions!")

# Explicit os.lstat on source path: MUST raise FileNotFoundError
try:
    st_rem = os.lstat(ext_dir)
except FileNotFoundError:
    pass
except OSError as exc:
    raise SystemExit(f"ERROR: Post-check lstat failed on source {ext_dir}: {exc}")
else:
    raise SystemExit(f"ERROR: Post-check failed: source path still exists ({ext_dir}, mode={oct(st_rem.st_mode)})!")

# If archived, verify complete archived manifest
if archived_path:
    try:
        arch_st = os.lstat(archived_path)
    except OSError as exc:
        raise SystemExit(f"ERROR: Post-check archive lstat failed ({archived_path}): {exc}")
    if stat.S_ISLNK(arch_st.st_mode) or not stat.S_ISDIR(arch_st.st_mode):
        raise SystemExit(f"ERROR: Post-check archive is not a regular directory: {archived_path}")

    found_dirs = set()
    found_files = set()

    def on_walk_error(exc: OSError) -> None:
        raise SystemExit(f"ERROR: Post-check archive walk failed ({exc.filename}: {exc})")

    for root, dirs, files in os.walk(archived_path, followlinks=False, onerror=on_walk_error):
        for name in dirs:
            full = os.path.join(root, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                raise SystemExit(f"ERROR: Post-check archive invalid dir: {full}")
            rel = os.path.relpath(full, archived_path).replace(os.sep, "/")
            found_dirs.add(rel)
        for name in files:
            full = os.path.join(root, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise SystemExit(f"ERROR: Post-check archive invalid file: {full}")
            if st.st_size <= 0:
                raise SystemExit(f"ERROR: Post-check archive empty file: {full}")
            rel = os.path.relpath(full, archived_path).replace(os.sep, "/")
            found_files.add(rel)

    if found_dirs != EXPECTED_DIRS or found_files != EXPECTED_FILES:
        raise SystemExit(
            f"ERROR: Post-check archive manifest mismatch "
            f"(dirs={sorted(found_dirs)}, files={sorted(found_files)})"
        )

print(f"Post-check OK (enabled={enabled_after}, disabled={disabled_after}, source=removed, archive_verified={bool(archived_path)}).")
PY

if [ -n "${BACKUP_DIR}" ]; then
    echo "Backup archive: ${BACKUP_DIR}"
fi
echo "Restore complete (zero rm -rf used; other extensions and battery limit_pct untouched)."
