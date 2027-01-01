"""guest.tmp_no_flush's parser and verdict on what real guests print (a Dev node:22 guest 2026-12-15, before and
after the remount, and a guest whose /tmp fell back to a tmpfs on a 2 GB disk)."""
import os
import subprocess
import sys
import unittest

import checks_guest_tmp_flush as s
from core import REGISTRY

BARRIER = ("mount=/dev/loop0 ext4 rw,nosuid,nodev,relatime\nbacking=/var/lib/pt-tmp.ext4\n"
           "us_tmp=13960\nus_var/tmp=9120\n")
NOBARRIER = ("mount=/dev/loop0 ext4 rw,nosuid,nodev,relatime,nobarrier\nbacking=/var/lib/pt-tmp.ext4\n"
             "us_tmp=180\nus_var/tmp=9310\n")
TMPFS = "mount=tmpfs tmpfs rw,nosuid,nodev,relatime,size=492756k,inode64\nbacking=\nus_tmp=4\nus_var/tmp=8800\n"


class TmpNoFlush(unittest.TestCase):
    def test_parse(self):
        d = s.parse(NOBARRIER)
        self.assertEqual((d["dev"], d["type"], d["backing"], d["us_tmp"], d["us_var/tmp"]),
                         ("/dev/loop0", "ext4", "/var/lib/pt-tmp.ext4", 180, 9310))
        self.assertIn("nobarrier", d["opts"])
        self.assertIsNone(s.parse("mount=/dev/loop0 ext4 rw\nus_tmp=\n")["us_tmp"])

    def test_only_the_disk_backed_image_counts(self):
        self.assertTrue(s.is_pt_tmp(s.parse(BARRIER)))
        self.assertFalse(s.is_pt_tmp(s.parse(TMPFS)))
        self.assertFalse(s.is_pt_tmp(s.parse(BARRIER.replace("/var/lib/pt-tmp.ext4", "/home/u/scratch.ext4"))))
        self.assertFalse(s.is_pt_tmp(s.parse(BARRIER.replace("/dev/loop0", "/dev/vdc"))))

    def test_flag_on(self):
        self.assertIsNone(s.verdict(s.parse(NOBARRIER), True))
        self.assertIn("flag is on", s.verdict(s.parse(BARRIER), True))
        slow = NOBARRIER.replace("us_tmp=180", f"us_tmp={s.TMP_MAX_US + 1}")
        self.assertIn("synchronous 4 KiB write", s.verdict(s.parse(slow), True))

    def test_flag_off(self):
        self.assertIsNone(s.verdict(s.parse(BARRIER), False))
        self.assertIn("still mounted nobarrier", s.verdict(s.parse(NOBARRIER), False))

    def test_a_tmpfs_tmp_is_never_judged(self):
        self.assertIsNone(s.verdict(s.parse(TMPFS), True))
        self.assertIsNone(s.verdict(s.parse(TMPFS), False))

    @unittest.skipUnless(sys.platform.startswith("linux"), "GNU date %N and dd oflag=dsync")
    def test_the_guest_probe_prints_what_the_parser_reads(self):
        # This machine's own /tmp and /var/tmp: every line parses, both writes are timed.
        out = subprocess.run(["sh", "-c", s.PROBE.replace(f"count={s.WRITES}", "count=2")],
                             capture_output=True, text=True, check=True).stdout
        d = s.parse(out)
        self.assertTrue(d["type"] or d["dev"] == "")
        self.assertIsInstance(d["us_tmp"], int)
        self.assertIsInstance(d["us_var/tmp"], int)


ROOT = os.path.join(os.path.dirname(__file__), "..", "..")


class TmpNoFlushSources(unittest.TestCase):
    def test_registered_serial(self):
        self.assertIn("guest.tmp_no_flush", REGISTRY)
        self.assertTrue(REGISTRY["guest.tmp_no_flush"].serial)

    def test_flag_and_image_are_the_platforms(self):
        with open(os.path.join(ROOT, "apps", "api", "src", "config.ts")) as f:
            self.assertIn(f"'{s.FLAG}': {{ type: 'boolean', default: false", f.read())
        with open(os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "guest_tmp_flush.go")) as f:
            self.assertIn(f'const ptTmpImage = "{s.IMAGE}"', f.read())


class FakeGuest:
    """A guest whose /tmp barrier mode is set by the host agent's baseline at each boot and resume: `agent` is
    "follows" (this change), "ignores" (an agent without it) or "tmpfs" (an image with no disk-backed /tmp)."""

    def __init__(self, agent):
        self.agent, self.nobarrier, self.mark = agent, False, False

    def baseline(self, flag):
        if self.agent == "follows":
            self.nobarrier = flag

    def probe(self):
        if self.agent == "tmpfs":
            return TMPFS
        return NOBARRIER if self.nobarrier else BARRIER


