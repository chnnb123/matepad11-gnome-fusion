#!/usr/bin/env bash
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"
export XDG_CURRENT_DESKTOP="${XDG_CURRENT_DESKTOP:-ubuntu:GNOME}"

SVC_NAME="matepad-default-landscape.service"
UNIT_DIR="${HOME}/.config/systemd/user"
UNIT_FILE="${UNIT_DIR}/${SVC_NAME}"
WANTS_DIR="${UNIT_DIR}/graphical-session.target.wants"
WANTS_LINK="${WANTS_DIR}/${SVC_NAME}"
SCRIPT_BASE="${HOME}/.local/share"
SCRIPT_DIR="${SCRIPT_BASE}/matepad-default-landscape"
BACKUP_BASE="${HOME}/.local/share/dby-theme-backup"
TS="$(date +%Y%m%d-%H%M%S)"

# [1/4] Strict pre-flight read-only validation BEFORE stopping/disabling or mutating anything.
# Checks: ancestor chains (no symlinks), wants leaf symlink uniqueness & target,
# regular file/dir lstat checks (rejecting symlinks/FIFOs/sockets/devices),
# os.walk with strict onerror abort, and complete manifest validation.
echo "[1/4] Pre-flight read-only validation..."
python3 - "${HOME}" "${UNIT_DIR}" "${UNIT_FILE}" "${WANTS_DIR}" "${WANTS_LINK}" "${SCRIPT_BASE}" "${SCRIPT_DIR}" "${BACKUP_BASE}" "${SVC_NAME}" <<'PY'
import os
import stat
import sys

(
    home_dir,
    unit_dir,
    unit_file,
    wants_dir,
    wants_link,
    script_base,
    script_dir,
    backup_base,
    svc_name,
) = sys.argv[1:10]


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


check_ancestor_chain(unit_dir, home_dir)
check_ancestor_chain(script_base, home_dir)
check_ancestor_chain(backup_base, home_dir)

# Validate unit_file if present (strict regular file, never symlink/FIFO/special)
unit_present = os.path.lexists(unit_file)
if unit_present:
    st_u = os.lstat(unit_file)
    if stat.S_ISLNK(st_u.st_mode) or not stat.S_ISREG(st_u.st_mode):
        raise SystemExit(f"ERROR: Unit file is not a regular file: {unit_file} (zero changes made)")
    if os.path.dirname(os.path.realpath(unit_file)) != os.path.realpath(unit_dir):
        raise SystemExit(f"ERROR: Unit file escapes user systemd dir: {unit_file} (zero changes made)")

# Validate wants directory and leaf wants symlink uniqueness/target
if os.path.lexists(wants_dir):
    st_wd = os.lstat(wants_dir)
    if stat.S_ISLNK(st_wd.st_mode) or not stat.S_ISDIR(st_wd.st_mode):
        raise SystemExit(f"ERROR: Wants path is not a regular directory: {wants_dir} (zero changes made)")

wants_present = os.path.lexists(wants_link)
if wants_present:
    st_wl = os.lstat(wants_link)
    if not stat.S_ISLNK(st_wl.st_mode):
        raise SystemExit(f"ERROR: Wants entry is not a symlink: {wants_link} (zero changes made)")
    raw_target = os.readlink(wants_link)
    resolved_target = os.path.normpath(os.path.join(os.path.dirname(wants_link), raw_target))
    expected_abs = os.path.abspath(unit_file)
    if resolved_target != expected_abs:
        raise SystemExit(
            f"ERROR: Wants symlink target mismatch: {wants_link} -> {raw_target} "
            f"(expected {expected_abs}; zero changes made)"
        )
    if unit_present and os.path.realpath(wants_link) != os.path.realpath(unit_file):
        raise SystemExit(
            f"ERROR: Wants symlink realpath mismatch: {wants_link} (zero changes made)"
        )

