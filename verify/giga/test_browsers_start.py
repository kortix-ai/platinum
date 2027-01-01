"""browsers.restored_start's guest script (checks_browsers_start.guest_times) run with sh against a fake
/proc: the proxy's and Chromium's start ticks, which scan the supervisor runs (the shell's read, or the
old fork per process), and the gap the check judges."""
import os
import subprocess
import tempfile
import unittest

import checks_browsers_start as s
from test_browser_pids import proc_entry

# The two supervisor scans as apps/api/src/browsers/image.ts writes them: KILL_CHROMIUM in the
# supervisor's `kc` function, and the loop it replaced.
READ_SCAN = ('kc(){ for d in /proc/[0-9]*; do read -r pc 2>/dev/null <$d/comm || pc=; '
             'case $pc in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done; }')
FORK_SCAN = ('for d in /proc/[0-9]*; do\n    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) '
             'kill -9 "${d#/proc/}" 2>/dev/null;; esac\n  done')


def stat(root, pid, start_ticks):
    # /proc/<pid>/stat: field 22 is the start time in clock ticks since boot.
    fields = [str(pid), "(x)", "S"] + ["0"] * 18 + [str(start_ticks)] + ["0"] * 10
    with open(os.path.join(root, str(pid), "stat"), "w") as f:
        f.write(" ".join(fields) + "\n")


def run(cmd):
    return subprocess.run(["sh", "-c", cmd], capture_output=True, text=True, check=True).stdout


class RestoredStart(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.proc = os.path.join(self.t.name, "proc")
        os.makedirs(self.proc)
        self.log = os.path.join(self.t.name, "pt-app.log")
        with open(self.log, "w") as f:
            f.write("[pt-browser] restored from the template image; starting a fresh Chromium\n")
        proc_entry(self.proc, 500, "node", ["node", "/run/pt-browser/cdp-proxy.js"])
        stat(self.proc, 500, 1324)
        proc_entry(self.proc, 693, "chromium", ["/usr/bin/chromium", "--headless=new", "--remote-debugging-port=9222"])
        stat(self.proc, 693, 1334)
        proc_entry(self.proc, 700, "chromium", ["/opt/chrome-for-testing/chromium", "--type=zygote"], ppid=693)
        stat(self.proc, 700, 1340)

    def tearDown(self):
        self.t.cleanup()

    def supervisor(self, scan):
        proc_entry(self.proc, 183, "sh", ["sh", "-c", f"exec >>/var/log/pt-app.log 2>&1\nwhile :; do\n  {scan}\n  rm -f x\ndone"])
        stat(self.proc, 183, 900)

    def times(self):
        return s.parse_times(run(s.guest_times(self.proc, self.log)))

    def test_a_supervisor_with_the_read_scan_and_its_gap(self):
        self.supervisor(READ_SCAN)
        t = self.times()
        self.assertEqual((t["proxy"], t["chromium"], t["sup"], t["via"]), (1324, 1334, "read", "restore"))
        self.assertEqual(s.spawn_gap_ms(t), 10 * 1000 / t["tck"])
        self.assertLessEqual(s.spawn_gap_ms(t), s.GAP_MAX_MS)

    def test_the_old_fork_scan_is_told_apart(self):
        self.supervisor(FORK_SCAN)
        self.assertEqual(self.times()["sup"], "fork")

    def test_neither_scan_nor_a_restore(self):
        os.remove(self.log)
        t = self.times()
        self.assertEqual((t["sup"], t["via"]), ("unknown", "boot"))

    def test_no_chromium_gives_no_gap(self):
        for f in os.listdir(os.path.join(self.proc, "693")):
            os.remove(os.path.join(self.proc, "693", f))
        os.rmdir(os.path.join(self.proc, "693"))
        self.assertIsNone(s.spawn_gap_ms(self.times()))

    def test_the_patterns_in_the_script_match_the_real_scan_text(self):
        # The image's own KILL_CHROMIUM is READ_SCAN (apps/api/src/browsers/image.test.ts runs it).
        self.assertIn("read -r pc ", READ_SCAN)
        self.assertIn('cat "$d/comm"', FORK_SCAN)
        self.assertIn("for d in /proc/[0-9]*", s.GUEST_TIMES)


if __name__ == "__main__":
    unittest.main()
