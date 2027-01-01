"""limits.org_net_cap (checks_net_limits.py): it reads the host's NIC flags and the VM's CH NIC limiter right,
fails when the org's cap is missing (on a host with or without its own flag), yields to fair sharing, and
always puts the org's stored value back: after a failed first PATCH too, without masking the check's own
failure, and never when it could not."""
import json
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_net_limits as nl
from core import Fail, Skip

INFO = lambda size: json.dumps({"config": {"net": [
    {"tap": "pt-tap-1", "rate_limiter_config": ({"bandwidth": {"size": size, "refill_time": 1000}, "ops": None} if size else None)},
]}})
ORG = 3000 * 1_000_000 // 8
HOST = 850 * 1_000_000 // 8
VIEW = lambda env, size: "pt-net-view\n" + env + INFO(size)


class ParseHostView(unittest.TestCase):
    def test_flags_and_nic_bucket(self):
        self.assertEqual(nl.parse_host_view(VIEW("PT_VM_NET_MBPS=850\n", ORG)), (True, 850, False, ORG))

    def test_fair_sharing_is_the_installed_root_not_the_flag(self):
        self.assertEqual(nl.parse_host_view(VIEW("PT_VM_NET_MBPS=500\npt-fair-active\n", 892 * 125000))[2], True)
        # The flag set but sharing failed closed (no HTB root): the org's cap applies, so it is judged.
        self.assertEqual(nl.parse_host_view(VIEW("PT_NET_FAIR_LINK_MBPS=1050\n", ORG))[2], False)

    def test_no_marker_is_no_view(self):
        self.assertEqual(nl.parse_host_view(""), (False, None, False, None))

    def test_garbage(self):
        self.assertEqual(nl.parse_host_view("pt-net-view\ncurl: (7) no socket\n{not json"), (True, None, False, None))

    def test_restorable(self):
        for v in (None, 100, 2000, 10000):
            self.assertTrue(nl.restorable(v), v)
        for v in (0, 99, 10001, 2.5, "2000", True):
            self.assertFalse(nl.restorable(v), v)


class FakeCtx:
    def __init__(self, hosts=True):
        self.metrics, self.notes, self.created = {}, [], 0
        self.t = SimpleNamespace(meta={"admin_key_file": __file__,
                                       **({"hosts_ssh": [{"host": "u@h1", "key": "/k"}]} if hosts else {})})

    def req(self, method, path, body=None, **kw):
        return 200, {"orgId": "org_g"}, 1.0

    def create(self):
        self.created += 1
        return f"sbx_g{self.created}", 1.0

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert "--max-time 10" in cmd and not check_rc
        return ("200000000 2.0" if sid == "sbx_g2" else "100000000 2.0"), 0, 1.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def run(ctx, host_out=VIEW("PT_VM_NET_MBPS=850\n", ORG), stored=None, fail_patch=(), ssh_skips=False):
    """Run the check; returns the PATCH bodies sent and the error. fail_patch: the 0-based PATCH calls that raise."""
    patches = []

    def fake_patch(c, admin, org, body):
        patches.append(body)
        if len(patches) - 1 in fail_patch:
            raise Fail(f"PATCH {body} -> 500")
        return {"old": {}}

    def fake_ssh(*a, **k):
        if ssh_skips:
            raise Skip("no host access on this target")
        return host_out

    with mock.patch.object(nl, "_patch", fake_patch), mock.patch.object(nl, "request_pause", lambda *a, **k: None), \
            mock.patch.object(nl, "_stored_mbps", lambda *a: stored), mock.patch.object(nl.g, "host_ssh", fake_ssh):
        try:
            nl.org_net_cap(ctx)
        except (Fail, Skip) as e:
            return patches, e
    return patches, None


