"""storage.zero_punch's probes, parser and verdict, and the check run end to end with its probes executed on this
machine (a temp dir for the guest's disk): a disk that keeps every write passes, one whose zero overwrite of flushed
data did not land (a punch that left the old bytes), or that loses a file across the stop and start, fails."""
import contextlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import checks_storage_zero_punch as s
from core import REGISTRY, Fail


class Local:
    """A sandbox whose shell is this machine's sh, with its disk in a temp dir. `mangle` rewrites a probe first."""

    def __init__(self, mangle=lambda cmd: cmd, lose_on_restart=None):
        self.mangle, self.lose, self.metrics, self.deleted, self.restarted = mangle, lose_on_restart, {}, [], False

    def create(self, shape=None, **kw):
        self.shape = shape
        return "sbx_1", 100

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        r = subprocess.run(["sh", "-c", self.mangle(cmd)], capture_output=True, text=True)
        if check_rc and r.returncode != 0:
            raise Fail(f"exit {r.returncode}: {r.stderr[-200:]}")
        return r.stdout, r.returncode, 5

    def restart(self):
        self.restarted = True
        if self.lose:
            os.remove(os.path.join(s.DIR, self.lose))

    def metric(self, k, v):
        self.metrics[k] = v

    @contextlib.contextmanager
    def cleanup_phase(self, **kw):
        yield

    def delete(self, sid):
        self.deleted.append(sid)


@unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("dd"), "GNU coreutils, /dev/urandom")
class EndToEnd(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        saved = (s.DIR, s.SHM, s.DROP, s.ZERO_MIB, s.DATA_MIB)
        s.DIR, s.SHM, s.DROP, s.ZERO_MIB, s.DATA_MIB = f"{d}/disk", f"{d}/shm", "true", 2, 1
        self.addCleanup(lambda: setattr(s, "DIR", saved[0]) or setattr(s, "SHM", saved[1]) or
                        setattr(s, "DROP", saved[2]) or setattr(s, "ZERO_MIB", saved[3]) or
                        setattr(s, "DATA_MIB", saved[4]))

    def run_check(self, ctx):
        with patch.object(s.g, "stop", lambda c, sid: None), patch.object(s.g, "start", lambda c, sid: ctx.restart()):
            REGISTRY["storage.zero_punch"].fn(ctx)

    def test_a_disk_that_keeps_every_write_passes(self):
        ctx = Local()
        self.run_check(ctx)
        self.assertTrue(ctx.restarted)
        self.assertEqual(ctx.deleted, ["sbx_1"])
        self.assertEqual(ctx.shape, (1, 512, 4))
        self.assertGreater(ctx.metrics["zero_write_sync_MBps"], 0)
        self.assertGreater(ctx.metrics["data_write_sync_MBps"], 0)

    def test_a_zero_overwrite_that_did_not_land_fails(self):
        # The second write into DIR/m (the zeroes over its flushed random middle) is lost: the old bytes stay.
        ctx = Local(mangle=lambda cmd: cmd.replace(f"dd if=/dev/zero of={s.DIR}/m", "true dd"))
        with self.assertRaisesRegex(Fail, "zeroed middle MiB read back"):
            self.run_check(ctx)
        self.assertEqual(ctx.deleted, ["sbx_1"])

    def test_a_zero_file_that_reads_back_as_data_fails(self):
        ctx = Local(mangle=lambda cmd: cmd.replace(f"/dev/zero > {s.DIR}/z", f"/dev/urandom > {s.DIR}/z"))
        with self.assertRaisesRegex(Fail, "the zero file read back"):
            self.run_check(ctx)

    def test_a_file_lost_across_the_stop_and_start_fails(self):
        with self.assertRaisesRegex(Fail, "after a stop and start: the random file read back"):
            self.run_check(Local(lose_on_restart="d"))


class Verdict(unittest.TestCase):
    W = {"want_z": "a" * 64, "want_d": "b" * 64, "want_m": "c" * 64}

    def test_parse(self):
        d = s.parse("want_z=" + "a" * 64 + "\nzero_us=1200\ndata_us=x\ndropped=1\ngot_m=\nnoise=1\n")
        self.assertEqual((d["want_z"], d["zero_us"], d["data_us"], d["dropped"], d["got_m"]), ("a" * 64, 1200, "x", 1, ""))
        self.assertNotIn("noise", d)

    def test_verdicts(self):
        got = {"dropped": 1, "got_z": "a" * 64, "got_d": "b" * 64, "got_m": "c" * 64}
        self.assertIsNone(s.verdict(self.W, got, "now"))
        self.assertIn("page cache", s.verdict(self.W, dict(got, dropped=0), "now"))
        self.assertIn("zeroed middle", s.verdict(self.W, dict(got, got_m=""), "now"))
        self.assertIn("no digest", s.verdict(dict(self.W, want_d=""), got, "now"))


if __name__ == "__main__":
    unittest.main()
