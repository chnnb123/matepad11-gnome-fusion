#!/usr/bin/env python3
"""One guarded logind request per new, confirmed battery-only screen-off interval."""
import time
import sys
from panel import panel_off
from system_fix import ready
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
OFF = 3
MANAGER = LOGIN + ".Manager"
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
    return {p.name: tuple(int(read(p / "statistics" / f"{d}_bytes"))
                          for d in ("rx", "tx"))
            for p in Path("/sys/class/net").iterdir() if p.name != "lo"}


def media_running(nodes):
    if not any(n.get("type") == "PipeWire:Interface:Core" for n in nodes):
        raise ValueError("PipeWire unavailable")
    return any(n.get("type") == "PipeWire:Interface:Node"
               and n["info"]["state"] == "running" for n in nodes)


def busy(before, now, limit):
    if not before or before.keys() != now.keys():
        return True
    delta = [v - u for k in before for u, v in zip(before[k], now[k])]
    return min(delta) < 0 or sum(delta) >= limit


def screens_dark(user, system):
    return (battery(system) and call(user, SAVER, "GetActive")
            and get(user, MUTTER, "PowerSaveMode") == OFF
            and read("/sys/class/drm/card1-DP-1/status") == "disconnected"
            and panel_off())


def guards(user, system):
    if not ready() or "[deep]" not in read("/sys/power/mem_sleep"):
        return "system fixes or deep unavailable"
    sessions = call(system, LOGIN, "ListSessions", interface=MANAGER)
    if len(sessions) != 1 or sessions[0][1] != os.getuid() or sessions[0][3] != "seat0":
        return "other session or SSH"
    obj = sessions[0][4]
    if (not get(system, LOGIN, "Active", LOGIN + ".Session", obj)
            or get(system, LOGIN, "Type", LOGIN + ".Session", obj) != "wayland"
            or not get(user, SESSION, "SessionIsActive")):
        return "session inactive"
    if get(user, SESSION, "InhibitedActions") != 0:
        return "GNOME inhibited"
    if set(get(system, LOGIN, "BlockInhibited", MANAGER).split(":")) & {"sleep", "idle"}:
        return "logind inhibited"
    for what, _, _, mode, _, _ in call(system, LOGIN, "ListInhibitors", interface=MANAGER):
        if mode != "delay" and set(what.split(":")) & {"sleep", "idle"}:
            return "logind inhibited"
    if any(get(system, LOGIN, key, MANAGER) for key in ("PreparingForSleep", "PreparingForShutdown")):
        return "power transition"
    return None


def media(user):
    for name in user.list_names():
        if name.startswith("org.mpris.MediaPlayer2."):
            status = get(user, name, "PlaybackStatus", "org.mpris.MediaPlayer2.Player",
                         "/org/mpris/MediaPlayer2")
            if status not in ("Paused", "Stopped"):
                return "player"
    data = subprocess.check_output(["/usr/bin/pw-dump", "-N"], timeout=3)
    # A graph change can append another array to the initial dump.
    decoder = json.JSONDecoder()
    text = data.decode().strip()
    nodes = []
    while text:
        batch, end = decoder.raw_decode(text)
        if not isinstance(batch, list):
            raise ValueError("unexpected PipeWire dump")
        nodes.extend(batch)
        text = text[end:].lstrip()
    if media_running(nodes):
        return "PipeWire"
    return None


def log(*args):
    print(*args, flush=True)


