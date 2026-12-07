"""The guest snippets that find Chromium's browser process and the CDP proxy (checks_browsers._chromium_pid_cmd,
_proxy_pid_cmd), run with sh against a fake /proc: a zombie Chromium child (comm kept, cmdline empty) is not a
second browser process (release gate e6d93b410, 2026-11-23: browsers.survive found ['330', '417'])."""
import os
import subprocess
import tempfile
import unittest

import checks_browsers as b


def proc_entry(root, pid, comm, argv, ppid=1):
    d = os.path.join(root, str(pid))
    os.makedirs(d)
    with open(os.path.join(d, "status"), "w") as f:
        f.write(f"Name:\t{comm}\nPPid:\t{ppid}\n")
    with open(os.path.join(d, "comm"), "w") as f:
        f.write(comm + "\n")
    with open(os.path.join(d, "cmdline"), "wb") as f:
        f.write(b"".join(a.encode() + b"\0" for a in argv))


def run(cmd):
    return subprocess.run(["sh", "-c", cmd], capture_output=True, text=True, check=True).stdout.split()


class BrowserPids(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.proc = self.t.name
        proc_entry(self.proc, 330, "chromium", ["/usr/bin/chromium", "--remote-debugging-port=9222", "--headless"])
        proc_entry(self.proc, 351, "chromium", ["/usr/bin/chromium", "--type=renderer", "--lang=en-US"], ppid=352)
        proc_entry(self.proc, 352, "chromium", ["/usr/bin/chromium", "--type=zygote"], ppid=330)
        proc_entry(self.proc, 417, "chromium", [], ppid=330)  # a zombie: comm kept, cmdline gone
        proc_entry(self.proc, 500, "node", ["node", "/opt/browser/cdp-proxy.js"])
        proc_entry(self.proc, 501, "node", ["node", "/opt/other.js"])

    def tearDown(self):
        self.t.cleanup()

    def test_the_browser_process_is_the_one_chromium_without_a_type_and_a_zombie_is_not_counted(self):
        self.assertEqual(run(b._chromium_pid_cmd(self.proc)), ["330"])

    def test_a_child_forked_but_not_yet_execed_is_not_a_second_browser_process(self):
        proc_entry(self.proc, 418, "chromium", ["/usr/bin/chromium", "--remote-debugging-port=9222", "--headless"], ppid=330)
        self.assertEqual(run(b._chromium_pid_cmd(self.proc)), ["330"])

    def test_two_live_browser_processes_are_still_both_reported(self):
        proc_entry(self.proc, 600, "chromium", ["/usr/bin/chromium", "--remote-debugging-port=9223"])
        self.assertEqual(sorted(run(b._chromium_pid_cmd(self.proc))), ["330", "600"])

    def test_the_proxy_is_the_node_running_cdp_proxy(self):
        self.assertEqual(run(b._proxy_pid_cmd(self.proc)), ["500"])

    def test_the_guest_commands_read_the_real_proc(self):
        self.assertIn("for d in /proc/[0-9]*", b._CHROMIUM_PID)
        self.assertIn("${d#/proc/}", b._CHROMIUM_PID)
        self.assertIn("${d#/proc/}", b._PROXY_PID)


if __name__ == "__main__":
    unittest.main()
