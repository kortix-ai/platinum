"""Local tests for checks_sandbox_burst_ram_scope; they do not replace the live check."""
import os
import re
import tempfile
import unittest

import checks_sandbox_burst_ram as b
import checks_sandbox_burst_ram_scope as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")
TID = "tpl_default"
CAPTURE = f"stateful-{TID}-ram{b.BURST_MB}"


class FakeCtx:
    """A control plane whose check org stores `entry` and whose default create restores template TID, named `name`
    (`asked` MB, a stateful capture or not). A create bursts when the grant is above `asked`, the template is the org's
    default or the scope is off or ignored (`scoped`: a control plane with the scope), and its capture at the grant is
    baked (after `baked_after` host-list reads). `patchable`: the scope is a patchable field."""

    def __init__(self, admin_file, entry=None, name="node22-us", asked=1024, stateful=True, baked_after=0, scoped=True,
                 patchable=True, burst_mem=3990, own_mem=990, nm="dev", api="https://api-dev.platinum.dev"):
        self.t = type("T", (), {"meta": {"admin_key_file": admin_file}, "budget_sandboxes": 40, "name": nm, "api": api})()
        self.run_id = "RUN1"
        self.entry = dict(entry or {})
        self.name, self.asked, self.stateful, self.baked_after, self.scoped, self.patchable = name, asked, stateful, baked_after, scoped, patchable
        self.burst_mem, self.own_mem = burst_mem, own_mem
        self.patches, self.metrics, self.deleted, self.notes, self.burst = [], {}, [], [], {}
        self.n, self.host_reads = 0, 0

    def req(self, method, path, body=None, **kw):
        if path == "/v1/auth/me":
            return 200, {"orgId": "org_test"}, 5
        if method == "GET" and path == "/internal/admin/config.json":
            return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_test": dict(self.entry)}}]}, 5
        if method == "PATCH" and path == "/internal/admin/org-overrides/org_test":
            self.patches.append(body)
            if not self.patchable and c.SCOPE in (body.get("set") or {}):
                return 400, {"error": f'field "{c.SCOPE}" is not patchable'}, 5
            self.entry.update(body.get("set") or {})
            for f in body.get("unset") or []:
                self.entry.pop(f, None)
            return 200, {"ok": True}, 5
        if method == "GET" and path == "/v1/admin/hosts":
            self.host_reads += 1
            names = [CAPTURE] if self.stateful and self.host_reads > self.baked_after else []
            md = {"snapshotTemplates": [{"name": f"stateful-{TID}"}] + [{"name": n} for n in names]}
            return 200, [{"id": "host_a", "state": "ready", "metadata": md}], 5
        if method == "GET" and path == f"/v1/templates/{TID}":
            return 200, {"id": TID, "name": self.name, "capture": "stateful" if self.stateful else None}, 5
        if method == "POST" and path == "/v1/sandboxes":
            self.n += 1
            sid = f"sbx_T{self.n}"
            grant = self.entry.get(b.FIELD)
            covered = not (self.scoped and self.entry.get(c.SCOPE) is True) \
                or str(self.entry.get("defaultTemplate")).lower() == self.name.lower()
            baked = self.stateful and self.host_reads >= self.baked_after
            self.burst[sid] = bool(grant and grant > self.asked and covered and baked)
            return 201, {"id": sid, "state": "running"}, 5
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            sid = path.rsplit("/", 1)[-1]
            return 200, {"id": sid, "ramMb": self.asked, "burstRamMb": self.entry.get(b.FIELD) if self.burst.get(sid) else None,
                         "templateId": TID}, 5
        return 404, {}, 5

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def wait_state(self, sid, states, timeout=180):
        return "running"

    def delete(self, sid):
        self.deleted.append(sid)
        return 200

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert cmd == b.MEMINFO
        return f"{(self.burst_mem if self.burst.get(sid) else self.own_mem) * 1024}\n", "", 0

    def metric(self, name, v):
        self.metrics[name] = v

    def note(self, s):
        self.notes.append(s)


