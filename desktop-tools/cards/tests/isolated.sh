#!/bin/sh
set -eu
umask 077
ulimit -c 0
if [ "${1:-}" != inside ]; then
    test -f tests/isolated.sh
    # 测试会模拟点击。只能使用独立的 Xvfb 显示和会话总线。
    base=$(mktemp -d "$PWD/run.XXXXXXXX")
    mkdir "$base/runtime" "$base/home" "$base/cache" "$base/config" "$base/data" "$base/tmp"
    printf '%s\n' '<busconfig><type>session</type><listen>unix:tmpdir='"$base"'/runtime</listen><policy context="default"><allow send_destination="*"/><allow receive_sender="*"/><allow own="*"/></policy></busconfig>' > "$base/bus.conf"
    echo "$base"
    exec env -i PATH=/usr/bin:/bin LANG=C.UTF-8 USER="$(id -un)" HOME="$base/home" \
        XDG_RUNTIME_DIR="$base/runtime" XDG_CACHE_HOME="$base/cache" XDG_CONFIG_HOME="$base/config" \
        XDG_DATA_HOME="$base/data" XDG_CURRENT_DESKTOP=GNOME XDG_SESSION_TYPE=x11 TMPDIR="$base/tmp" \
        GSETTINGS_BACKEND=keyfile NO_AT_BRIDGE=1 GTK_A11Y=none LIBGL_ALWAYS_SOFTWARE=1 \
        GIO_USE_VFS=local GIO_USE_VOLUME_MONITOR=unix ANIMATIONS="${ANIMATIONS:-false}" \
        xvfb-run -a -s "-screen 0 ${SIZE:-1280x800}x24 -nolisten tcp" \
        dbus-run-session --config-file="$base/bus.conf" -- sh tests/isolated.sh inside
fi
test "$XDG_RUNTIME_DIR" != "/run/user/$(id -u)"
export DBUS_SYSTEM_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"
ext="$XDG_DATA_HOME/gnome-shell/extensions"
mkdir -p "$ext"
if test -f tests/probe.js; then
    cp -r matepad-overview-cards@local "$ext/"
    mkdir "$ext/probe@local"
    cp tests/probe.js "$ext/probe@local/extension.js"
    echo '{"uuid":"probe@local","name":"Private test","description":"Xvfb only","shell-version":["46"]}' > "$ext/probe@local/metadata.json"
    gsettings set org.gnome.shell enabled-extensions "['matepad-overview-cards@local', 'probe@local']"
fi
gsettings set org.gnome.desktop.interface enable-animations "$ANIMATIONS"
gsettings set org.gnome.mutter dynamic-workspaces false
gsettings set org.gnome.desktop.wm.preferences num-workspaces 3
log="$HOME/shell.log"
timeout -k 2 45 gnome-shell --x11 --sm-disable >"$log" 2>&1 &
job=$!
trap 'kill "$job" 2>/dev/null || true; wait "$job" || true' EXIT
for n in $(seq 1 50); do
    if xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'; then break; fi
    if ! kill -0 "$job" 2>/dev/null; then break; fi
    sleep 0.2
done
if test -f tests/probe.js; then
    timeout 36 python3 tests/windows.py || { tail -40 "$log"; exit 1; }
else
    sleep 2
fi
grep -E 'CARDS |JS ERROR|Gjs-|MatePad Overview|[Cc]lutter-|St-CRITICAL' "$log" || true
if grep -Eq 'JS ERROR|Gjs-CRITICAL|[Cc]lutter-CRITICAL|St-CRITICAL' "$log"; then exit 1; fi
