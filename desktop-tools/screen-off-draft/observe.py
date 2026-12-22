#!/usr/bin/env python3
"""DBY-W09 GNOME 46 foreground observer. No sleep method or installation."""
import json
import os
from pathlib import Path
import subprocess

MUTTER = "org.gnome.Mutter.DisplayConfig"
SAVER = "org.gnome.ScreenSaver"
SESSION = "org.gnome.SessionManager"
POWER = "org.freedesktop.UPower"
LOGIN = "org.freedesktop.login1"
IDLE = "org.gnome.Mutter.IdleMonitor"
PROPS = "org.freedesktop.DBus.Properties"
OFF = 3  # Candidate Mutter OFF, verify against physical panel before any rollout.
WAIT_MS = 90_000


def path(name):
    return "/" + name.replace(".", "/")


def call(bus, name, method, *, interface=None, obj=None, sig="", args=()):
    return bus.call_blocking(name, obj or path(name), interface or name,
                             method, sig, args, timeout=2)


def get(bus, name, key, interface=None, obj=None):
    return call(bus, name, "Get", interface=PROPS, obj=obj, sig="ss",
                args=(interface or name, key))


def read(file):
    return Path(file).read_text().strip()


def battery(system):
    supplies = Path("/sys/class/power_supply")
    sockets = list(supplies.glob("*/online"))
    return (get(system, POWER, "OnBattery") == 1
            and read(supplies / "dby-fg/status") == "Discharging"
            and supplies / "dby-chg/online" in sockets
            and all(read(s) == "0" for s in sockets))


def traffic():
    # Intentionally strict in observation mode. Even LAN chatter can veto.
    return {p.name: tuple(int(read(p / "statistics" / f"{d}_bytes"))
                          for d in ("rx", "tx"))
            for p in Path("/sys/class/net").iterdir() if p.name != "lo"}


def media_running(nodes):
    if not any(n.get("type") == "PipeWire:Interface:Core" for n in nodes):
        raise ValueError("PipeWire unavailable")
    return any(n.get("type") == "PipeWire:Interface:Node"
               and n["info"]["state"] == "running" for n in nodes)


def veto(user, system, baseline):
    manager = LOGIN + ".Manager"
    sessions = call(system, LOGIN, "ListSessions", interface=manager)
    if len(sessions) != 1 or sessions[0][1] != os.getuid() or sessions[0][3] != "seat0":
        return "other session or SSH"
    if not get(system, LOGIN, "Active", LOGIN + ".Session", sessions[0][4]):
        return "seat inactive"
    if call(system, LOGIN, "CanSuspend", interface=manager) != "yes":
        return "suspend permission"
    for name in user.list_names():
        if name.startswith("org.mpris.MediaPlayer2."):
            status = get(user, name, "PlaybackStatus", "org.mpris.MediaPlayer2.Player",
                         "/org/mpris/MediaPlayer2")
            if status not in ("Paused", "Stopped"):
                return "player"
    data = subprocess.check_output(["/usr/bin/pw-dump"], timeout=3)
    if media_running(json.loads(data)):
        return "PipeWire"
    if not baseline or traffic() != baseline:
        return "network changed"
    if not get(user, SESSION, "SessionIsActive") or get(user, SESSION, "InhibitedActions") != 0:
        return "GNOME inactive or inhibited"
    if set(get(system, LOGIN, "BlockInhibited", manager).split(":")) & {"sleep", "idle"}:
        return "logind inhibited"
    if any(get(system, LOGIN, key, manager) for key in ("PreparingForSleep", "PreparingForShutdown")):
        return "power transition"
    if call(user, IDLE, "GetIdletime", obj=path(IDLE) + "/Core") < WAIT_MS:
        return "recent input"
    return None


def off(user, system):
    if not battery(system) or not call(user, SAVER, "GetActive"):
        return False
    if get(user, MUTTER, "PowerSaveMode") != OFF:
        return False
    if read("/sys/class/drm/card1-DP-1/status") != "disconnected":
        return False
    # This driver may never report 4. Reject ambiguous states, including 0.
    # 驱动未必报告此值。按未知状态跳过，不能用软件事件证明面板已灭。
    value = read("/sys/class/backlight/panel0-backlight/bl_power")
    print("Mutter OFF, bl_power =", value, flush=True)
    return value == "4"


class Observer:
    def __init__(self, loop, user, system):
        self.loop, self.user, self.system = loop, user, system
        self.timer = None
        self.baseline = None

    def cancel(self, *_):
        if self.timer is not None:
            self.loop.source_remove(self.timer)
            self.timer = None
        self.baseline = None

    def display(self, iface, changed, invalid):
        if iface != MUTTER or ("PowerSaveMode" not in changed and "PowerSaveMode" not in invalid):
            return
        self.cancel()
        if "PowerSaveMode" not in invalid and changed.get("PowerSaveMode") == OFF:
            self.timer = self.loop.timeout_add(3000, self.check)

    def power(self, iface, changed, invalid):
        if iface == POWER and ("OnBattery" in changed or "OnBattery" in invalid):
            self.cancel()

    # 只打印候选结果，不请求挂起。供电或亮屏状态变化时取消观察。
    def check(self):
        self.timer = None
        try:
            if not off(self.user, self.system):
                print("skip: unconfirmed off or power", flush=True)
            elif self.baseline is None:
                self.baseline = traffic()
                self.timer = self.loop.timeout_add(WAIT_MS, self.check)
                return False
            else:
                reason = veto(self.user, self.system, self.baseline)
                if not reason and not off(self.user, self.system):
                    reason = "screen or power changed"
                print("skip: " + reason if reason else "candidate only (dry run)", flush=True)
        except Exception as exc:
            print("skip:", type(exc).__name__, flush=True)
        self.baseline = None
        return False  # Never repeat or retry during this blank interval.


def main():
    import dbus
    from dbus.mainloop.glib import DBusGMainLoop
    from gi.repository import GLib
    DBusGMainLoop(set_as_default=True)
    user, system = dbus.SessionBus(), dbus.SystemBus()
    watch = Observer(GLib, user, system)

    def listen(bus, name, signal, callback, interface=None):
        bus.add_signal_receiver(callback, signal_name=signal, bus_name=name,
                                path=path(name), dbus_interface=interface or name)

    listen(user, MUTTER, "PropertiesChanged", watch.display, PROPS)
    listen(system, POWER, "PropertiesChanged", watch.power, PROPS)
    listen(user, SAVER, "ActiveChanged", lambda active: None if active else watch.cancel())
    listen(user, SAVER, "WakeUpScreen", watch.cancel)
    listen(user, MUTTER, "MonitorsChanged", watch.cancel)
    for signal in ("PrepareForSleep", "PrepareForShutdown", "SessionNew", "SessionRemoved"):
        listen(system, LOGIN, signal, watch.cancel, LOGIN + ".Manager")
    for bus, names in ((user, (SAVER, SESSION, MUTTER, IDLE)), (system, (POWER, LOGIN))):
        for name in names:
            bus.add_signal_receiver(watch.cancel, signal_name="NameOwnerChanged",
                                    bus_name="org.freedesktop.DBus",
                                    dbus_interface="org.freedesktop.DBus", arg0=name)
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