# Ensure no unexpected duplicate wants symlinks exist under other *.wants directories
if os.path.isdir(unit_dir):
    try:
        unit_dir_entries = os.listdir(unit_dir)
    except OSError as exc:
        raise SystemExit(f"ERROR: Failed to scan {unit_dir}: {exc} (zero changes made)")
    for entry in unit_dir_entries:
        if not entry.endswith(".wants"):
            continue
        candidate_dir = os.path.join(unit_dir, entry)
        if os.path.abspath(candidate_dir) == os.path.abspath(wants_dir):
            continue
        extra_link = os.path.join(candidate_dir, svc_name)
        if os.path.lexists(extra_link):
            raise SystemExit(
                f"ERROR: Unexpected duplicate wants link found: {extra_link} (zero changes made)"
            )

# Validate script directory with strict onerror abort and exact file manifest
expected_files = {"ensure-landscape.py"}
script_present = os.path.lexists(script_dir)
found_files = set()
if script_present:
    st_d = os.lstat(script_dir)
    if stat.S_ISLNK(st_d.st_mode) or not stat.S_ISDIR(st_d.st_mode):
        raise SystemExit(f"ERROR: Script dir is not a regular directory: {script_dir} (zero changes made)")
    if os.path.dirname(os.path.realpath(script_dir)) != os.path.realpath(script_base):
        raise SystemExit(f"ERROR: Script dir escapes share base: {script_dir} (zero changes made)")

    def on_walk_error(exc: OSError) -> None:
        raise SystemExit(
            f"ERROR: Directory scan failed during pre-flight ({exc.filename}: {exc}); "
            "aborting with zero changes"
        )

    for root, dirs, files in os.walk(script_dir, followlinks=False, onerror=on_walk_error):
        for dname in dirs:
            full = os.path.join(root, dname)
            raise SystemExit(f"ERROR: Unexpected subdirectory in script dir: {full} (zero changes made)")
        for fname in files:
            full = os.path.join(root, fname)
            st_f = os.lstat(full)
            if stat.S_ISLNK(st_f.st_mode) or not stat.S_ISREG(st_f.st_mode):
                raise SystemExit(f"ERROR: Refusing symlink/non-regular file: {full} (zero changes made)")
            rel = os.path.relpath(full, script_dir).replace(os.sep, "/")
            if rel not in expected_files:
                raise SystemExit(f"ERROR: Unexpected file outside manifest: {rel} (zero changes made)")
            found_files.add(rel)

    missing = sorted(expected_files - found_files)
    if missing:
        raise SystemExit(f"ERROR: Missing expected manifest files in script dir: {missing} (zero changes made)")

print(
    f"Pre-flight OK (unit_present={unit_present}, wants_link_present={wants_present}, "
    f"script_present={script_present}, manifest_files={sorted(found_files)}, 0 symlinks/specials)."
)
PY

# [2/4] Stop and disable service; ANY stop/disable failure aborts immediately before archiving.
echo "[2/4] Stopping and disabling ${SVC_NAME}..."
if [ -e "${UNIT_FILE}" ] || [ -L "${WANTS_LINK}" ] || systemctl --user is-active --quiet "${SVC_NAME}" 2>/dev/null; then
    if ! systemctl --user stop "${SVC_NAME}"; then
        echo "ERROR: systemctl --user stop ${SVC_NAME} failed; aborting without archiving files." >&2
        exit 1
    fi
fi

if [ -L "${WANTS_LINK}" ] || systemctl --user is-enabled --quiet "${SVC_NAME}" 2>/dev/null; then
    if ! systemctl --user disable "${SVC_NAME}"; then
        echo "ERROR: systemctl --user disable ${SVC_NAME} failed; aborting without archiving files." >&2
        exit 1
    fi
fi

# [3/4] Exclusively create timestamped backup directory via mktemp -d and archive (zero rm -rf).
echo "[3/4] Archiving service unit and script directory (no rm -rf)..."
BACKUP_DIR=""
ensure_backup_dir() {
    if [ -z "${BACKUP_DIR}" ]; then
        mkdir -p "${BACKUP_BASE}"
        BACKUP_DIR="$(mktemp -d "${BACKUP_BASE}/restore-default-landscape-${TS}.XXXXXX")"
    fi
}