class Policy:
    def __init__(self, loop, user, system):
        self.loop, self.user, self.system = loop, user, system
        self.timer = None
        self.on = False
        self.cooldown = 0

    def cancel(self, *_):
        if self.timer is not None:
            self.loop.source_remove(self.timer)
            log("cancelled")
        self.timer = None

    def transition(self, *_):
        self.cancel()
        self.on = False
        self.cooldown = time.monotonic() + 30

    def display(self, iface, changed, invalid):
        if iface != MUTTER or ("PowerSaveMode" not in changed and "PowerSaveMode" not in invalid):
            return
        mode = None if "PowerSaveMode" in invalid else changed.get("PowerSaveMode")
        was_on, self.on = self.on, mode == 0
        self.cancel()
        if mode == OFF and was_on and time.monotonic() >= self.cooldown:
            self.start()

    def power(self, iface, changed, invalid):
        if iface == POWER and ("OnBattery" in changed or "OnBattery" in invalid):
            self.cancel()

    def session(self, iface, changed, invalid):
        if iface in (LOGIN + ".Seat", LOGIN + ".Session", SESSION):
            if {"ActiveSession", "Active", "SessionIsActive"}.intersection(set(changed) | set(invalid)):
                self.cancel()

    def start(self):
        try:
            if ready() and battery(self.system):
                self.schedule(2000, self.confirm)
            else:
                log("skip: external power or system fixes pending")
        except Exception as exc:
            log("skip:", type(exc).__name__)

    def schedule(self, ms, fn):
        def once():
            self.timer = None
            try:
                reason = fn()
                if reason:
                    log("skip:", reason)
            except Exception as exc:
                log("skip:", type(exc).__name__, str(exc)[:120])
            return False
        self.timer = self.loop.timeout_add(ms, once)

    def confirm(self):
        if not screens_dark(self.user, self.system):
            return "screen off not confirmed"
        reason = guards(self.user, self.system)
        if reason:
            return reason
        self.since = time.monotonic()
        self.initial = traffic()
        log("confirmed panel off on battery, waiting 90 seconds")
        self.schedule(WAIT_MS - 5000, self.sample)

    def sample(self):
        if not screens_dark(self.user, self.system):
            return "screen or power changed"
        self.recent = traffic()
        self.schedule(5000, self.prepare)

    def prepare(self):
        reason = guards(self.user, self.system) or media(self.user)
        if reason:
            return reason
        # Drain queued wake, power, owner and seat signals after the slower probes.
        self.schedule(150, self.request)

    def request(self):
        if not 90 <= time.monotonic() - self.since <= 105:
            return "stale timer"
        if call(self.system, LOGIN, "CanSuspend", interface=MANAGER) != "yes":
            return "suspend permission"
        now = traffic()
        if busy(self.initial, now, 65536) or busy(self.recent, now, 4096):
            return "network traffic"
        if call(self.user, IDLE, "GetIdletime", obj=path(IDLE) + "/Core") < WAIT_MS:
            return "recent input"
        reason = guards(self.user, self.system)
        if reason or not screens_dark(self.user, self.system):
            return reason or "screen or power changed"
        self.transition()
        log("requesting suspend via logind")
        call(self.system, LOGIN, "Suspend", interface=MANAGER, sig="b", args=(False,))


def main():
    import dbus
    from dbus.mainloop.glib import DBusGMainLoop
    from gi.repository import GLib
    DBusGMainLoop(set_as_default=True)
    user, system = dbus.SessionBus(), dbus.SystemBus()
    if sys.argv[1:] == ["--check"]:
        log("fixes_ready", ready(), "battery", battery(system), "KMS_off", panel_off(),
            "Mutter", get(user, MUTTER, "PowerSaveMode"), "screenSaver", call(user, SAVER, "GetActive"),
            "media", media(user), "interfaces", len(traffic()), "CanSuspend",
            call(system, LOGIN, "CanSuspend", interface=MANAGER),
            "GNOME_mask", get(user, SESSION, "InhibitedActions"), "idle_ms",
            call(user, IDLE, "GetIdletime", obj=path(IDLE) + "/Core"),
            "logind", get(system, LOGIN, "BlockInhibited", MANAGER))
        return
    if sys.argv[1:] != ["--watch"]:
        raise SystemExit("choose --check or --watch")
    watch = Policy(GLib, user, system)

    def listen(bus, name, signal, callback, interface=None):
        bus.add_signal_receiver(callback, signal_name=signal, bus_name=name,
                                path=path(name), dbus_interface=interface or name)

    listen(user, MUTTER, "PropertiesChanged", watch.display, PROPS)
    listen(system, POWER, "PropertiesChanged", watch.power, PROPS)
    listen(user, SESSION, "PropertiesChanged", watch.session, PROPS)
    system.add_signal_receiver(watch.session, signal_name="PropertiesChanged",
                               bus_name=LOGIN, dbus_interface=PROPS)
    listen(user, SAVER, "ActiveChanged", lambda active: None if active else watch.cancel())
    listen(user, SAVER, "WakeUpScreen", watch.cancel)
    listen(user, MUTTER, "MonitorsChanged", watch.cancel)
    for signal in ("PrepareForSleep", "PrepareForShutdown"):
        listen(system, LOGIN, signal, watch.transition, MANAGER)
    for signal in ("SessionNew", "SessionRemoved"):
        listen(system, LOGIN, signal, watch.cancel, MANAGER)
    for bus, names in ((user, (SAVER, SESSION, MUTTER, IDLE)), (system, (POWER, LOGIN))):
        for name in names:
            bus.add_signal_receiver(watch.transition, signal_name="NameOwnerChanged",
                                    bus_name="org.freedesktop.DBus",
                                    dbus_interface="org.freedesktop.DBus", arg0=name)
    watch.on = get(user, MUTTER, "PowerSaveMode") == 0
    log("listening for new OFF edge", "fixes_ready", ready(), "on", watch.on,
        "battery", battery(system), "KMS_off", panel_off(), "CanSuspend",
        call(system, LOGIN, "CanSuspend", interface=MANAGER))
    GLib.MainLoop().run()


if __name__ == "__main__":
    main()
