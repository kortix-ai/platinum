"""Local tests for browsers.region_default against a fake control plane that keeps the product's rules: the
org-overrides PATCH takes only configured public region keys in `regions` (api/admin.ts), a create naming no region
takes the org's browserRegion only where the org may use it (api/browsers.ts, config.ts orgMayUseRegion), and a
create into a configured region without hosts answers 503 capacity. They do not replace the live check."""
import contextlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import checks_browsers_region_default as rd
from core import Fail, Skip

ORG = "org_test"


class FakeCp:
    def __init__(self, configured, listed, home="eu-west", apply_default=True, check_grant=True, overrides=None):
        self.configured, self.listed, self.home = configured, listed, home
        self.apply_default, self.check_grant = apply_default, check_grant
        self.ov = {ORG: dict(overrides or {})}
        self.live, self.n = set(), 0

    def may(self, region):
        return region == self.home or region in (self.ov[ORG].get("regions") or [])

    def create(self, body):
        region = body.get("region")
        if not region and self.apply_default:
            preset = self.ov[ORG].get("browserRegion")
            if preset and (self.may(preset) or not self.check_grant):
                region = preset
        if region and region not in self.configured:
            return 400, {"error": f"unknown region '{region}'"}
        if region and not self.may(region):
            return 403, {"code": "region_not_enabled"}
        land = region or self.home
        if land not in self.listed:
            return 503, {"code": "capacity", "error": "no capacity"}
        self.n += 1
        bid = f"brw_{self.n}"
        self.live.add(bid)
        return 201, {"id": bid, "region": land}

    def req(self, method, path, body=None, **_):
        if path == "/v1/regions":
            return 200, [{"region": r} for r in self.listed], {}
        if path == "/v1/me":
            return 200, {"orgId": ORG}, {}
        if path == "/internal/admin/config.json":
            return 200, {"config": [{"key": "placement.regions", "value": {r: {} for r in self.configured}},
                                    {"key": "limits.org_overrides", "value": self.ov}]}, {}
        if method == "PATCH":
            s = body.get("set") or {}
            if "regions" in s and any(r not in self.configured for r in s["regions"]):
                return 400, {"error": "regions must be an array of configured public region keys"}, {}
            entry = self.ov[ORG]
            old = {k: entry.get(k) for k in list(s) + list(body.get("unset") or []) if k in entry}
            entry.update(s)
            for k in body.get("unset") or []:
                entry.pop(k, None)
            return 200, {"ok": True, "old": old}, {}
        if method == "POST" and path == "/v1/browsers":
            c, b = self.create(body)
            return c, b, {}
        if method == "DELETE":
            self.live.discard(path.rsplit("/", 1)[1])
            return 200, {}, {}
        raise AssertionError(f"unexpected {method} {path}")


def run(cp):
    key = tempfile.NamedTemporaryFile("w", delete=False)
    key.write("k")
    key.close()
    ctx = SimpleNamespace(t=SimpleNamespace(meta={"admin_key_file": key.name}), req=cp.req, reserve=lambda: None,
                          sandboxes=[], delete=lambda sid: 200, cleanup_phase=contextlib.nullcontext, metrics={},
                          metric=lambda k, v: ctx.metrics.__setitem__(k, v))
    with patch.object(rd, "browsers_on", lambda c: contextlib.nullcontext()), patch.object(rd, "request_pause", lambda c, s: None):
        rd.region_default(ctx)
    return ctx


class RegionDefault(unittest.TestCase):
    def assert_restored(self, cp, before):
        self.assertEqual(cp.ov[ORG], before)
        self.assertEqual(cp.live, set())

    def test_single_region_lane_proves_it_by_the_hostless_region(self):
        cp = FakeCp(configured=["eu-west", "us-east"], listed=["eu-west"])
        ctx = run(cp)
        self.assertEqual(ctx.metrics["region_default_applied"], "us-east 503 capacity")
        self.assert_restored(cp, {})

    def test_prod_lands_in_the_listed_region(self):
        cp = FakeCp(configured=["eu-west", "us-east"], listed=["eu-west", "us-east"], overrides={"regions": ["us-east"], "browserRegion": "eu-west"})
        ctx = run(cp)
        self.assertEqual(ctx.metrics["region_default_landed"], "us-east")
        self.assert_restored(cp, {"regions": ["us-east"], "browserRegion": "eu-west"})

    def test_a_default_that_is_ignored_fails(self):
        for listed in (["eu-west"], ["eu-west", "us-east"]):
            cp = FakeCp(configured=["eu-west", "us-east"], listed=listed, apply_default=False)
            with self.assertRaises(Fail):
                run(cp)
            self.assert_restored(cp, {})

    def test_a_default_used_without_its_grant_fails(self):
        cp = FakeCp(configured=["eu-west", "us-east"], listed=["eu-west"], check_grant=False)
        with self.assertRaisesRegex(Fail, "may not use"):
            run(cp)
        self.assert_restored(cp, {})

    def test_one_configured_region_skips(self):
        cp = FakeCp(configured=["eu-west"], listed=["eu-west"])
        with self.assertRaises(Skip):
            run(cp)
        self.assert_restored(cp, {})


if __name__ == "__main__":
    unittest.main()