if [ ! -L "${UNIT_FILE}" ] && [ -f "${UNIT_FILE}" ]; then
    ensure_backup_dir
    mv -- "${UNIT_FILE}" "${BACKUP_DIR}/${SVC_NAME}"
    echo "Moved ${UNIT_FILE} -> ${BACKUP_DIR}/${SVC_NAME}"
else
    echo "Unit file already absent: ${UNIT_FILE}"
fi

if [ ! -L "${SCRIPT_DIR}" ] && [ -d "${SCRIPT_DIR}" ]; then
    ensure_backup_dir
    mv -- "${SCRIPT_DIR}" "${BACKUP_DIR}/matepad-default-landscape"
    echo "Moved ${SCRIPT_DIR} -> ${BACKUP_DIR}/matepad-default-landscape"
else
    echo "Script directory already absent: ${SCRIPT_DIR}"
fi

# [4/4] Reload systemd user daemon and strictly verify BOTH exit codes and output text.
echo "[4/4] Reloading systemd user daemon and verifying clean removal..."
systemctl --user daemon-reload

set +e
ACTIVE_OUT="$(systemctl --user is-active "${SVC_NAME}" 2>&1)"
ACTIVE_RC=$?
ENABLED_OUT="$(systemctl --user is-enabled "${SVC_NAME}" 2>&1)"
ENABLED_RC=$?
set -e

ACTIVE_STATE="$(printf '%s' "${ACTIVE_OUT}" | tr -d '\r')"
ENABLED_STATE="$(printf '%s' "${ENABLED_OUT}" | tr -d '\r')"

# systemd 255: inactive unit returns rc=3 (loaded) or rc=4 (unloaded/not-found) with exact text 'inactive'.
# Empty output or D-Bus errors (e.g. rc=1) MUST fail verification.
if ! { { [ "${ACTIVE_RC}" -eq 3 ] || [ "${ACTIVE_RC}" -eq 4 ]; } && [ "${ACTIVE_STATE}" = "inactive" ]; }; then
    echo "ERROR: Verification failed: is-active returned rc=${ACTIVE_RC}, output='${ACTIVE_STATE}' (expected rc=3|4 and 'inactive')." >&2
    exit 1
fi

# systemd 255: disabled returns rc=1/'disabled'; removed unit returns rc=4/'not-found'.
# Empty output or bus errors MUST fail verification.
if ! { { [ "${ENABLED_RC}" -eq 1 ] && [ "${ENABLED_STATE}" = "disabled" ]; } || { [ "${ENABLED_RC}" -eq 4 ] && [ "${ENABLED_STATE}" = "not-found" ]; }; }; then
    echo "ERROR: Verification failed: is-enabled returned rc=${ENABLED_RC}, output='${ENABLED_STATE}' (expected rc=1/'disabled' or rc=4/'not-found')." >&2
    exit 1
fi

if [ -L "${WANTS_LINK}" ] || [ -e "${WANTS_LINK}" ]; then
    echo "ERROR: Verification failed: residual wants link still exists at ${WANTS_LINK}." >&2
    exit 1
fi

if [ -L "${UNIT_FILE}" ] || [ -e "${UNIT_FILE}" ] || [ -L "${SCRIPT_DIR}" ] || [ -e "${SCRIPT_DIR}" ]; then
    echo "ERROR: Verification failed: unit file or script directory still present." >&2
    exit 1
fi

echo "Verification OK (is-active: rc=${ACTIVE_RC} '${ACTIVE_STATE}', is-enabled: rc=${ENABLED_RC} '${ENABLED_STATE}', wants_link=absent)."
if [ -n "${BACKUP_DIR}" ]; then
    echo "Backup archive: ${BACKUP_DIR}"
fi
echo "Restore complete (zero rm -rf used; user monitors.xml and orientation-lock untouched)."
