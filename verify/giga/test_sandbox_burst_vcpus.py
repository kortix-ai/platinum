"""Local tests for checks_sandbox_burst_vcpus; they do not replace the live check."""
import os
import re
import tempfile
import unittest

import checks_sandbox_burst_vcpus as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
BURST_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "cpu_burst.go")


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane whose creates restore with the vCPUs `nproc`
    returns for the n-th create."""

    def __init__(self, admin_file, nproc):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "budget_sandboxes": 40})()
        self.run_id = "RUN1"
        self.created, self.sandboxes, self.patches, self.metrics, self.deleted = 0, [], [], {}, []
        self.nproc, self.n, self.cpu, self.burst_v = nproc, 0, 1, 1

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            return 200, {"ok": True, "old": {}}, 5
        if method == "POST" and path == "/v1/templates/from-spec":
            return 202, {"id": "tpl_T"}, 5
        if method == "GET" and path == "/v1/templates/tpl_T":
            return 200, {"state": "ready"}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.n += 1
            return 201, {"id": f"sbx_T{self.n}", "via": "restore"}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            return 200, {"cpu": self.cpu}, 5
        if method == "GET" and path == "/v1/admin/hosts":
            return 200, {"data": [{"id": "h1", "metadata": {"cpuBurstV": self.burst_v}}] if self.burst_v is not None else [{"id": "h1", "metadata": {}}]}, 5
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 5
        return 404, {}, 5

    def delete(self, sid):
        self.deleted.append(sid)
        return 200

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        if cmd == "nproc":
            return f"{self.nproc(int(sid[5:]))}\n", "", 0
        return "100\n", "", 0

    def metric(self, name, v):
        self.metrics[name] = v

    def cleanup_phase(self, timeout=None):
        import contextlib
        return contextlib.nullcontext()


class BurstVcpusCheck(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (c.SETTLE_S, c._sleep, c.BAKE_WAIT_S)
        c.SETTLE_S, c._sleep = 0, lambda s: None

    def tearDown(self):
        c.SETTLE_S, c._sleep, c.BAKE_WAIT_S = self.saved

    def run_with(self, nproc, cpu=1):
        ctx = FakeCtx(self.admin, nproc)
        ctx.cpu = cpu
        try:
            return ctx, REGISTRY["sandbox.burst_vcpus"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return ctx, None, e

    def test_registered_and_wired_to_the_apis(self):
        self.assertIn("sandbox.burst_vcpus", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.burst_vcpus"].serial)
        with open(CONFIG_TS) as f:
            src = f.read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)
        lo = int(re.search(r"export const SANDBOX_BURST_VCPUS_MIN = (\d+);", src).group(1))
        hi = int(re.search(r"export const SANDBOX_BURST_VCPUS_MAX = (\d+);", src).group(1))
        self.assertTrue(lo <= c.BURST <= hi)
        with open(BURST_GO) as f:
            self.assertEqual(int(re.search(r"const burstMaxVcpus = (\d+)", f.read()).group(1)), hi)

    def test_burst_then_plain_passes_and_puts_the_grant_back(self):
        # 1st create: the plain capture (before the grant); 2nd: the burst one; 3rd: plain again after.
        ctx, _, err = self.run_with(lambda n: {1: 1, 2: 2, 3: 1}[n])
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstVcpus": 2}}, {"unset": ["sandboxBurstVcpus"]}])
        self.assertEqual(ctx.metrics["burst_vcpus_creates_before_burst"], 0)
        self.assertEqual(ctx.metrics["burst_vcpus_parallel_ratio"], 1.0)

    def test_no_burst_fails_and_puts_the_grant_back(self):
        c.BAKE_WAIT_S = 0
        ctx, _, err = self.run_with(lambda n: 1)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("nproc=2", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstVcpus"]})

    def test_a_burst_charged_above_its_ask_fails(self):
        ctx, _, err = self.run_with(lambda n: {1: 1, 2: 2, 3: 1}[n], cpu=2)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("want 1", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstVcpus"]})

    def test_a_grant_whose_answer_is_lost_is_still_put_back(self):
        ctx = FakeCtx(self.admin, lambda n: 1)
        real = ctx.req

        for lost in ("raise", 0, 502):
            ctx = FakeCtx(self.admin, lambda n: 1)
            real = ctx.req

            def lossy(method, path, body=None, lost=lost, ctx=ctx, real=real, **kw):
                if method == "PATCH" and body == {"set": {"sandboxBurstVcpus": 2}}:
                    ctx.patches.append(body)
                    if lost == "raise":
                        raise TimeoutError("the answer was lost")
                    return lost, {}, 5  # core._req's code 0 on a timeout, or a gateway error
                return real(method, path, body, **kw)
            ctx.req = lossy
            with self.assertRaises((TimeoutError, c.Fail)):
                REGISTRY["sandbox.burst_vcpus"].fn(ctx)
            self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstVcpus"]}, lost)

    def test_hosts_without_cpu_burst_v_skip(self):
        ctx = FakeCtx(self.admin, lambda n: 1)
        ctx.burst_v = None
        with self.assertRaises(c.Skip):
            REGISTRY["sandbox.burst_vcpus"].fn(ctx)
        self.assertEqual(ctx.patches, [])

    def test_a_refused_grant_keeps_what_the_org_had(self):
        ctx = FakeCtx(self.admin, lambda n: 1)
        real = ctx.req

        def refuse(method, path, body=None, **kw):
            if method == "PATCH":
                ctx.patches.append(body)
                return 400, {"error": "no"}, 5
            return real(method, path, body, **kw)
        ctx.req = refuse
        with self.assertRaises(c.Fail):
            REGISTRY["sandbox.burst_vcpus"].fn(ctx)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstVcpus": 2}}])

    def test_no_operator_key_skips(self):
        ctx = FakeCtx(None, lambda n: 1)
        with self.assertRaises(c.Skip):
            REGISTRY["sandbox.burst_vcpus"].fn(ctx)


if __name__ == "__main__":
    unittest.main()
