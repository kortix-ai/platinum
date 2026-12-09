"""sandbox.org_default_pool against a fake API: what it asserts, and that the org's settings go back as read."""
import sys
import unittest
from unittest import mock

sys.path.insert(0, __import__("os").path.dirname(__file__))
import checks_org_default_pool as dp  # noqa: E402
from core import Fail  # noqa: E402

ORG = "org_synthetic"


class FakeCtx:
    def __init__(self, entry, defaulted=True):
        self.entry, self.defaulted, self.run_id = dict(entry), defaulted, "RUN1"
        self.patches, self.deleted, self.adopted, self.metrics = [], [], [], {}
        self.rows = {}

    def reserve(self):
        pass

    def adopt(self, sid):
        self.adopted.append(sid)

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, method, path, body=None, **kw):
        if path == "/v1/me":
            return 200, {"orgId": ORG}, 1.0
        if method == "PATCH" and path == f"/internal/admin/org-overrides/{ORG}":
            self.patches.append(body)
            old = dict(self.entry)
            self.entry.update(body.get("set") or {})
            for k in body.get("unset") or []:
                self.entry.pop(k, None)
            return 200, {"ok": True, "old": old, "entry": dict(self.entry)}, 1.0
        if method == "POST" and path == "/v1/sandboxes":
            sid = f"sbx_{len(self.rows) + 1}"
            dflt = self.entry.get("defaultPool") if self.defaulted else None
            pool = None if body.get("pool") == "general" else (body.get("pool") or dflt)
            row = {"id": sid, "state": "running", "pool": pool, "pool_fallback": "any" if pool else None,
                   "placed_pool": "general"}
            self.rows[sid] = row
            return 201, dict(row), 1.0
        if method == "GET" and path.startswith("/v1/sandboxes/"):
            r = self.rows[path.rsplit("/", 1)[1]]
            return 200, {"id": r["id"], "pool": r["pool"], "placedPool": r["placed_pool"]}, 1.0
        if method == "DELETE":
            self.deleted.append(path.rsplit("/", 1)[1])
            return 200, {}, 1.0
        raise AssertionError(f"unexpected {method} {path}")


def run(ctx):
    with mock.patch.object(dp, "_operator_key", lambda c: "op-key"), mock.patch.object(dp.time, "sleep", lambda s: None):
        try:
            dp.org_default_pool(ctx)
        except Fail as e:
            return e
    return None


class OrgDefaultPool(unittest.TestCase):
    def test_a_defaulted_create_passes_and_the_org_goes_back_to_no_pools(self):
        ctx = FakeCtx({"sandboxes": 300})
        self.assertIsNone(run(ctx))
        self.assertEqual(len(ctx.patches), 2)
        grant = ctx.patches[0]["set"]
        self.assertEqual(grant["defaultPool"], grant["pools"][0])
        self.assertEqual(ctx.patches[1], {"unset": ["pools", "defaultPool"]})
        self.assertEqual(ctx.entry, {"sandboxes": 300})
        self.assertEqual(sorted(ctx.deleted), sorted(ctx.adopted))

    def test_an_org_that_had_pools_gets_them_back(self):
        ctx = FakeCtx({"pools": ["fast"]})
        self.assertIsNone(run(ctx))
        self.assertEqual(ctx.patches[1], {"set": {"pools": ["fast"]}, "unset": ["defaultPool"]})
        self.assertEqual(ctx.entry, {"pools": ["fast"]})

    def test_a_stored_default_outside_its_grant_is_unset_not_written_back(self):
        ctx = FakeCtx({"pools": ["fast"], "defaultPool": "gpu"})
        ctx.notes = []
        ctx.note = ctx.notes.append
        self.assertIsNone(run(ctx))
        self.assertEqual(ctx.patches[1], {"set": {"pools": ["fast"]}, "unset": ["defaultPool"]})
        self.assertEqual(ctx.entry, {"pools": ["fast"]})
        self.assertIn("outside its pools grant", ctx.notes[0])

    def test_a_control_plane_that_ignores_the_default_fails_and_still_puts_it_back(self):
        ctx = FakeCtx({}, defaulted=False)
        err = run(ctx)
        self.assertIsInstance(err, Fail)
        self.assertIn("did not take the org's default pool", str(err))
        self.assertEqual(ctx.entry, {})


if __name__ == "__main__":
    unittest.main()
