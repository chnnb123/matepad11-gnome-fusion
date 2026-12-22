"""Build device-specific replacements from byte-exact local originals, never on tablet."""
import difflib
from hashlib import sha256
from pathlib import Path

HERE = Path(__file__).resolve().parent
ORIG = HERE.parent / "work/power90-original"
HASH = {
    "matepad-suspend": "93c8e5745bacaa0b62ee9753a49461b9ed50d7312fbcc7685eb0dcae2ae68ed6",
    "dby-suspend-probe": "38d1e27a3793940bbba85304e4ec551df3c05361c6bcbc009bcb840ddcd98e96",
}


# 仅生成候选脚本。延迟合盖检查必须在挂起流程前退出，防止唤醒后再次挂起。
def suspend(s):
    s = s[:s.index("dpms() {")] + r'''dpms() {
	session_up || return 1
	if command -v kscreen-doctor >/dev/null 2>&1; then
		timeout 5 runuser -u "$SESSION_USER" -- env XDG_RUNTIME_DIR=/run/user/$uid \
			WAYLAND_DISPLAY=wayland-0 QT_QPA_PLATFORM=wayland kscreen-doctor --dpms off
	else
		# GNOME Wayland. Never activate another compositor or change the lock policy.
		timeout 4 runuser -u "$SESSION_USER" -- env XDG_RUNTIME_DIR=/run/user/$uid \
			DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus \
			/usr/bin/busctl --user --auto-start=no --timeout=2 set-property \
			org.gnome.Mutter.DisplayConfig /org/gnome/Mutter/DisplayConfig \
			org.gnome.Mutter.DisplayConfig PowerSaveMode i 3
	fi
	log "screens off ($?)"
}

''' + s[s.index("# Is the built-in"):]
    s = s.replace("hall-cover/ { s = 0", r"hall-cover|msmgpio[[:space:]]+113[[:space:]]+Edge[[:space:]]+gpio_keys/ { s = 0")
    pos = s.index("# -- before")
    s = s[:pos] + '''# A delayed cover job must never enter the suspend path or blank an opened lid.
if [ "$#" -gt 0 ]; then
	[ "$1" = --cover-recheck ] || exit 2
	cover_closed && panel_on && dpms off
	exit 0
fi

''' + s[pos:]
    s = s.replace("\ndpms off\n", "\npanel_on && dpms off\n")
    return s[:s.index("# KWin turns the outputs on when logind")] + '''# Check again after the desktop has processed resume.
if cover_closed; then
	systemd-run --quiet --no-block --collect --on-active=3 \
/usr/local/sbin/matepad-suspend --cover-recheck
fi
exit $rc
'''


# 恢复时先等无线驱动枚举。只有原有接口和物理设备都消失才考虑重绑。
def probe(s):
    s = s.replace('printf \'wifi_ip=%s\\n\' "$(ip -4 -br a show 2>/dev/null | awk \'/wlp|wlan/ {print $3}\' | head -1)"',
                  '''printf 'wifi_ip=%s\\n' "$(ip -4 -o addr show scope global 2>/dev/null | awk '$2 ~ /^(wlp|wlan)/ && $3 == "inet" {print $4; exit}')"''')
    s = s.replace('if [ -z "$net" ]; then', '''if [ -z "$net" ] && [ -n "$(snap_get wifi_net "$DIR/pre")" ]; then
		# Give the existing driver time to enumerate before considering a PCI rebind.
		sleep 2
		net=$(ls /sys/class/net 2>/dev/null | grep -E '^wlp|^wlan' | head -1)
	fi
	if [ -z "$net" ] && [ -n "$(snap_get wifi_net "$DIR/pre")" ] &&
	   [ -n "$(snap_get wifi_phy "$DIR/pre")" ] && [ -d /sys/class/ieee80211 ] &&
	   [ -z "$(ls /sys/class/ieee80211 2>/dev/null)" ]; then''')
    s = s[:s.index("\t# NetworkManager")] + '''	# NetworkManager restores associations after PrepareForSleep(false).
	# No IPv4 alone does not establish that a link needs intervention.

''' + s[s.index("\t# 声卡："):]
    s = s.replace(r"nt36523\|novatek", r"nt36523\|novatek\|input_mt_wrapper")
    s = s.replace("heal=\"$heal touch-missing\"", "printf 'touch=not-enumerated\\n' >>\"$out\"")
    s = s.replace("\tprintf 'backlight=", '''	printf 'battery_pct=%s\\n' "$(cat /sys/class/power_supply/dby-fg/capacity 2>/dev/null)"
	printf 'battery_status=%s\\n' "$(cat /sys/class/power_supply/dby-fg/status 2>/dev/null)"
	printf 'backlight=''')
    assert "ip -4 -o addr" in s and "ifdown" not in s and "nmcli" not in s
    return s


if __name__ == "__main__":
    for name, fn in zip(HASH, (suspend, probe)):
        data = (ORIG / name).read_bytes()
        # 匹配原件后才能按文本锚点生成补丁。运行本工具时不得禁用断言。
        assert sha256(data).hexdigest() == HASH[name]
        orig = data.decode()
        modified = fn(orig)
        (ORIG / (name + ".new")).write_bytes(modified.encode())
        (HERE / (name + ".diff")).write_bytes("".join(difflib.unified_diff(
            orig.splitlines(True), modified.splitlines(True), name, name + ".new")).encode())
        print(name, sha256(modified.encode()).hexdigest())
