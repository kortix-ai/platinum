"""Local tests for checks_sandbox_burst_ram; they do not replace the live check."""
import os
import re
import tempfile
import unittest

import checks_sandbox_burst_ram as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
TID = "tpl_default"
CAPTURE = f"stateful-{TID}-ram{c.BURST_MB}"


class FakeCtx:
    """The parts of core.Ctx the check uses, against a control plane whose org has the grant `old` stored and whose
    default template (`asked` MB) has a stateful capture or not. A create bursts when the grant is above `asked` and it
    restores the capture at the grant (`stateful`, and the capture baked: after `baked_after` host-list reads), or always
    with `bursts_cold` (a control plane from before the change). A burst guest has MemTotal `burst_mem`, any other
    `own_mem`; a fork has `fork_mem` (default `own_mem`). `sticky`: the burst outlives the put-back."""

    def __init__(self, admin_file, asked=1024, old=None, stateful=True, baked_after=0, burst_mem=3990, own_mem=990,
                 fork_mem=None, bursts_cold=False, sticky=False, rolled=True, name="dev", api="https://api-dev.platinum.dev"):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "budget_sandboxes": 40, "name": name, "api": api})()
        self.run_id = "RUN1"
        self.created, self.reserved, self.sandboxes, self.patches, self.metrics, self.deleted, self.notes = 0, 0, [], [], {}, [], []
        self.asked, self.old, self.n, self.granted = asked, old, 0, old
        self.stateful, self.baked_after, self.host_reads = stateful, baked_after, 0
        self.burst_mem, self.own_mem, self.fork_mem = burst_mem, own_mem, own_mem if fork_mem is None else fork_mem
        self.bursts_cold, self.sticky, self.burst, self.rolled = bursts_cold, sticky, {}, rolled

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "GET" and path == "/internal/admin/config.json":
            entry = {c.FIELD: self.old} if self.old is not None else {}
            return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_test": entry}}]}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            if not (self.sticky and self.granted):
                self.granted = (body.get("set") or {}).get(c.FIELD)
            return 200, {"ok": True}, 5
        if method == "GET" and path == "/v1/admin/hosts":
            self.host_reads += 1
            names = [CAPTURE] if self.stateful and self.host_reads > self.baked_after else []
            md = {"snapshotTemplates": [{"name": f"stateful-{TID}"}] + [{"name": n} for n in names]}
            if self.rolled:
                md["diskCloneRamV"] = 1
            return 200, [{"id": "host_a", "state": "ready", "metadata": md}], 5
        if method == "GET" and path == f"/v1/templates/{TID}":
            return 200, {"id": TID, "capture": "stateful" if self.stateful else None}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.n += 1
            sid = f"sbx_T{self.n}"
            granted = bool(self.granted and self.granted > self.asked)
            baked = self.stateful and self.host_reads >= self.baked_after
            self.burst[sid] = granted and (self.bursts_cold or baked)
            return 201, {"id": sid, "state": "running"}, 5
        if method == "POST" and path.endswith("/fork"):
            self.n += 1
            sid = f"sbx_T{self.n}"
            self.burst[sid] = None  # a fork: its MemTotal is fork_mem, and it answers no burst unless bursts_cold
            return 201, {"id": sid, "state": "resuming"}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            sid = path.rsplit("/", 1)[-1]
            b = self.burst.get(sid)
            fork_at_burst = b is None and (self.bursts_cold or self.fork_mem > self.own_mem)
            burst = self.granted if b or fork_at_burst else None
            return 200, {"id": sid, "ramMb": self.asked, "burstRamMb": burst, "templateId": TID}, 5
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
        b = self.burst.get(sid)
        mem = (self.burst_mem if self.bursts_cold else self.fork_mem) if b is None else (self.burst_mem if b else self.own_mem)
        return f"{mem * 1024}\n", "", 0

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

    def test_a_restore_bursts_its_fork_does_not_and_the_grant_is_put_back(self):
        ctx = FakeCtx(self.admin)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstRamMb": c.BURST_MB}}, {"unset": ["sandboxBurstRamMb"]}])
        self.assertEqual((ctx.metrics["burst_ram_guest_memtotal_mb"], ctx.metrics["burst_ram_fork_memtotal_mb"],
                          ctx.metrics["burst_ram_after_memtotal_mb"]), (3990, 990, 990))
        self.assertEqual(ctx.deleted, ["sbx_T2", "sbx_T1", "sbx_T3"])

    def test_a_restore_without_the_burst_fails_and_puts_the_grant_back(self):
        ctx = FakeCtx(self.admin, burst_mem=990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("want about 4096", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_a_fork_at_the_burst_ram_fails(self):
        ctx = FakeCtx(self.admin, fork_mem=3990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("a fork of a 4096 MB burst guest", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_before_a_host_roll_a_fork_at_the_burst_ram_is_noted_not_failed(self):
        ctx = FakeCtx(self.admin, fork_mem=3990, rolled=False)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertTrue(any("from before diskCloneRamV" in n for n in ctx.notes))

    def test_a_cold_boot_keeps_its_ram(self):
        ctx = FakeCtx(self.admin, stateful=False)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics["burst_ram_cold_memtotal_mb"], 990)
        self.assertTrue(any("no stateful capture" in n for n in ctx.notes))

    def test_a_cold_boot_that_bursts_fails(self):
        # The control plane before this change: every lone create of the org got the grant's RAM.
        ctx = FakeCtx(self.admin, stateful=False, bursts_cold=True)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("must keep the RAM it asked for", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_it_waits_for_the_capture_then_bursts(self):
        ctx = FakeCtx(self.admin, baked_after=3)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics["burst_ram_guest_memtotal_mb"], 3990)
        self.assertEqual(ctx.deleted[0], "sbx_T1")  # the first create, placed before the capture, kept its RAM

    def test_a_capture_never_baked_fails(self):
        ctx = FakeCtx(self.admin, baked_after=10_000)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("no host has the capture", str(err))
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_a_grant_still_applied_after_the_put_back_fails(self):
        ctx = FakeCtx(self.admin, sticky=True)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Fail)
        self.assertIn("still applied", str(err))

    def test_an_org_grant_is_put_back_as_it_was(self):
        ctx = FakeCtx(self.admin, old=8192)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {"sandboxBurstRamMb": c.BURST_MB}}, {"set": {"sandboxBurstRamMb": 8192}}])

    def test_a_grant_whose_answer_is_lost_is_still_put_back(self):
        for lost in ("raise", 0, 502):
            ctx = FakeCtx(self.admin)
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
        ctx = FakeCtx(self.admin)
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
        ctx = FakeCtx(self.admin, asked=8192, own_mem=7990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, c.Skip)
        self.assertEqual(ctx.patches[-1], {"unset": ["sandboxBurstRamMb"]})

    def test_production_and_no_operator_key_skip_without_a_patch(self):
        for ctx in (FakeCtx(self.admin, name="prod-eu", api="https://api.platinum.dev"), FakeCtx(None)):
            _, err = self.run_with(ctx)
            self.assertIsInstance(err, c.Skip)
            self.assertEqual(ctx.patches, [])


if __name__ == "__main__":
    unittest.main()
