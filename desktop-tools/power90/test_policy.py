"""Offline. No GI, system bus, system commands, sysfs reads or sleeps."""
import io
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
import sys
if sys.platform == "win32":
    from types import ModuleType
    sys.modules["fcntl"] = ModuleType("fcntl")
import screen_off as o


class Loop:
    def __init__(self):
        self.pending = {}

    def timeout_add(self, ms, fn):
        key = object()
        self.pending[key] = (ms, fn)
        return key

    def source_remove(self, key):
        del self.pending[key]

    def tick(self):
        _, (ms, fn) = self.pending.popitem()
        assert fn() is False
        return ms


class Bus(dict):
    def call_blocking(self, name, obj, interface, method, sig, args, timeout):
        if method == "Suspend":
            self["requests"].append((name, obj, interface, sig, args, self.clock()))
            return
        return self[args[1] if method == "Get" else method]

    def list_names(self):
        return ["org.mpris.MediaPlayer2.test"]


class Policy(unittest.TestCase):
    def setUp(self):
        self.out = self.enterContext(redirect_stdout(io.StringIO()))
        self.bus = Bus(OnBattery=True, PowerSaveMode=3, GetActive=True,
                       ListSessions=[("1", 1000, "user", "seat0", "/local")],
                       Active=True, Type="wayland", requests=[], ListInhibitors=[("sleep", "who", "", "delay", 1, 1)], CanSuspend="yes", PlaybackStatus="Stopped",
                       SessionIsActive=True, InhibitedActions=0, GetIdletime=94000,
                       BlockInhibited="handle-power-key:handle-suspend-key",
                       PreparingForSleep=False, PreparingForShutdown=False)
        self.clock = 1000
        self.bus.clock = lambda: self.clock
        self.enterContext(patch.object(o.time, "monotonic", side_effect=self.bus.clock))
        self.ready = self.enterContext(patch.object(o, "ready", return_value=True))
        self.panel = self.enterContext(patch.object(o, "panel_off", return_value=True))
        self.loop = Loop()
        self.watch = o.Policy(self.loop, self.bus, self.bus)
        self.enterContext(patch.object(o.os, "getuid", return_value=1000, create=True))
        self.sockets = [o.Path("/sys/class/power_supply/dby-chg/online"),
                        o.Path("/sys/class/power_supply/tcpm-example/online")]
        self.enterContext(patch.object(o.Path, "glob", return_value=self.sockets))
        self.values = {"mem_sleep": "s2idle [deep]", "dby-fg/status": "Discharging",
                       "card1-DP-1/status": "disconnected", "online": "0"}
        self.enterContext(patch.object(o, "read", side_effect=self.read))
        self.net = self.enterContext(patch.object(o, "traffic", return_value={"wlp1s0": (5, 9)}))
        self.pw = self.enterContext(patch.object(o.subprocess, "check_output",
            return_value=b'[{"type":"PipeWire:Interface:Core"}]'))

    def read(self, p):
        return next(v for k, v in self.values.items() if o.Path(p).as_posix().endswith(k))

    def display(self, mode):
        self.watch.display(o.MUTTER, {"PowerSaveMode": mode}, [])

    def tick(self):
        self.assertEqual(len(self.loop.pending), 1)
        ms = next(iter(self.loop.pending.values()))[0]
        self.clock += ms / 1000
        self.assertEqual(ms, self.loop.tick())

    def run_out(self):
        for _ in range(5):
            if not self.loop.pending:
                break
            self.tick()
        self.assertFalse(self.loop.pending)

    def cycle(self):
        self.display(0)
        self.display(3)

    def skipped(self):
        self.run_out()
        self.assertEqual(self.bus["requests"], [])

    def test_one_noninteractive_request(self):
        self.cycle()
        self.run_out()
        self.assertEqual(self.bus["requests"], [(o.LOGIN, o.path(o.LOGIN), o.MANAGER,
                                                 "b", (False,), 1092.15)])
        self.display(3)
        self.cycle()
        self.assertFalse(self.loop.pending)

    def test_start_dark_and_unknown(self):
        self.display(3)
        self.assertFalse(self.loop.pending)
        for mode in (1, 2, -1, None):
            self.display(0)
            self.display(mode)
            self.display(3)
            self.assertFalse(self.loop.pending)

    def test_resume_cooldown_requires_new_on(self):
        self.cycle()
        self.watch.transition(True)
        self.watch.transition(False)
        self.cycle()
        self.assertFalse(self.loop.pending)
        self.clock += 100
        self.display(3)
        self.skipped()
        self.cycle()
        self.assertTrue(self.loop.pending)

    def test_cancel_even_during_final_drain(self):
        for fn in (lambda: self.display(0),
                   lambda: self.watch.display(o.MUTTER, {}, ["PowerSaveMode"]),
                   lambda: self.watch.power(o.POWER, {"OnBattery": False}, []),
                   lambda: self.watch.power(o.POWER, {}, ["OnBattery"]),
                   lambda: self.watch.session(o.SESSION, {"SessionIsActive": False}, []),
                   lambda: self.watch.session(o.LOGIN + ".Seat", {}, ["ActiveSession"]),
                   lambda: self.watch.cancel(False)):
            self.cycle()
            for _ in range(3):
                self.tick()
            fn()
            self.assertFalse(self.loop.pending)

    def test_unknown_or_external_power(self):
        for key, val in (("online", "1"), ("dby-fg/status", "Charging"),
                         ("card1-DP-1/status", "connected"), ("mem_sleep", "[s2idle] deep")):
            with patch.dict(self.values, {key: val}):
                self.cycle()
                self.skipped()
        self.sockets.clear()
        self.cycle()
        self.skipped()

    def test_root_gate(self):
        self.ready.return_value = False
        self.cycle()
        self.assertFalse(self.loop.pending)
        self.ready.return_value = True
        self.cycle()
        self.tick()
        self.ready.return_value = False
        self.skipped()

    def test_kms_on_and_unsupported(self):
        for v in (False, OSError()):
            self.panel.side_effect = [v]
            self.cycle()
            self.skipped()

    def test_late_veto(self):
        for k, v in (("Active", False), ("Type", "tty"), ("GetActive", False),
                     ("ListSessions", self.bus["ListSessions"] * 2), ("CanSuspend", "challenge"),
                     ("OnBattery", False), ("PowerSaveMode", 0), ("InhibitedActions", 4),
                     ("InhibitedActions", 8), ("BlockInhibited", "sleep"),
                     ("ListInhibitors", [("idle", "", "", "block", 1, 1)]),
                     ("SessionIsActive", False), ("PreparingForShutdown", True),
                     ("PreparingForSleep", True), ("GetIdletime", 89999)):
            with self.subTest(k=k):
                self.cycle()
                for _ in range(3):
                    self.tick()
                with patch.dict(self.bus, {k: v}):
                    self.skipped()

    def test_media(self):
        for v in ("Playing", "unknown"):
            with patch.dict(self.bus, PlaybackStatus=v):
                self.cycle()
                self.skipped()
        for data in (b'[{"type":"PipeWire:Interface:Core"},'
                     b'{"type":"PipeWire:Interface:Node","info":{"state":"running"}}]',
                     b'[]', b'broken'):
            self.pw.return_value = data
            self.cycle()
            self.skipped()

    def test_multiple_pipewire_batches(self):
        a = b'[{"type":"PipeWire:Interface:Core"}]\n'
        self.pw.return_value = a + b'[]'
        self.assertIsNone(o.media(self.bus))
        self.pw.return_value = a + b'[{"type":"PipeWire:Interface:Node","info":{"state":"running"}}]'
        self.assertEqual(o.media(self.bus), "PipeWire")
        self.pw.return_value = a + b'[truncated'
        self.assertRaises(ValueError, o.media, self.bus)

    def test_transfer(self):
        for change in ({"wlp1s0": (70000, 9)}, {"wlp1s0": (5, 80000)}, {"wlp1s0": (4, 9)},
                       {}, {"usb": (5, 9)}):
            self.net.return_value = {"wlp1s0": (5, 9)}
            self.cycle()
            self.tick()
            self.net.return_value = change
            self.skipped()
        self.cycle()
        self.tick()
        self.tick()
        self.net.return_value = {"usb": (5000, 9)}
        self.skipped()

    def test_stale(self):
        self.cycle()
        self.tick()
        self.clock += 20
        self.skipped()

    def test_bus_error(self):
        del self.bus["OnBattery"]
        self.cycle()
        self.skipped()
        self.assertIn("skip:", self.out.getvalue())


if __name__ == "__main__":
    unittest.main()
