"""Local tests for checks_sandbox_burst_ram; they do not replace the live check."""
import os
import re
import tempfile
import unittest

import checks_sandbox_burst_ram as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane whose n-th create answers ram_mb `asked` and
    a guest of mem(n) MiB, and whose org has the grant `old` stored."""

    def __init__(self, admin_file, mem, asked=1024, old=None, name="dev", api="https://api-dev.platinum.dev"):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "budget_sandboxes": 40, "name": name, "api": api})()
        self.run_id = "RUN1"
        self.created, self.reserved, self.sandboxes, self.patches, self.metrics, self.deleted, self.notes = 0, 0, [], [], {}, [], []
        self.mem, self.asked, self.old, self.n, self.granted = mem, asked, old, 0, old

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "GET" and path == "/internal/admin/config.json":
            entry = {c.FIELD: self.old} if self.old is not None else {}
            return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_test": entry}}]}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            self.granted = (body.get("set") or {}).get(c.FIELD)
            return 200, {"ok": True}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.n += 1
            return 201, {"id": f"sbx_T{self.n}", "state": "running"}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            burst = self.granted if self.granted and self.granted > self.asked else None
            return 200, {"id": path.rsplit("/", 1)[-1], "ramMb": self.asked, "burstRamMb": burst}, 5
        return 404, {}, 5

    def reserve(self, n=1):
        self.reserved += n

    def adopt(self, sid):
        self.created += 1
        self.sandboxes.append(sid)

    def wait_state(self, sid, states, timeout=180):
        return "running"

    def delete(self, sid):
        self.deleted.append(sid)
        return 200

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert cmd == c.MEMINFO
        return f"{self.mem(int(sid[5:])) * 1024}\n", "", 0

    def metric(self, name, v):
        self.metrics[name] = v

    def note(self, s):
        self.notes.append(s)


class BurstRamCheck(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (c.SETTLE_S, c._sleep, c.request_pause)
        c.SETTLE_S, c._sleep, c.request_pause = 0, (lambda s: None), (lambda ctx, s, **kw: None)

    def tearDown(self):
        c.SETTLE_S, c._sleep, c.request_pause = self.saved

    def run_with(self, ctx):
        try:
            return REGISTRY["sandbox.burst_ram"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return None, e

    def test_registered_heavy_serial_and_in_range(self):
        chk = REGISTRY["sandbox.burst_ram"]
        self.assertEqual((chk.cost, chk.serial), ("heavy", True))
        with open(CONFIG_TS) as f:
            src = f.read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.FIELD}'", patch)
        lo = int(re.search(r"export const SANDBOX_BURST_RAM_MB_MIN = (\d+);", src).group(1))
        hi = int(re.search(r"export const SANDBOX_BURST_RAM_MB_MAX = (\d+);", src).group(1))
        self.assertTrue(lo <= c.BURST_MB <= hi)

    def test_burst_then_own_ram_passes_and_puts_the_grant_back(self):
        ctx = FakeCtx(self.admin, lambda n: {1: 3990, 2: 990}[n])
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstRamMb": c.BURST_MB}}, {"unset": ["sandboxBurstRamMb"]}])
        self.assertEqual((ctx.metrics["burst_ram_guest_memtotal_mb"], ctx.metrics["burst_ram_after_memtotal_mb"]), (3990, 990))
        self.assertEqual(ctx.deleted, ["sbx_T1", "sbx_T2"])

    def test_no_burst_fails_and_puts_the_grant_back(self):
        ctx = FakeCtx(self.admin, lambda n: 990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("want about 4096", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_a_grant_still_applied_after_the_put_back_fails(self):
        ctx = FakeCtx(self.admin, lambda n: 3990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("still applied", str(err))

    def test_an_org_grant_is_put_back_as_it_was(self):
        ctx = FakeCtx(self.admin, lambda n: 3990, old=8192)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstRamMb": c.BURST_MB}}, {"set": {"sandboxBurstRamMb": 8192}}])

    def test_a_grant_whose_answer_is_lost_is_still_put_back(self):
        for lost in ("raise", 0, 502):
            ctx = FakeCtx(self.admin, lambda n: 990)
            real = ctx.req

            def lossy(method, path, body=None, lost=lost, ctx=ctx, real=real, **kw):
                if method == "PATCH" and body == {"set": {"sandboxBurstRamMb": c.BURST_MB}}:
                    ctx.patches.append(body)
                    if lost == "raise":
                        raise TimeoutError("the answer was lost")
                    return lost, {}, 5
                return real(method, path, body, **kw)
            ctx.req = lossy
            _, err = self.run_with(ctx)
            self.assertIsInstance(err, (TimeoutError, c.Fail))
            self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]}, lost)

    def test_a_put_back_that_fails_is_retried(self):
        ctx = FakeCtx(self.admin, lambda n: {1: 3990, 2: 990}[n])
        real, tries = ctx.req, []

        def flaky(method, path, body=None, **kw):
            if method == "PATCH" and body == {"unset": ["sandboxBurstRamMb"]}:
                tries.append(body)
                if len(tries) < 3:
                    return 503, {}, 5
            return real(method, path, body, **kw)
        ctx.req = flaky
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(len(tries), 3)

    def test_a_default_at_or_above_the_grant_skips_and_puts_it_back(self):
        ctx = FakeCtx(self.admin, lambda n: 7990, asked=8192)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Skip)
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_production_and_no_operator_key_skip_without_a_patch(self):
        for ctx in (FakeCtx(self.admin, lambda n: 990, name="prod-eu", api="https://api.platinum.dev"), FakeCtx(None, lambda n: 990)):
            _, err = self.run_with(ctx)
            self.assertIsInstance(err, c.Skip)
            self.assertEqual(ctx.patches, [])


if __name__ == "__main__":
    unittest.main()
