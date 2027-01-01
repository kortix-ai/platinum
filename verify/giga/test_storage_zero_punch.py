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
from core import REGISTRY, Fail, Skip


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

    def run_check(self, ctx, host=None):
        """host: what the host probe prints (None: no host access, as gutil raises without hosts_ssh)."""
        def host_ssh(cmd, ctx=None, sid=None, **kw):
            if host is None:
                raise Skip("no host access")
            return host
        # The guest is this machine: filefrag sees the temp file's extents on this file system.
        exts = "ext 100 512\n" if shutil.which("filefrag") is None else None
        mangle = ctx.mangle
        if exts is not None:
            ctx.mangle = lambda cmd: f"printf '{exts}'" if cmd.startswith("filefrag") else mangle(cmd)
        with patch.object(s.g, "stop", lambda c, sid: None), patch.object(s.g, "start", lambda c, sid: ctx.restart()), \
                patch.object(s.g, "host_ssh", host_ssh):
            REGISTRY["storage.zero_punch"].fn(ctx)

    def test_a_disk_that_keeps_every_write_passes(self):
        ctx = Local()
        self.run_check(ctx)
        self.assertEqual(ctx.metrics["host_view"], "none", "no host access: data judged, never a skip")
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


    def test_with_host_access_a_punched_zero_file_passes_when_on_and_fails_when_off(self):
        big = 64 << 20
        ctx = Local()
        self.run_check(ctx, host="patched=1\nenv=1\ndata_bytes=0\n")
        self.assertEqual(ctx.metrics["zero_punch_mode"], "on")
        with self.assertRaisesRegex(Fail, "zero punching is off, but only 0"):
            self.run_check(Local(), host="patched=1\nenv=0\ndata_bytes=0\n")
        ctx = Local()
        self.run_check(ctx, host=f"patched=0\nenv=0\ndata_bytes={big}\n")
        self.assertEqual(ctx.metrics["zero_punch_mode"], "off")
        with self.assertRaisesRegex(Fail, "zero punching is on, but"):
            self.run_check(Local(), host=f"patched=1\nenv=1\ndata_bytes={big}\n")


class HostProbe(unittest.TestCase):
    def test_parse_extents(self):
        out = "ext 867261 495\next 864044 471\nnoise\next 5 0\n"
        self.assertEqual(s.parse_extents(out), [(867261, 495), (864044, 471)])

    def test_verdicts(self):
        on = {"patched": 1, "env": 1}
        self.assertEqual(s.host_verdict(dict(on, data_bytes=4096), 1 << 25), ("on", None))
        self.assertIn("is on, but", s.host_verdict(dict(on, data_bytes=2 << 20), 1 << 25)[1])
        self.assertEqual(s.host_verdict({"patched": 0, "env": 1, "data_bytes": 1 << 25}, 1 << 25), ("off", None))
        self.assertIn("is off, but", s.host_verdict({"patched": 1, "env": 0, "data_bytes": 0}, 1 << 25)[1])
        self.assertIn("did not say", s.host_verdict(on, 1 << 25)[1])

    @unittest.skipUnless(sys.platform.startswith("linux") and shutil.which("python3"), "SEEK_DATA")
    def test_the_host_probe_counts_data_bytes_in_a_sparse_image(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d, True)
        os.makedirs(f"{d}/sbx_T")
        with open(f"{d}/sbx_T/rootfs.ext4", "wb") as f:
            f.truncate(16 << 20)
            f.seek(4 << 20)
            f.write(b"x" * (1 << 20))  # data at blocks 1024..1279, holes elsewhere
        with patch.object(s, "VM_DIR", d), patch.object(s, "SUDO", ""):
            out = subprocess.run(["sh", "-c", s.host_probe("sbx_T", [(1024, 256), (2048, 256)])],
                                 capture_output=True, text=True).stdout
        got = s.parse_host(out)
        self.assertEqual((got["patched"], got["env"]), (0, 0), "no CH process for the sandbox")
        self.assertEqual(got["data_bytes"], 1 << 20, out)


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
