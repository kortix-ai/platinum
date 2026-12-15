"""Local tests for checks_browser_burst_vcpus; they do not replace the live check."""
import contextlib
import os
import re
import tempfile
import unittest

import checks_browser_burst_vcpus as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane whose n-th browser restores with the vCPUs
    `nproc(n)` returns."""

    def __init__(self, admin_file, nproc):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "budget_sandboxes": 40})()
        self.run_id = "RUN1"
        self.created, self.patches, self.metrics, self.deleted, self.notes = 0, [], {}, [], []
        self.nproc, self.n, self.cpu, self.burst_v = nproc, 0, 2, 1

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            return 200, {"ok": True, "old": {}}, 5
        if method == "POST" and path == "/v1/browsers":
            self.n += 1
            return 201, {"id": f"brw_T{self.n}", "sandbox_id": f"sbx_T{self.n}", "status": "running", "cdp_url": ""}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            return 200, {"cpu": self.cpu}, 5
        if method == "GET" and path == "/v1/admin/hosts":
            return 200, {"data": [{"id": "h1", "metadata": {"cpuBurstV": self.burst_v}}] if self.burst_v is not None else [{"id": "h1", "metadata": {}}]}, 5
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 5
        return 404, {}, 5

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert cmd == "nproc", cmd
        return f"{self.nproc(int(sid[5:]))}\n", "", 0

    def metric(self, name, v):
        self.metrics[name] = v

    def time(self, name, ms):
        self.metrics[name] = ms

    def note(self, msg):
        self.notes.append(msg)


class BrowserBurstVcpusCheck(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (c.SETTLE_S, c._sleep, c.BAKE_WAIT_S, c.browsers_on)
        c.SETTLE_S, c._sleep = 0, lambda s: None
        c.browsers_on = lambda ctx: contextlib.nullcontext()  # browsers already on, a template ready

    def tearDown(self):
        c.SETTLE_S, c._sleep, c.BAKE_WAIT_S, c.browsers_on = self.saved

    def run_with(self, nproc, cpu=2):
        ctx = FakeCtx(self.admin, nproc)
        ctx.cpu = cpu
        try:
            return ctx, REGISTRY["browsers.burst_vcpus"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_registered_and_wired_to_the_api(self):
        self.assertIn("browsers.burst_vcpus", REGISTRY)
        self.assertTrue(REGISTRY["browsers.burst_vcpus"].serial)
        with open(CONFIG_TS) as f:
            src = f.read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)
        lo = int(re.search(r"export const BROWSER_BURST_VCPUS_MIN = (\d+);", src).group(1))
        hi = int(re.search(r"export const SANDBOX_BURST_VCPUS_MAX = (\d+);", src).group(1))
        self.assertTrue(lo <= c.BURST <= hi)
        self.assertGreater(c.BURST, c.BROWSER_VCPUS)

    def test_plain_burst_plain_passes_and_puts_the_grant_back(self):
        # 1st browser: before the grant; 2nd: a host without the capture yet; 3rd: burst; 4th: plain again after.
        ctx, _, err = self.run_with(lambda n: {1: 2, 2: 2, 3: 4, 4: 2}[n])
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"browserBurstVcpus": 4}}, {"unset": ["browserBurstVcpus"]}])
        self.assertEqual(ctx.metrics["browser_burst_vcpus_creates_before_burst"], 1)
        self.assertEqual(len(ctx.deleted), 4)  # every browser it made

    def test_no_burst_fails_and_puts_the_grant_back(self):
        c.BAKE_WAIT_S = 0
        ctx, _, err = self.run_with(lambda n: 2)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("nproc=4", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["browserBurstVcpus"]})

    def test_a_burst_browser_charged_above_its_size_fails(self):
        ctx, _, err = self.run_with(lambda n: {1: 2, 2: 4, 3: 2}[n], cpu=4)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("want 2", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["browserBurstVcpus"]})

    def test_an_org_with_another_browser_size_skips_before_any_grant(self):
        ctx = FakeCtx(self.admin, lambda n: 4)
        with self.assertRaises(c.Skip):
            REGISTRY["browsers.burst_vcpus"].fn(ctx)
        self.assertEqual(ctx.patches, [])
        self.assertEqual(len(ctx.deleted), 1)

    def test_a_grant_whose_answer_is_lost_is_still_put_back(self):
        for lost in ("raise", 0, 502):
            ctx = FakeCtx(self.admin, lambda n: 2)
            real = ctx.req

            def lossy(method, path, body=None, lost=lost, ctx=ctx, real=real, **kw):
                if method == "PATCH" and body == {"set": {"browserBurstVcpus": 4}}:
                    ctx.patches.append(body)
                    if lost == "raise":
                        raise TimeoutError("the answer was lost")
                    return lost, {}, 5
                return real(method, path, body, **kw)
            ctx.req = lossy
            with self.assertRaises((TimeoutError, c.Fail)):
                REGISTRY["browsers.burst_vcpus"].fn(ctx)
            self.assertEqual(ctx.patches[-1], {"unset": ["browserBurstVcpus"]}, lost)

    def test_a_failed_put_back_still_releases_every_browser(self):
        ctx = FakeCtx(self.admin, lambda n: {1: 2, 2: 4}.get(n, 2))
        ctx.cpu = 4  # the burst browser reads cpu 4: the check fails with it still held
        real = ctx.req

        def put_back_fails(method, path, body=None, **kw):
            if method == "PATCH" and body == {"unset": ["browserBurstVcpus"]}:
                ctx.patches.append(body)
                return 502, {}, 5
            return real(method, path, body, **kw)
        ctx.req = put_back_fails
        with self.assertRaises(c.Fail):
            REGISTRY["browsers.burst_vcpus"].fn(ctx)
        self.assertEqual(ctx.patches[-1], {"unset": ["browserBurstVcpus"]})
        self.assertIn("/v1/browsers/brw_T2", ctx.deleted)

    def test_hosts_without_cpu_burst_v_skip(self):
        ctx = FakeCtx(self.admin, lambda n: 2)
        ctx.burst_v = None
        with self.assertRaises(c.Skip):
            REGISTRY["browsers.burst_vcpus"].fn(ctx)
        self.assertEqual(ctx.patches, [])

    def test_no_operator_key_skips(self):
        ctx = FakeCtx(None, lambda n: 2)
        with self.assertRaises(c.Skip):
            REGISTRY["browsers.burst_vcpus"].fn(ctx)


if __name__ == "__main__":
    unittest.main()
