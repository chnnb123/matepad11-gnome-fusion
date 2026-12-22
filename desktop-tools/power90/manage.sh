#!/bin/bash
# Invoked by the two PC shortcuts. Never read or pipe a password.
set -euo pipefail
cd "$HOME/.local/share/matepad-screen-off-v1"
unit=matepad-screen-off.service
dest="$HOME/.config/systemd/user/$unit"
verify() { sha256sum --check --status <<< "$1  $2"; }
check_user() {
    verify afeb3a1da3af550ed63fed74c0c64ff991af023028eefff4541deac43c58476f panel.py
    verify 5e17764b8713ee110007c2ebc3e3b6597adfe702cca8371d924bd2a86c9bdbd7 screen_off.py
    verify 37336c96ef8f95dca9e82b38dc50c9ca462869ab2672a5d3abf93ab0ec3eddd0 test_policy.py
    verify d71abe4bc1c99c108ca12b37a38ba7fb49b6029b3178ed70074bea90e8567657 "$unit"
    verify 6adb52b00267ae20192e9eba4c211ef1d74b240ebd590692f370094b2c773c19 system_fix.py
    if [[ -e $dest || -L $dest ]]; then
        [[ ! -L $dest ]] && cmp "$dest" "$unit" || { echo 'Unit changed, aborting'; exit 1; }
    fi
}
originals() {
    verify 93c8e5745bacaa0b62ee9753a49461b9ed50d7312fbcc7685eb0dcae2ae68ed6 /usr/local/sbin/matepad-suspend &&
    verify 38d1e27a3793940bbba85304e4ec551df3c05361c6bcbc009bcb840ddcd98e96 /usr/local/libexec/dby-suspend-probe
}
admin() {
    # Verify the exact bytes being executed even if the source changes while prompting.
    sudo "$@" /usr/bin/python3 -IB -c '
import sys, hashlib, pathlib
sys.argv = sys.argv[1:]
__file__ = sys.argv[0]
source = pathlib.Path(__file__).read_bytes()
if hashlib.sha256(source).hexdigest() != "6adb52b00267ae20192e9eba4c211ef1d74b240ebd590692f370094b2c773c19":
    sys.exit("Unexpected installer")
exec(compile(source, __file__, "exec"))
' "$PWD/system_fix.py" "$mode"
}
check_user
mode=${1:-check}
case "$mode" in
    install|check|user-only)
        verify 0942da0a299fd880752ffd04306b1090ba5b1fa09b18049396062f734f4984d9 matepad-suspend.new
        verify b0320bf03ac0be8d9f0833b792f20e343b06ff31d3a1fe1236dd7ab819dd5841 dby-suspend-probe.new
        /bin/sh -n matepad-suspend.new
        /bin/sh -n dby-suspend-probe.new
        /usr/bin/python3 -BEs test_policy.py
        /usr/bin/python3 -IB system_fix.py selftest | tail -1
        systemd-analyze --user verify "./$unit"
        if [[ $mode == check ]]; then
            /usr/bin/python3 -BEs screen_off.py --check
            exit 0
        fi
        if [[ $mode == install ]]; then
            if [[ ${2:-} == noninteractive ]]; then admin -n; else admin; fi
            /usr/bin/python3 -BEs -c 'from system_fix import ready; raise SystemExit(not ready())'
        else
            originals
        fi
        [[ -e $dest ]] || install -m 644 "$unit" "$dest"
        systemctl --user daemon-reload
        systemctl --user enable "$unit"
        systemctl --user restart "$unit"
        sleep 2
        systemctl --user is-enabled "$unit"
        systemctl --user is-active "$unit"
        journalctl --user -u "$unit" -n 3 --no-pager
        if [[ $mode == install ]]; then
            echo "Installed. Wait for a fresh screen-off event on battery."
        else
            echo "User service running. Suspend disabled pending administrator install."
        fi
        ;;
    restore)
        if [[ -e $dest ]]; then
            systemctl --user disable --now "$unit"
            cmp "$dest" "$unit"
            unlink "$dest"
            systemctl --user daemon-reload
        fi
        if ! originals; then admin; fi
        originals
        if systemctl --user is-active --quiet "$unit"; then exit 1; fi
        echo "Restored. Original hashes verified. Inert backups and installer retained."
        ;;
    *) exit 2 ;;
esac
