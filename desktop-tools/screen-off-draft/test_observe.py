"""Offline. No GI, system bus, system commands, sysfs reads or sleeps."""
import io
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
import observe as o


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
        return self[args[1] if method == "Get" else method]

    def list_names(self):
        return ["org.mpris.MediaPlayer2.test"]


class Policy(unittest.TestCase):
    def setUp(self):
        self.out = self.enterContext(redirect_stdout(io.StringIO()))
        self.bus = Bus(OnBattery=True, PowerSaveMode=3, GetActive=True,
                       ListSessions=[("1", 1000, "user", "seat0", "/local")],
                       Active=True, CanSuspend="yes", PlaybackStatus="Stopped",
                       SessionIsActive=True, InhibitedActions=0, GetIdletime=94000,
                       BlockInhibited="handle-power-key:handle-suspend-key",
                       PreparingForSleep=False, PreparingForShutdown=False)
        self.loop = Loop()
        self.watch = o.Observer(self.loop, self.bus, self.bus)
        self.enterContext(patch.object(o.os, "getuid", return_value=1000, create=True))
        self.sockets = [o.Path("/sys/class/power_supply/dby-chg/online"),
                        o.Path("/sys/class/power_supply/tcpm-example/online")]
        self.enterContext(patch.object(o.Path, "glob", return_value=self.sockets))
        self.values = {"bl_power": "4", "dby-fg/status": "Discharging",
                       "card1-DP-1/status": "disconnected", "online": "0"}
        self.enterContext(patch.object(o, "read", side_effect=self.read))
        self.net = self.enterContext(patch.object(o, "traffic", return_value={"wlp1s0": (5, 9)}))
        self.pw = self.enterContext(patch.object(o.subprocess, "check_output",
            return_value=b'[{"type":"PipeWire:Interface:Core"}]'))

    def read(self, p):
        return next(v for k, v in self.values.items() if o.Path(p).as_posix().endswith(k))

    def display(self, mode):
        self.watch.display(o.MUTTER, {"PowerSaveMode": mode}, [])

    def start(self):
        self.display(3)
        self.assertEqual(self.loop.tick(), 3000)

    def test_once_after_90s(self):
        self.assertFalse(self.loop.pending)
        self.start()
        self.assertEqual(self.loop.tick(), 90000)
        self.assertFalse(self.loop.pending)
        self.assertIn("candidate only (dry run)", self.out.getvalue())

    def test_not_off(self):
        for mode in (0, 1, 2, -1, None):
            self.display(mode)
            self.assertFalse(self.loop.pending)

    def test_cancel(self):
        for change in (lambda: self.display(0),
                       lambda: self.watch.display(o.MUTTER, {}, ["PowerSaveMode"]),
                       lambda: self.watch.power(o.POWER, {"OnBattery": False}, []),
                       lambda: self.watch.power(o.POWER, {}, ["OnBattery"]),
                       lambda: self.watch.cancel(True)):
            self.start()
            change()
            self.assertFalse(self.loop.pending)
            self.assertIsNone(self.watch.baseline)

    def test_duplicate_off(self):
        self.start()
        self.start()
        self.assertEqual(len(self.loop.pending), 1)

    def test_power_and_panel(self):
        for key, value in (("online", "1"), ("dby-fg/status", "Charging"),
                           ("bl_power", "0"), ("card1-DP-1/status", "connected")):
            with self.subTest(key=key), patch.dict(self.values, {key: value}):
                self.start()
                self.assertFalse(self.loop.pending)
        self.sockets.clear()
        self.start()
        self.assertFalse(self.loop.pending)

    def test_veto_at_timeout(self):
        for key, val in [("OnBattery", False), ("GetActive", False), ("PowerSaveMode", 0),
                         ("Active", False), ("ListSessions", self.bus["ListSessions"] * 2),
                         ("CanSuspend", "challenge"), ("PlaybackStatus", "Playing"),
                         ("InhibitedActions", 4), ("InhibitedActions", 8),
                         ("BlockInhibited", "handle-power-key:sleep"),
                         ("BlockInhibited", "idle"), ("SessionIsActive", False),
                         ("PreparingForSleep", True), ("PreparingForShutdown", True),
                         ("GetIdletime", 89999)]:
            with self.subTest(key=key, val=val):
                self.start()
                with patch.dict(self.bus, {key: val}):
                    self.loop.tick()
                self.assertFalse(self.loop.pending)
                self.assertNotIn("candidate", self.out.getvalue())

    def test_download_and_interface_change(self):
        for net in ({"wlp1s0": (6, 9)}, {"wlp1s0": (5, 10)}, {"usb0": (5, 9)}, {}):
            self.net.return_value = {"wlp1s0": (5, 9)}
            self.start()
            self.net.return_value = net
            self.loop.tick()
            self.assertNotIn("candidate", self.out.getvalue())

    def test_media_or_unknown(self):
        for data in (b'[{"type":"PipeWire:Interface:Core"},'
                     b'{"type":"PipeWire:Interface:Node","info":{"state":"running"}}]',
                     b'[]', b'broken'):
            self.start()
            self.pw.return_value = data
            self.loop.tick()
            self.assertNotIn("candidate", self.out.getvalue())

    def test_last_second_wake(self):
        self.start()
        self.pw.side_effect = lambda *a, **kw: (self.bus.update(GetActive=False)
                                                or b'[{"type":"PipeWire:Interface:Core"}]')
        self.loop.tick()
        self.assertNotIn("candidate", self.out.getvalue())

    def test_unreadable(self):
        del self.bus["OnBattery"]
        self.start()
        self.assertFalse(self.loop.pending)
        self.assertIn("skip:", self.out.getvalue())


if __name__ == "__main__":
    unittest.main()
