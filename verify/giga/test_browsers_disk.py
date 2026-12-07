"""browsers.root_no_barrier's guest script (checks_browsers_disk.guest_disk) run with sh against a fake
/proc/mounts and /proc, and the verdict the check reaches from what it prints."""
import os
import subprocess
import tempfile
import unittest

import checks_browsers_disk as d

# The supervisor's remount as apps/api/src/browsers/image.ts writes it (ROOT_NO_BARRIER).
REMOUNT = 'mount -o remount,barrier=0 / 2>/dev/null || echo "[pt-browser] the root disk keeps its journal barriers"'


def run(cmd):
    return subprocess.run(["sh", "-c", cmd], capture_output=True, text=True, check=True).stdout


class RootNoBarrier(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.proc = os.path.join(self.t.name, "proc")
        os.makedirs(os.path.join(self.proc, "1"))
        self.mounts = os.path.join(self.t.name, "mounts")
        self.scratch = os.path.join(self.t.name, "scratch")
        os.makedirs(self.scratch)

    def tearDown(self):
        self.t.cleanup()

    def guest(self, root_opts, supervisor):
        with open(self.mounts, "w") as f:
            f.write("tmpfs /run tmpfs rw,nosuid,nodev 0 0\n")
            f.write(f"/dev/vda / ext4 {root_opts} 0 0\n")
        with open(os.path.join(self.proc, "1", "cmdline"), "wb") as f:
            f.write(b"\0".join([b"sh", b"-c", supervisor.encode()]) + b"\0")
        return d.parse_disk(run(d.guest_disk(self.mounts, self.proc, self.scratch)))

    def test_a_remounted_guest_passes(self):
        got = self.guest("rw,relatime,nobarrier", f"exec >>/var/log/pt-app.log 2>&1\n{REMOUNT}\n")
        self.assertEqual(got["root"], ["rw", "relatime", "nobarrier"])
        self.assertEqual(got["sup"], "remount")
        self.assertIsInstance(got["fsync_ms"], int)
        self.assertEqual(os.listdir(self.scratch), [])
        self.assertIsNone(d.verdict(got))

    def test_a_supervisor_with_the_remount_and_barriers_still_on_fails(self):
        got = self.guest("rw,relatime", f"{REMOUNT}\n")
        self.assertEqual(d.verdict(got), "the root disk keeps its journal barriers (rw,relatime)")

    def test_a_template_from_before_the_remount_is_skipped_not_passed(self):
        got = self.guest("rw,relatime", "exec >>/var/log/pt-app.log 2>&1\nfor f in x; do :; done\n")
        self.assertEqual(got["sup"], "none")
        self.assertTrue(d.verdict(got).startswith("skip: "))

    def test_the_exec_shell_carrying_the_pattern_does_not_count_as_a_supervisor(self):
        # The check's own command line holds the pattern with a bracket, which the grep does not match.
        self.assertNotIn("remount,barrier=0", d.GUEST_DISK)

    def test_no_root_line(self):
        self.assertEqual(d.verdict(d.parse_disk("sup=none\nfsync_ms=3\n")), "no root mount in /proc/mounts")


if __name__ == "__main__":
    unittest.main()