class BurstRamScopeCheck(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.admin = os.path.join(d, "admin")
        with open(self.admin, "w") as f:
            f.write("k\n")
        self.saved = (b.SETTLE_S, b._sleep, c.request_pause)
        b.SETTLE_S, b._sleep, c.request_pause = 0, (lambda s: None), (lambda ctx, s, **kw: None)

    def tearDown(self):
        b.SETTLE_S, b._sleep, c.request_pause = self.saved

    def run_with(self, ctx):
        try:
            return REGISTRY["sandbox.burst_ram_default_template"].fn(ctx), None
        except Exception as e:  # noqa: BLE001 - the verdict under test
            return None, e

    def test_registered_heavy_serial_and_patchable(self):
        chk = REGISTRY["sandbox.burst_ram_default_template"]
        self.assertEqual((chk.cost, chk.serial), ("heavy", True))
        with open(CONFIG_TS) as f:
            src = f.read()
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", src, re.S).group(1)
        self.assertIn(f"'{c.SCOPE}'", patch)

    def test_the_default_template_waits_for_its_capture_then_bursts_and_both_are_put_back(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "node22-us"}, baked_after=2)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {b.FIELD: b.BURST_MB, c.SCOPE: True}}, {"unset": [b.FIELD, c.SCOPE]}])
        self.assertEqual(ctx.metrics["burst_ram_scope_default_memtotal_mb"], 3990)
        self.assertEqual(ctx.entry, {"defaultTemplate": "node22-us"})

    def test_the_default_template_without_the_burst_fails(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "node22-us"}, burst_mem=990)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, b.Fail)
        self.assertEqual(ctx.patches[-1], {"unset": [b.FIELD, c.SCOPE]})

    def test_another_template_keeps_its_ram(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "mine"})
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics["burst_ram_scope_other_memtotal_mb"], 990)

    def test_an_org_naming_no_default_keeps_its_ram_then_names_it_and_bursts_and_all_is_put_back(self):
        ctx = FakeCtx(self.admin, entry={}, baked_after=1)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches, [{"set": {b.FIELD: b.BURST_MB, c.SCOPE: True}}, {"set": {"defaultTemplate": "node22-us"}},
                                       {"unset": ["defaultTemplate", b.FIELD, c.SCOPE]}])
        self.assertEqual((ctx.metrics["burst_ram_scope_other_memtotal_mb"], ctx.metrics["burst_ram_scope_default_memtotal_mb"]), (990, 3990))
        self.assertEqual(ctx.entry, {})

    def test_a_default_named_in_another_case_is_the_default(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "Node22-US"})
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.metrics["burst_ram_scope_default_memtotal_mb"], 3990)

    def test_another_template_that_bursts_fails(self):
        # A control plane that reads the grant without its scope (gh/main's burstRamMbForCreate): the lone create of a
        # template the org's defaultTemplate does not name bursts.
        ctx = FakeCtx(self.admin, entry={}, scoped=False)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, b.Fail)
        self.assertIn("must keep the RAM it asked for", str(err))

    def test_a_control_plane_without_the_scope_fails_and_puts_back(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "node22-us"}, patchable=False)
        _, err = self.run_with(ctx)
        self.assertIsInstance(err, b.Fail)
        self.assertEqual(ctx.patches[-1], {"unset": [b.FIELD, c.SCOPE]})

    def test_a_cold_boot_keeps_its_ram(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "node22-us"}, stateful=False)
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertTrue(any("cold boot" in n for n in ctx.notes))

    def test_an_org_grant_and_scope_are_put_back_as_they_were(self):
        ctx = FakeCtx(self.admin, entry={"defaultTemplate": "node22-us", b.FIELD: 8192, c.SCOPE: False})
        _, err = self.run_with(ctx)
        self.assertIsNone(err)
        self.assertEqual(ctx.patches[-1], {"set": {b.FIELD: 8192, c.SCOPE: False}})
        self.assertEqual(ctx.entry, {"defaultTemplate": "node22-us", b.FIELD: 8192, c.SCOPE: False})

    def test_production_and_no_operator_key_skip_without_a_patch(self):
        for ctx in (FakeCtx(self.admin, nm="prod-eu", api="https://api.platinum.dev"), FakeCtx(None)):
            _, err = self.run_with(ctx)
            self.assertIsInstance(err, b.Skip)
            self.assertEqual(ctx.patches, [])


if __name__ == "__main__":
    unittest.main()