class OrgNetCap(unittest.TestCase):
    def test_org_bucket_passes_and_restores(self):
        ctx = FakeCtx()
        patches, err = run(ctx)
        self.assertIsNone(err)
        self.assertEqual(patches, [{"set": {"vmNetMbps": 3000}}, {"unset": ["vmNetMbps"]}])
        self.assertEqual(ctx.metrics, {"download_mbps_host_cap": 400.0, "download_mbps_org_cap": 800.0,
                                       "host_net_mbps_flag": 850, "nic_bucket_mbps": 3000.0})
        self.assertEqual(ctx.created, 2)

    def test_a_download_that_fails_is_not_a_failure(self):
        ctx = FakeCtx()
        ctx.exec = lambda *a, **k: ("NOTOOL\n", 0, 1.0)
        _, err = run(ctx)
        self.assertIsNone(err)
        self.assertNotIn("download_mbps_org_cap", ctx.metrics)

    def test_the_hosts_bucket_fails(self):
        # A host agent without the change keeps PT_VM_NET_MBPS: the org's cap never reached CH.
        patches, err = run(FakeCtx(), host_out=VIEW("PT_VM_NET_MBPS=850\n", HOST))
        self.assertIsInstance(err, Fail)
        self.assertEqual(len(patches), 2)

    def test_an_unlimited_host_still_needs_the_orgs_limiter(self):
        _, err = run(FakeCtx(), host_out=VIEW("", None))
        self.assertIsInstance(err, Fail)
        _, err = run(FakeCtx(), host_out=VIEW("", ORG))
        self.assertIsNone(err)

    def test_fair_sharing_owns_the_rate(self):
        ctx = FakeCtx()
        _, err = run(ctx, host_out=VIEW("PT_VM_NET_MBPS=500\npt-fair-active\n", 892 * 125000))
        self.assertIsNone(err)
        self.assertTrue(any("fair sharing active" in n for n in ctx.notes))
        _, err = run(FakeCtx(), host_out=VIEW("PT_VM_NET_MBPS=500\npt-fair-active\n", ORG))
        self.assertIsInstance(err, Fail)

    def test_runs_alone(self):
        # It changes the org's cap for a minute: network.fair_share_concurrent_downloads would see mixed caps.
        from core import REGISTRY
        self.assertTrue(REGISTRY["limits.org_net_cap"].serial)

    def test_no_host_access_records_and_passes(self):
        ctx = FakeCtx(hosts=False)
        patches, err = run(ctx, ssh_skips=True)
        self.assertIsNone(err)
        self.assertEqual(len(patches), 2)
        self.assertTrue(ctx.notes and "no host access" in ctx.notes[0])

    def test_named_hosts_that_cannot_be_read_fail(self):
        # The lane names its hosts: an ssh that answers nothing must not pass as "no host access".
        patches, err = run(FakeCtx(), host_out="")
        self.assertIsInstance(err, Fail)
        self.assertIn("unproven", str(err))
        self.assertEqual(len(patches), 2)

    def test_the_host_flags_are_read_as_root(self):
        seen = []
        with mock.patch.object(nl.g, "host_ssh", lambda cmd, **k: seen.append(cmd) or VIEW("", ORG)):
            nl._host_view(FakeCtx(), "sbx_x")
        self.assertIn("sudo -n cat /proc/$P/environ", seen[0])
        self.assertIn("/var/platinum/data/vms/sbx_x/api.sock", seen[0])

    def test_stored_value_is_put_back(self):
        patches, err = run(FakeCtx(), stored=1000)
        self.assertIsNone(err)
        self.assertEqual(patches[-1], {"set": {"vmNetMbps": 1000}})

    def test_a_failed_first_patch_still_restores(self):
        patches, err = run(FakeCtx(), stored=1000, fail_patch=(0,))
        self.assertIsInstance(err, Fail)
        self.assertEqual(patches, [{"set": {"vmNetMbps": 3000}}, {"set": {"vmNetMbps": 1000}}])

    def test_a_failed_restore_does_not_mask_the_checks_failure(self):
        ctx = FakeCtx()
        _, err = run(ctx, host_out=VIEW("PT_VM_NET_MBPS=850\n", HOST), fail_patch=(1,))
        self.assertIsInstance(err, Fail)
        self.assertIn("NIC limiter", str(err))
        self.assertTrue(any("could not put" in n for n in ctx.notes))

    def test_a_failed_restore_after_a_pass_fails(self):
        _, err = run(FakeCtx(), fail_patch=(1,))
        self.assertIsInstance(err, Fail)
        self.assertIn("could not put", str(err))

    def test_a_stored_value_out_of_range_is_left_alone(self):
        patches, err = run(FakeCtx(), stored=20000)
        self.assertIsInstance(err, Skip)
        self.assertEqual(patches, [])


if __name__ == "__main__":
    unittest.main()