class FakeCtx:
    """The parts of core.Ctx the check uses: a control plane holding the flag and one guest per create."""

    def __init__(self, admin_file, agent, old=None):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}})()
        self.agent, self.flag, self.old = agent, bool(old), old
        self.puts, self.metrics, self.notes, self.guests, self.sandboxes, self.deleted = [], {}, [], {}, [], []
        self.reverted = 0

    def req(self, method, path, body=None, **kw):
        if method == "PUT" and path == f"/internal/admin/config/{s.FLAG}":
            self.puts.append(body["value"])
            prev, self.flag = self.flag, body["value"]
            return 200, {"ok": True, "old": self.old if len(self.puts) == 1 else prev}, 5
        if method == "DELETE" and path == f"/internal/admin/config/{s.FLAG}":
            self.reverted += 1
            self.flag = False
            return 200, {"ok": True, "reverted_to_default": True}, 5
        return 404, {}, 5

    def create(self, shape=None, **kw):
        sid = f"sbx_T{len(self.guests) + 1}"
        self.guests[sid] = FakeGuest(self.agent)
        self.guests[sid].baseline(self.flag)
        self.sandboxes.append(sid)
        return sid, 900

    def exec(self, sid, cmd, timeout_ms=60000):
        guest = self.guests[sid]
        if cmd == s.MARK:
            guest.mark = True
            return "marked\n", 0, 5.0
        if cmd == s.MARKED:
            return ("kept" if guest.mark else "gone") + "\n", 0, 5.0
        assert cmd == s.PROBE
        return guest.probe(), 0, 50.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)

    def delete(self, sid):
        self.deleted.append(sid)
        self.sandboxes.remove(sid)

    def cleanup_phase(self):
        import contextlib
        return contextlib.nullcontext()


class TmpNoFlushCheckRun(unittest.TestCase):
    """guest.tmp_no_flush run end to end against FakeCtx: with this agent it passes, with an agent that ignores the
    flag it fails, on a tmpfs /tmp it skips, and the flag is put back every time."""

    def setUp(self):
        import tempfile
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (s.SETTLE_S, s.BASELINE_WAIT_S, s.request_pause, s.g.stop, s.g.start)
        s.SETTLE_S, s.BASELINE_WAIT_S, s.request_pause = 0, 0, lambda ctx, sec: None

        def stop(ctx, sid):
            ctx.stopped = sid

        def start(ctx, sid):
            guest = ctx.guests[sid]
            if getattr(ctx, "fresh_boot", False):  # a disk-only stop: the boot recreates /tmp with its flushes
                guest.mark, guest.nobarrier = False, False
            guest.baseline(ctx.flag)  # a boot or resume runs the baseline
        s.g.stop, s.g.start = stop, start

    def tearDown(self):
        s.SETTLE_S, s.BASELINE_WAIT_S, s.request_pause, s.g.stop, s.g.start = self.saved

    def run_with(self, agent, old=None, fresh_boot=False):
        ctx = FakeCtx(self.admin, agent, old)
        ctx.fresh_boot = fresh_boot
        try:
            return ctx, REGISTRY["guest.tmp_no_flush"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_this_agent_passes_and_puts_the_flag_back(self):
        ctx, _, err = self.run_with("follows")
        self.assertIsNone(err)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, False], 1))
        self.assertEqual(ctx.metrics["on_tmp_sync_write_us"], 180)
        self.assertEqual(ctx.metrics["off_tmp_sync_write_us"], 13960)
        self.assertEqual(ctx.metrics["on_root_sync_write_us"], 9310)
        self.assertIs(ctx.metrics["off_resumed_from_memory"], True)
        self.assertEqual(ctx.sandboxes, [])

    def test_the_old_value_is_put_back(self):
        ctx, _, err = self.run_with("follows", old=True)
        self.assertIsNone(err)
        self.assertEqual((ctx.puts, ctx.reverted), ([True, False, True], 0))

    def test_an_agent_that_ignores_the_flag_fails(self):
        ctx, _, err = self.run_with("ignores")
        self.assertIsInstance(err, s.Fail)
        self.assertIn("flag is on but /tmp is mounted", str(err))
        self.assertEqual(ctx.reverted, 1)
        self.assertEqual(ctx.sandboxes, [])

    def test_an_agent_that_never_reverts_fails(self):
        ctx = FakeCtx(self.admin, "follows")
        sticky = FakeGuest("follows")
        sticky.baseline = lambda flag: setattr(sticky, "nobarrier", sticky.nobarrier or flag)
        ctx.create = lambda shape=None, **kw: (ctx.guests.setdefault("sbx_S", sticky).baseline(ctx.flag),
                                               ctx.sandboxes.append("sbx_S"), ("sbx_S", 900))[2]
        try:
            REGISTRY["guest.tmp_no_flush"].fn(ctx)
            err = None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            err = e
        self.assertIsInstance(err, s.Fail)
        self.assertIn("still mounted nobarrier", str(err))

    def test_a_fresh_boot_skips_and_puts_the_flag_back(self):
        ctx, _, err = self.run_with("follows", fresh_boot=True)
        self.assertIsInstance(err, s.Skip)
        self.assertIn("booted afresh", str(err))
        self.assertIs(ctx.metrics["off_resumed_from_memory"], False)
        self.assertEqual((ctx.reverted, ctx.sandboxes), (1, []))

    def test_a_tmpfs_tmp_skips(self):
        ctx, _, err = self.run_with("tmpfs")
        self.assertIsInstance(err, s.Skip)
        self.assertEqual(ctx.reverted, 1)


if __name__ == "__main__":
    unittest.main()
