#!/usr/bin/env python3
"""Isolated regression test suite for restore-matepad11-charge-toggle.sh.

Runs every test inside a fresh disposable TemporaryDirectory + dbus-run-session
with isolated HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, and XDG_RUNTIME_DIR so the
user's real ~/.config/dconf/user and installed extensions are never touched.

Covers:
  - Original 8 scenarios (normal archive & filter, idempotent absent dir,
    missing dby-osk, symlink file, FIFO, unexpected file, missing manifest file,
    symlink in ancestor chain).
  - Hardened P1 scenarios:
    * EACCES (chmod 0000) on extensions parent dir -> pre-flight abort, zero changes
    * Unwritable archive parent dir (chmod 0500) -> pre-flight abort, zero changes
    * Unwritable extensions parent dir (chmod 0500) -> pre-flight abort, zero changes
    * Post-restore read-back gsettings failure -> non-zero exit
    * Post-restore read-back stale EXT_ID -> non-zero exit
    * Post-restore incomplete archive manifest -> non-zero exit
"""

import argparse
import os
import shutil
import stat
import subprocess
import sys
import tempfile

EXT_ID = "matepad-charge-limit@matepad11.local"
MANIFEST_FILES = [
    "metadata.json",
    "extension.js",
    "logic.js",
    "schemas/org.gnome.shell.extensions.matepad-charge-limit.gschema.xml",
    "schemas/gschemas.compiled",
]


def chmod_tree_writable(path: str) -> None:
    """Restore owner rwx/rw permissions so TemporaryDirectory cleanup never fails."""
    if not os.path.exists(path):
        return
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    for root, dirs, files in os.walk(path, topdown=True, followlinks=False):
        for d in dirs:
            p = os.path.join(root, d)
            try:
                if not os.path.islink(p):
                    os.chmod(p, 0o700)
            except OSError:
                pass
        for f in files:
            p = os.path.join(root, f)
            try:
                if not os.path.islink(p):
                    os.chmod(p, 0o600)
            except OSError:
                pass


def make_executable(path: str, content: str) -> None:
    with open(path, "w", encoding="utf-8", newline="\n") as fp:
        fp.write(content)
    os.chmod(path, 0o755)


