"""browsers.restart_on_request's guest script and parser (checks_browsers_restart): the script parses in
sh, dash and bash; it tells the supervisor that skips its pause by the line image.ts writes (and not by
its own text); and its read of the create's restart (launch files written, the running Chromium's start,
the exits logged) gives the gap the check judges. Only the read-only head of the script runs here: the
rest kills Chromium processes by name."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest

import checks_browsers_restart as r

# The supervisor's lines after a Chromium exit, as apps/api/src/browsers/image.ts writes them.
NEW = 'echo "[pt-browser] Chromium exited ($?); starting it again"\n  kill $w 2>/dev/null\n  rm $R/restart 2>/dev/null || sleep 1\ndone'
OLD = 'echo "[pt-browser] Chromium exited ($?); starting it again"\n  kill $w 2>/dev/null\n  sleep 1\ndone'


def entry(proc, pid, comm, argv, start_ticks=0):
    d = os.path.join(proc, str(pid))
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "comm"), "w") as f:
        f.write(comm + "\n")
    with open(os.path.join(d, "cmdline"), "wb") as f:
        f.write(b"\0".join(a.encode() for a in argv) + b"\0")
    with open(os.path.join(d, "stat"), "w") as f:
        f.write(" ".join([str(pid), f"({comm})", "S"] + ["0"] * 18 + [str(start_ticks)] + ["0"] * 10) + "\n")


class RestartOnRequest(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.proc = os.path.join(self.t.name, "proc")
        self.launch = os.path.join(self.t.name, "launch")
        os.makedirs(self.proc)
        os.makedirs(self.launch)
        self.log = os.path.join(self.t.name, "pt-app.log")

    def tearDown(self):
        self.t.cleanup()

    def head(self):
        """The script up to the kill, on this test's paths."""
        script = r.guest_script(self.launch, self.proc, self.log, up="true")
        return script[:script.index("t=$(date +%s%N)")]

    def test_the_script_parses_in_every_guest_shell(self):
        for sh in ("sh", "dash", "bash"):
            if not shutil.which(sh):
                continue
            p = subprocess.run([sh, "-n", "-c", r.guest_script()], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"{sh}: {p.stderr}")

    def test_it_reads_the_creates_restart_and_tells_the_supervisor_apart(self):
        with open(os.path.join(self.proc, "uptime"), "w") as f:
            f.write("100.00 150.00\n")
        tck = int(subprocess.run(["getconf", "CLK_TCK"], capture_output=True, text=True).stdout)
        entry(self.proc, 1, "sh", ["sh", "-c", NEW])
        # Chromium started 99.5 s after boot, the launch files were written 0.4 s before that.
        entry(self.proc, 700, "chromium", ["/usr/bin/chromium", "--headless=new"], start_ticks=int(99.5 * tck))
        entry(self.proc, 710, "chromium", ["/opt/chrome-for-testing/chromium", "--type=zygote"], start_ticks=int(99.6 * tck))
        flags = os.path.join(self.launch, "flags")
        with open(flags, "w") as f:
            f.write("--disable-quic\n")
        written = time.time() - 0.5 - 0.4
        os.utime(flags, (written, written))
        with open(self.log, "w") as f:
            f.write("[pt-browser] restored from the template image; starting a fresh Chromium\n"
                    "[pt-browser] Chromium exited (137); starting it again\n")
        t = r.parse(subprocess.run(["sh", "-c", self.head()], capture_output=True, text=True).stdout)
        self.assertEqual((t["sup"], t["exits"], t["mark"] in ("gone", "left")), ("new", 1, True))
        # uptime is fixed at 100 s, so the start reads 0.5 s before now; allow the script's own run time.
        self.assertGreaterEqual(t["restart_ms"], 300)
        self.assertLessEqual(t["restart_ms"], 700)
        # The old supervisor; only this script's own command line carries the pattern, and it does not count.
        entry(self.proc, 1, "sh", ["sh", "-c", OLD])
        entry(self.proc, 2, "sh", ["sh", "-c", r.guest_script()])
        self.assertEqual(r.parse(subprocess.run(["sh", "-c", self.head()], capture_output=True, text=True).stdout)["sup"], "old")

    def test_the_parser_reads_each_timing(self):
        out = "sup=new\nfiles_ms=1796331385513\nchromium_ms=1796331385901\nexits=1\nmark=gone\ncrash_spawn_ms=1188\nproxy_ms=1290\n"
        self.assertEqual(r.parse(out), {"sup": "new", "files_ms": 1796331385513, "chromium_ms": 1796331385901, "exits": 1,
                                        "mark": "gone", "crash_spawn_ms": 1188, "proxy_ms": 1290, "restart_ms": 388})
        self.assertEqual(r.parse("sup=old\nfiles_ms=\n"), {"sup": "old"})


if __name__ == "__main__":
    unittest.main()
