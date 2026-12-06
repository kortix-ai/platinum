"""limits.org_disk_allowance (checks_disk_limits.py): it reads the host's disk flag and the root disk's CH
limiter right, asserts only where the host limits disk, and always puts the org's stored value back: after
a failed first PATCH too, without masking the check's own failure, and never when it could not."""
import json
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_disk_limits as dl
from core import Fail, Skip

INFO = lambda size: json.dumps({"config": {"disks": [
    {"path": "/x/rootfs.ext4", "rate_limiter_config": ({"bandwidth": {"size": size, "refill_time": 1000}, "ops": None} if size else None)},
    {"path": "/x/kmod.sqfs", "serial": "pt-kmod", "rate_limiter_config": None},
]}})
LIMITED = "PT_VM_DISK_MBPS=200\n" + INFO(2_000_000_000)
GIB = 1024 * 1048576
NS = lambda mbps: int(GIB / 1e6 / mbps * 1e9)


class ParseHostView(unittest.TestCase):
    def test_flag_and_root_bucket(self):
        self.assertEqual(dl.parse_host_view(LIMITED), (200, 2_000_000_000))

    def test_no_flag_no_limiter(self):
        self.assertEqual(dl.parse_host_view(INFO(None)), (None, None))

    def test_garbage(self):
        self.assertEqual(dl.parse_host_view("curl: (7) no socket\n{not json"), (None, None))

    def test_restorable(self):
        for v in (None, 1, 2000, 5000):
            self.assertTrue(dl.restorable(v), v)
        for v in (0, 5001, 9000, 2.5, "2000", True):
            self.assertFalse(dl.restorable(v), v)


class FakeCtx:
    def __init__(self, exec_ns):
        self.exec_ns, self.metrics, self.notes, self.created = exec_ns, {}, [], 0
        self.t = SimpleNamespace(meta={"admin_key_file": __file__})

    def req(self, method, path, body=None, **kw):
        return 200, {"orgId": "org_g"}, 1.0

    def create(self):
        self.created += 1
        return "sbx_g", 1.0

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert "oflag=direct" in cmd and "count=1024" in cmd
        return f"{self.exec_ns}\n", 0, 1.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def run(ctx, host_out=LIMITED, stored=None, fail_patch=()):
    """Run the check; returns the PATCH bodies sent. fail_patch: the 0-based PATCH calls that raise."""
    patches = []

    def fake_patch(c, admin, org, body):
        patches.append(body)
        if len(patches) - 1 in fail_patch:
            raise Fail(f"PATCH {body} -> 500")
        return {"old": {}}

    with mock.patch.object(dl, "_patch", fake_patch), mock.patch.object(dl, "request_pause", lambda *a, **k: None), \
            mock.patch.object(dl, "_stored_mbps", lambda *a: stored), mock.patch.object(dl.g, "host_ssh", lambda *a, **k: host_out):
        try:
            dl.org_disk_allowance(ctx)
        except (Fail, Skip) as e:
            return patches, e
    return patches, None


class OrgDiskAllowance(unittest.TestCase):
    def test_limited_host_fast_write_passes_and_restores(self):
        ctx = FakeCtx(NS(900))
        patches, err = run(ctx)
        self.assertIsNone(err)
        self.assertEqual(patches, [{"set": {"vmDiskMBps": 2000}}, {"unset": ["vmDiskMBps"]}])
        self.assertAlmostEqual(ctx.metrics["disk_seq_write_mbps"], 900, delta=1)

    def test_limited_host_slow_write_fails(self):
        patches, err = run(FakeCtx(NS(250)))
        self.assertIsInstance(err, Fail)
        self.assertEqual(len(patches), 2)

    def test_override_missing_from_ch_fails(self):
        _, err = run(FakeCtx(NS(900)), host_out="PT_VM_DISK_MBPS=200\n" + INFO(200_000_000))
        self.assertIsInstance(err, Fail)

    def test_unlimited_host_records_and_passes(self):
        ctx = FakeCtx(NS(150))
        patches, err = run(ctx, host_out=INFO(2_000_000_000))
        self.assertIsNone(err)
        self.assertEqual(len(patches), 2)
        self.assertTrue(ctx.notes and "does not limit disk" in ctx.notes[0])

    def test_unlimited_host_still_judges_the_limiter(self):
        # A host without PT_VM_DISK_MBPS must still carry the org's 2000 MB/s limiter: before, the check
        # returned a pass on such a host without ever looking at it.
        _, err = run(FakeCtx(NS(900)), host_out=INFO(200_000_000))
        self.assertIsInstance(err, Fail)

    def test_the_host_flag_is_read_as_root(self):
        # `sudo -n tr ... < /proc/$P/environ` opens the file as the login user, which cannot read the agent's
        # environ, so the flag was never seen. The read itself must run under sudo.
        seen = []
        with mock.patch.object(dl.g, "host_ssh", lambda cmd, **k: seen.append(cmd) or LIMITED):
            dl._host_view(FakeCtx(NS(900)), "sbx_x")
        self.assertIn("sudo -n cat /proc/$P/environ", seen[0])
        self.assertNotIn("< /proc/$P/environ", seen[0])

    def test_stored_value_is_put_back(self):
        patches, err = run(FakeCtx(NS(900)), stored=800)
        self.assertIsNone(err)
        self.assertEqual(patches[-1], {"set": {"vmDiskMBps": 800}})

    def test_a_failed_first_patch_still_restores(self):
        # The grant's answer is lost (500) but the org may have changed: the stored value goes back.
        patches, err = run(FakeCtx(NS(900)), stored=800, fail_patch=(0,))
        self.assertIsInstance(err, Fail)
        self.assertEqual(patches, [{"set": {"vmDiskMBps": 2000}}, {"set": {"vmDiskMBps": 800}}])

    def test_a_failed_restore_does_not_mask_the_checks_failure(self):
        ctx = FakeCtx(NS(250))
        _, err = run(ctx, fail_patch=(1,))
        self.assertIsInstance(err, Fail)
        self.assertIn("MB/s with vmDiskMBps", str(err))
        self.assertTrue(any("could not put" in n for n in ctx.notes))

    def test_a_failed_restore_after_a_pass_fails(self):
        _, err = run(FakeCtx(NS(900)), fail_patch=(1,))
        self.assertIsInstance(err, Fail)
        self.assertIn("could not put", str(err))

    def test_a_stored_value_past_the_clamp_is_left_alone(self):
        patches, err = run(FakeCtx(NS(900)), stored=9000)
        self.assertIsInstance(err, Skip)
        self.assertEqual(patches, [])


if __name__ == "__main__":
    unittest.main()
