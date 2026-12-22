"""Run only isolated functions with fixtures. Never execute the full suspend hooks."""
from pathlib import Path
import os
import subprocess
import unittest
import build


class Hooks(unittest.TestCase):
    def setUp(self):
        self.s = (build.ORIG / "matepad-suspend.new").read_text(encoding="utf8")
        self.p = (build.ORIG / "dby-suspend-probe.new").read_text(encoding="utf8")

    def shell(self, fragment, data=""):
        sh = Path(os.environ["ProgramFiles"]) / "Git/bin/sh.exe" if os.name == "nt" else "sh"
        return subprocess.run([sh, "-c", fragment], input=data, text=True,
                              capture_output=True, check=True).stdout.strip()

    # 只执行截取的函数，超时命令用桩替代，避免访问真实会话。
    def test_gnome_fallback(self):
        dpms = self.s.split("\ndpms() {")[1].split("\n}")[0]
        # timeout is a stub, no session or display access.
        out = self.shell("""session_up() { uid=1000; }
timeout() { printf '%s ' "$@"; }
log() { :; }
command() { return 1; }
SESSION_USER=test
dpms() {""" + dpms + "\n}\ndpms off")
        self.assertIn("busctl --user --auto-start=no --timeout=2 set-property", out)
        self.assertIn("PowerSaveMode i 3", out)
        self.assertNotIn("kscreen-doctor", out)

    def test_open_cover(self):
        branch = self.s.split("# A delayed cover job")[1].split("\n", 1)[1].split("# -- before")[0]
        self.assertNotIn("/sys", branch)
        for status, output in [(1, ""), (0, "off")]:
            self.assertEqual(self.shell("""set -- --cover-recheck
panel_on() { return 0; }
dpms() { echo "$1"; }
cover_closed() { return """ + str(status) + "; }\n" + branch), output)

    def test_user_irqs(self):
        awk = self.s.split("user_irqs() {")[1].split("\n}")[0].replace("/proc/interrupts", "")
        data = """ CPU0 CPU1
142: 8 0 pmic_arb 524301 Edge pm8941_pwrkey
264: 0 2 msmgpio 113 Edge gpio_keys
265: 1 4 msmgpio 111 Edge gpio_keys
"""
        self.assertEqual(self.shell(awk, data), "pm8941_pwrkey=8 gpio_keys=2")

    def test_network(self):
        self.assertNotIn("ifdown", self.p)
        self.assertNotIn("ifup", self.p)
        self.assertNotIn("nmcli device connect", self.p)
        self.assertIn("dby-pci-rebind ath11k_pci", self.p)
        snippet = self.p.split("ip -4 -o addr show scope global 2>/dev/null | ")[1].split(')"')[0]
        self.assertEqual(self.shell(snippet, "2: eth0 inet 192.0.2.1/24\n3: wlp1s0 inet 192.0.2.2/24\n"),
                         "192.0.2.2/24")
        self.assertEqual(self.shell(snippet, "3: wlp1s0 inet6 ::1/128\n"), "")

    def test_touch(self):
        cmd = next(line for line in self.p.splitlines() if "grep -qi 'nt36523" in line).split(" /proc/")[0]
        for inp in ["input_mt_wrapper", "novatek", "nt36523"]:
            self.shell(cmd, 'N: Name="' + inp + '"\n')
        with self.assertRaises(subprocess.CalledProcessError):
            self.shell(cmd, 'N: Name="hall-lid"\n')


if __name__ == "__main__":
    unittest.main()