def run_restore_case(
    name: str,
    restore_script: str,
    ext_src_dir: str,
    setup_fn,
    expect_rc: int,
    verify_fn,
) -> None:
    tmp = tempfile.mkdtemp(prefix="restore-iso-")
    try:
        home = os.path.join(tmp, "home")
        cfg = os.path.join(tmp, "config")
        data = os.path.join(home, ".local", "share")
        rt = os.path.join(tmp, "runtime")
        shim_bin = os.path.join(tmp, "shim-bin")
        for d in (home, cfg, data, rt, shim_bin):
            os.makedirs(d, mode=0o700, exist_ok=True)

        env = os.environ.copy()
        env["HOME"] = home
        env["XDG_CONFIG_HOME"] = cfg
        env["XDG_DATA_HOME"] = data
        env["XDG_RUNTIME_DIR"] = rt
        env.pop("DBUS_SESSION_BUS_ADDRESS", None)
        env.pop("DCONF_PROFILE", None)
        env.pop("GSETTINGS_BACKEND", None)

        ext_base = os.path.join(home, ".local", "share", "gnome-shell", "extensions")
        ext_dir = os.path.join(ext_base, EXT_ID)
        backup_base = os.path.join(home, ".local", "share", "dby-theme-backup")
        os.makedirs(ext_base, exist_ok=True)

        def populate_valid_ext() -> None:
            os.makedirs(os.path.join(ext_dir, "schemas"), exist_ok=True)
            for rel in MANIFEST_FILES:
                shutil.copy2(os.path.join(ext_src_dir, rel), os.path.join(ext_dir, rel))

        ctx = {
            "tmp": tmp,
            "home": home,
            "ext_base": ext_base,
            "ext_dir": ext_dir,
            "backup_base": backup_base,
            "shim_bin": shim_bin,
            "populate_valid_ext": populate_valid_ext,
            "use_shim_path": False,
        }
        gsettings_init = setup_fn(ctx)

        run_path = f"{shim_bin}:{env['PATH']}" if ctx["use_shim_path"] else env["PATH"]
        real_gsettings = shutil.which("gsettings")
        if not real_gsettings:
            raise RuntimeError("gsettings binary not found on PATH")

        script = f"""
set -u
"{real_gsettings}" set org.gnome.shell enabled-extensions "{gsettings_init['enabled']}"
"{real_gsettings}" set org.gnome.shell disabled-extensions "{gsettings_init['disabled']}"
PATH="{run_path}" bash "{restore_script}"
RC=$?
echo "__RC__=$RC"
echo "__EN__=$("{real_gsettings}" get org.gnome.shell enabled-extensions)"
echo "__DIS__=$("{real_gsettings}" get org.gnome.shell disabled-extensions)"
exit 0
"""
        res = subprocess.run(
            ["dbus-run-session", "--", "bash", "-c", script],
            env=env,
            text=True,
            capture_output=True,
            check=True,
        )
        out = res.stdout + "\n" + res.stderr
        rc = None
        en = None
        dis = None
        for line in out.splitlines():
            if line.startswith("__RC__="):
                rc = int(line.split("=", 1)[1])
            elif line.startswith("__EN__="):
                en = line.split("=", 1)[1]
            elif line.startswith("__DIS__="):
                dis = line.split("=", 1)[1]

        if expect_rc == 0:
            assert rc == 0, f"[{name}] expected rc=0 got {rc}:\n{out}"
        else:
            assert rc != 0, f"[{name}] expected non-zero rc got 0:\n{out}"

        verify_fn(ctx, en, dis, out)
        print(f"RESTORE_TEST_PASS: {name}")
    finally:
        chmod_tree_writable(tmp)
        shutil.rmtree(tmp, ignore_errors=False)


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolated test suite for restore-matepad11-charge-toggle.sh")
    parser.add_argument(
        "--restore-script",
        default=os.environ.get("RESTORE_SCRIPT", "./restore-matepad11-charge-toggle.sh"),
        help="Path to restore-matepad11-charge-toggle.sh",
    )
    parser.add_argument(
        "--ext-dir",
        default=os.path.dirname(os.path.abspath(__file__)),
        help="Directory containing extension manifest files including schemas/gschemas.compiled",
    )
    args = parser.parse_args()

    restore_script = os.path.abspath(args.restore_script)
    ext_src_dir = os.path.abspath(args.ext_dir)

    if not os.path.isfile(restore_script):
        raise SystemExit(f"ERROR: restore script not found: {restore_script}")
    for rel in MANIFEST_FILES:
        if not os.path.isfile(os.path.join(ext_src_dir, rel)):
            raise SystemExit(f"ERROR: extension manifest file missing: {os.path.join(ext_src_dir, rel)}")

    # Case A: Normal archive & filter preserving other extensions in exact order (item-by-item check on BOTH lists)
    def setup_a(ctx):
        ctx["populate_valid_ext"]()
        return {
            "enabled": "['dby-osk@dby.w09', 'openbar@neuromorph', 'matepad-charge-limit@matepad11.local', 'matepad-recents@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local', 'other-disabled@example.local']",
        }

    def verify_a(ctx, en, dis, out):
        import ast
        assert not os.path.lexists(ctx["ext_dir"]), "ext_dir should be archived"
        en_list = ast.literal_eval(en)
        dis_list = ast.literal_eval(dis)
        assert en_list == [
            "dby-osk@dby.w09",
            "openbar@neuromorph",
            "matepad-recents@matepad11.local",
        ], f"bad enabled list: {en_list}"
        assert dis_list == [
            "matepad-overview-cards@local",
            "other-disabled@example.local",
        ], f"bad disabled list: {dis_list}"
        entries = [e for e in os.listdir(ctx["backup_base"]) if e.startswith("restore-charge-limit-")]
        assert len(entries) == 1, f"expected 1 archive dir, got {entries}"
        for rel in MANIFEST_FILES:
            p = os.path.join(ctx["backup_base"], entries[0], EXT_ID, rel)
            assert os.path.isfile(p) and os.lstat(p).st_size > 0
        assert "Post-check OK" in out

    run_restore_case("A_normal_archive_and_filter", restore_script, ext_src_dir, setup_a, 0, verify_a)

    # Case B: Idempotent when extension directory is already absent
    def setup_b(ctx):
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_b(ctx, en, dis, out):
        assert en == "['dby-osk@dby.w09']", f"bad enabled: {en}"
        assert dis == "['matepad-overview-cards@local']", f"bad disabled: {dis}"
        assert "Post-check OK" in out

    run_restore_case("B_absent_dir_idempotent", restore_script, ext_src_dir, setup_b, 0, verify_b)

    # Case C: Missing dby-osk@dby.w09 -> pre-flight abort, zero changes
    def setup_c(ctx):
        ctx["populate_valid_ext"]()
        return {
            "enabled": "['openbar@neuromorph', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_c(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched"
        assert en == "['openbar@neuromorph', 'matepad-charge-limit@matepad11.local']", f"enabled changed: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled changed: {dis}"

    run_restore_case("C_abort_missing_dby_osk", restore_script, ext_src_dir, setup_c, 1, verify_c)

    # Case D: Symlink inside extension dir -> pre-flight abort, zero changes
    def setup_d(ctx):
        ctx["populate_valid_ext"]()
        os.remove(os.path.join(ctx["ext_dir"], "logic.js"))
        os.symlink("/etc/passwd", os.path.join(ctx["ext_dir"], "logic.js"))
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_d(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir untouched"
        assert EXT_ID in en and EXT_ID in dis, "both lists must remain untouched"

    run_restore_case("D_abort_symlink_file", restore_script, ext_src_dir, setup_d, 1, verify_d)

    # Case E: FIFO special file -> pre-flight abort, zero changes
    def setup_e(ctx):
        ctx["populate_valid_ext"]()
        os.remove(os.path.join(ctx["ext_dir"], "logic.js"))
        os.mkfifo(os.path.join(ctx["ext_dir"], "logic.js"))
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_e(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir untouched"
        assert EXT_ID in en, "enabled untouched"

    run_restore_case("E_abort_fifo_special_file", restore_script, ext_src_dir, setup_e, 1, verify_e)

    # Case F: Unexpected extra file -> pre-flight abort, zero changes
    def setup_f(ctx):
        ctx["populate_valid_ext"]()
        with open(os.path.join(ctx["ext_dir"], "evil.txt"), "w", encoding="utf-8") as fp:
            fp.write("x")
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_f(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir untouched"
        assert EXT_ID in en, "enabled untouched"

    run_restore_case("F_abort_unexpected_file", restore_script, ext_src_dir, setup_f, 1, verify_f)

    # Case G: Missing manifest file -> pre-flight abort, zero changes
    def setup_g(ctx):
        ctx["populate_valid_ext"]()
        os.remove(os.path.join(ctx["ext_dir"], "logic.js"))
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_g(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir untouched"
        assert EXT_ID in en, "enabled untouched"

    run_restore_case("G_abort_missing_manifest_file", restore_script, ext_src_dir, setup_g, 1, verify_g)

    # Case H: Symlink in ancestor chain -> pre-flight abort, zero changes
    def setup_h(ctx):
        real_target = os.path.join(ctx["home"], "real_ext_base")
        os.makedirs(real_target, exist_ok=True)
        os.rmdir(ctx["ext_base"])
        os.symlink(real_target, ctx["ext_base"])
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_h(ctx, en, dis, out):
        assert os.path.islink(ctx["ext_base"]), "symlink untouched"
        assert EXT_ID in en, "enabled untouched"

    run_restore_case("H_abort_symlink_ancestor", restore_script, ext_src_dir, setup_h, 1, verify_h)

    # Case I (P1): EACCES (chmod 0000) on extensions parent dir -> explicit lstat/listdir aborts, zero changes
    def setup_i(ctx):
        ctx["populate_valid_ext"]()
        os.chmod(ctx["ext_base"], 0o000)
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_i(ctx, en, dis, out):
        os.chmod(ctx["ext_base"], 0o700)
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched on EACCES"
        assert en == "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']", f"enabled mutated on EACCES: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled mutated on EACCES: {dis}"
        assert "Permission denied" in out or "Cannot traverse" in out or "lstat failed" in out

    run_restore_case("I_abort_eacces_ext_base", restore_script, ext_src_dir, setup_i, 1, verify_i)

    # Case J (P1): Unwritable archive parent dir (chmod 0500) -> pre-flight aborts BEFORE gsettings mutation
    def setup_j(ctx):
        ctx["populate_valid_ext"]()
        os.makedirs(ctx["backup_base"], mode=0o700, exist_ok=True)
        os.chmod(ctx["backup_base"], 0o500)
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_j(ctx, en, dis, out):
        os.chmod(ctx["backup_base"], 0o700)
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched when backup parent unwritable"
        assert en == "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']", f"enabled mutated: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled mutated: {dis}"
        assert "backup archive parent" in out

    run_restore_case("J_abort_unwritable_backup_dir", restore_script, ext_src_dir, setup_j, 1, verify_j)

    # Case K (P1): Unwritable extensions parent dir (chmod 0500) -> pre-flight aborts BEFORE gsettings mutation
    def setup_k(ctx):
        ctx["populate_valid_ext"]()
        os.chmod(ctx["ext_base"], 0o500)
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_k(ctx, en, dis, out):
        os.chmod(ctx["ext_base"], 0o700)
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched when ext_base unwritable"
        assert en == "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']", f"enabled mutated: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled mutated: {dis}"
        assert "extensions parent" in out

    run_restore_case("K_abort_unwritable_ext_base", restore_script, ext_src_dir, setup_k, 1, verify_k)

    # Case L (P1): Post-restore read-back gsettings error MUST fail restore (never report success)
    def setup_l(ctx):
        ctx["populate_valid_ext"]()
        ctx["use_shim_path"] = True
        real_gs = shutil.which("gsettings")
        counter = os.path.join(ctx["tmp"], "gs_count")
        make_executable(
            os.path.join(ctx["shim_bin"], "gsettings"),
            f"""#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "get" ] && [ "${{3:-}}" = "enabled-extensions" ]; then
    c=0
    if [ -f "{counter}" ]; then c=$(cat "{counter}"); fi
    c=$((c + 1))
    echo "$c" > "{counter}"
    # 1st get=pre-flight, 2nd get=step 3 filter, 3rd get=step 4 post-check read-back
    if [ "$c" -ge 3 ]; then
        echo "simulated dconf read-back failure" >&2
        exit 1
    fi
fi
exec "{real_gs}" "$@"
""",
        )
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_l(ctx, en, dis, out):
        assert "Post-check read-back failed" in out
        assert "Restore complete" not in out

    run_restore_case("L_fail_readback_gsettings_error", restore_script, ext_src_dir, setup_l, 1, verify_l)

    # Case M (P1): Post-restore read-back sees stale EXT_ID -> MUST fail restore
    def setup_m(ctx):
        ctx["populate_valid_ext"]()
        ctx["use_shim_path"] = True
        real_gs = shutil.which("gsettings")
        counter = os.path.join(ctx["tmp"], "gs_count_m")
        make_executable(
            os.path.join(ctx["shim_bin"], "gsettings"),
            f"""#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "get" ] && [ "${{3:-}}" = "enabled-extensions" ]; then
    c=0
    if [ -f "{counter}" ]; then c=$(cat "{counter}"); fi
    c=$((c + 1))
    echo "$c" > "{counter}"
    # 1st get=pre-flight, 2nd get=step 3 filter, 3rd get=step 4 post-check read-back
    if [ "$c" -ge 3 ]; then
        echo "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']"
        exit 0
    fi
fi
exec "{real_gs}" "$@"
""",
        )
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_m(ctx, en, dis, out):
        assert "still present in enabled-extensions" in out
        assert "Restore complete" not in out

    run_restore_case("M_fail_readback_stale_enabled", restore_script, ext_src_dir, setup_m, 1, verify_m)

    # Case N (P1): Post-restore archive manifest incomplete -> MUST fail restore
    def setup_n(ctx):
        ctx["populate_valid_ext"]()
        ctx["use_shim_path"] = True
        real_mv = shutil.which("mv")
        make_executable(
            os.path.join(ctx["shim_bin"], "mv"),
            f"""#!/usr/bin/env bash
set -euo pipefail
"{real_mv}" "$@"
# Deliberately remove logic.js from archived copy to simulate truncated archive
dst="${{@: -1}}"
rm -f "${{dst}}/logic.js"
""",
        )
        return {
            "enabled": "['dby-osk@dby.w09', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local']",
        }

    def verify_n(ctx, en, dis, out):
        assert "archive manifest mismatch" in out
        assert "Restore complete" not in out

    run_restore_case("N_fail_readback_incomplete_archive", restore_script, ext_src_dir, setup_n, 1, verify_n)

    # Case O (P1): ext_dir itself chmod 0500 (read+exec only, not writable -> cross-parent rename(2) would fail EACCES)
    # Must abort in pre-flight with ZERO changes to both lists and intact source tree!
    def setup_o(ctx):
        ctx["populate_valid_ext"]()
        os.chmod(ctx["ext_dir"], 0o500)
        return {
            "enabled": "['dby-osk@dby.w09', 'openbar@neuromorph', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_o(ctx, en, dis, out):
        os.chmod(ctx["ext_dir"], 0o700)
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched on 0500 abort"
        for rel in MANIFEST_FILES:
            p = os.path.join(ctx["ext_dir"], rel)
            assert os.path.isfile(p) and os.lstat(p).st_size > 0, f"source file missing/altered: {rel}"
        assert en == "['dby-osk@dby.w09', 'openbar@neuromorph', 'matepad-charge-limit@matepad11.local']", f"enabled mutated: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled mutated: {dis}"
        assert "extension directory" in out

    run_restore_case("O_abort_unwritable_ext_dir_0500", restore_script, ext_src_dir, setup_o, 1, verify_o)

    # Case P (P1): Zero-byte manifest file caught in pre-flight with ZERO changes to both lists and source tree!
    def setup_p(ctx):
        ctx["populate_valid_ext"]()
        with open(os.path.join(ctx["ext_dir"], "logic.js"), "wb") as fp:
            fp.truncate(0)
        return {
            "enabled": "['dby-osk@dby.w09', 'openbar@neuromorph', 'matepad-charge-limit@matepad11.local']",
            "disabled": "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']",
        }

    def verify_p(ctx, en, dis, out):
        assert os.path.isdir(ctx["ext_dir"]), "ext_dir must remain untouched on zero-byte abort"
        for rel in MANIFEST_FILES:
            p = os.path.join(ctx["ext_dir"], rel)
            assert os.path.isfile(p), f"source file missing: {rel}"
        assert os.lstat(os.path.join(ctx["ext_dir"], "logic.js")).st_size == 0
        assert en == "['dby-osk@dby.w09', 'openbar@neuromorph', 'matepad-charge-limit@matepad11.local']", f"enabled mutated: {en}"
        assert dis == "['matepad-overview-cards@local', 'matepad-charge-limit@matepad11.local']", f"disabled mutated: {dis}"
        assert "zero-byte manifest file" in out

    run_restore_case("P_abort_zero_byte_manifest_file", restore_script, ext_src_dir, setup_p, 1, verify_p)

    print("ALL_16_RESTORE_ISOLATED_TESTS_PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
