"""Local oracle for checks_web_usage_next_limit: the /v1/billing/tier contract the next-limit row reads, and the
bundle marker. It does not replace the live check."""
import copy
import unittest
from unittest.mock import Mock, patch

import checks_web_usage_next_limit as c
from core import Fail, REGISTRY

PAGE = ('<script src="/_next/static/chunks/a.js" async=""></script>'
        '<script src="/_next/static/chunks/b.js" async=""></script>')
ROW_JS = 'title:`Next limit: ${n.pool}`,description:"You qualify. It applies on the next sync."'


def run_bundle(js_by_path):
    ctx = Mock()

    def fetch(url):
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(c.web, "_fetch", side_effect=fetch), patch.object(c.web, "_behind_sso", return_value=False):
        c._assert_bundle(ctx, "https://www.platinum.dev")
    return {m.args[0]: m.args[1] for m in ctx.metric.call_args_list}


def run_check(tier_code, tier_body, js_by_path):
    """The whole check against a stubbed target: GET /v1/billing/tier answers (tier_code, tier_body) and the
    public web serves /dashboard with js_by_path. Returns the ctx and the URLs fetched from the web."""
    ctx = Mock()
    ctx.t.api = "https://api.platinum.dev"
    ctx.req.return_value = (tier_code, tier_body, 1.0)
    fetched = []

    def fetch(url):
        fetched.append(url)
        if url.endswith("/dashboard"):
            return 200, {}, PAGE, 1.0
        path = url.split("/chunks/")[-1]
        return (200, {}, js_by_path[path], 1.0) if path in js_by_path else (404, {}, "", 1.0)

    with patch.object(c.web, "_fetch", side_effect=fetch), patch.object(c.web, "_behind_sso", return_value=False), \
            patch.object(c.web, "web_origin", return_value="https://www.platinum.dev"):
        c.web_usage_next_limit(ctx)
    return ctx, fetched


def metrics_of(ctx):
    return {m.args[0]: m.args[1] for m in ctx.metric.call_args_list}


def notes_of(ctx):
    return [m.args[0] for m in ctx.note.call_args_list]


def lim(cpu, ram_mb, disk_gb):
    return {"poolCpu": cpu, "poolRamMb": ram_mb, "poolDiskGb": disk_gb, "maxCpu": 8, "maxRamMb": 16384,
            "maxDiskGb": 50, "inflight": 25, "templates": 50}


ON_T1 = {
    "enabled": True, "managed": True, "currentTier": "t1", "limits": lim(10, 10240, 100),
    "ladder": [
        {"tier": "t1", "rank": 1, "requires": {"emailVerified": True, "cashPaidCents": 500}, "met": True, "current": True, "limits": lim(10, 10240, 100)},
        {"tier": "t2", "rank": 2, "requires": {"emailVerified": True, "cashPaidCents": 2500}, "met": False, "current": False, "limits": lim(64, 131072, 1000)},
    ],
    "next": {"tier": "t2", "missing": ["Pay $15.00 more"]},
    "signals": {"emailVerified": True, "hasCard": False, "cashPaidUsd": 10, "cashRolling30dUsd": 10},
}


class TierContract(unittest.TestCase):
    def test_an_org_below_the_next_rung_expects_a_row_and_keeps_the_contract(self):
        self.assertEqual(c.tier_contract_problems(ON_T1), ([], True))

    def test_no_row_when_the_server_gives_no_next_step(self):
        for patch in ({"enabled": False}, {"managed": False}, {"next": None}):
            s = {**copy.deepcopy(ON_T1), **patch}
            self.assertEqual(c.tier_contract_problems(s), ([], False), patch)
        # The trimmed shape the server sends with automatic upgrades off or a hand-set plan.
        self.assertEqual(c.tier_contract_problems({"enabled": False, "managed": False, "currentTier": "custom", "limits": {}}), ([], False))

    def test_a_next_rung_without_a_finite_pool_breaks_the_contract(self):
        for bad in (None, 0, -1, "64", float("nan"), True):
            s = copy.deepcopy(ON_T1)
            s["ladder"][1]["limits"]["poolCpu"] = bad
            problems, expected = c.tier_contract_problems(s)
            self.assertTrue(expected)
            self.assertTrue(any("poolCpu" in p for p in problems), bad)

    def test_next_must_name_a_rung_and_missing_must_be_strings(self):
        s = copy.deepcopy(ON_T1)
        s["next"]["tier"] = "t9"
        self.assertTrue(any("not a rung" in p for p in c.tier_contract_problems(s)[0]))
        s = copy.deepcopy(ON_T1)
        s["next"]["missing"] = [15]
        self.assertTrue(any("missing" in p for p in c.tier_contract_problems(s)[0]))
        s = copy.deepcopy(ON_T1)
        del s["ladder"]
        self.assertTrue(any("ladder" in p for p in c.tier_contract_problems(s)[0]))

    def test_a_non_object_body_is_a_problem(self):
        self.assertEqual(c.tier_contract_problems([])[1], False)
        self.assertTrue(c.tier_contract_problems("x")[0])


class Markers(unittest.TestCase):
    def test_registered_light_web_check(self):
        r = REGISTRY["web.usage_next_limit"]
        self.assertEqual((r.category, r.cost), ("web", "light"))

    def test_the_bundle_marker(self):
        self.assertEqual(c.missing_markers('x="Next limit: "+a'), [])
        self.assertEqual(c.missing_markers("Plan Tier 1 Automatic"), ["Next limit: "])

    def test_row_in_a_later_chunk_passes(self):
        self.assertEqual(run_bundle({"a.js": "x=1", "b.js": ROW_JS})["usage_next_limit_markers"], 1)

    def test_a_dashboard_without_the_row_fails(self):
        with self.assertRaisesRegex(Fail, r"carries \['Next limit: '\]"):
            run_bundle({"a.js": "x=1", "b.js": "y=2"})

    def test_a_script_that_does_not_load_fails(self):
        with self.assertRaisesRegex(Fail, "do not load"):
            run_bundle({"a.js": ROW_JS})


class WholeCheck(unittest.TestCase):
    """The two halves are independent: a key that cannot read the tier still has the bundle checked."""

    def test_a_403_skips_only_the_api_half_and_the_bundle_half_still_runs(self):
        ctx, fetched = run_check(403, {"error": "forbidden"}, {"a.js": "x=1", "b.js": ROW_JS})
        self.assertIn("https://www.platinum.dev/dashboard", fetched)
        self.assertEqual(metrics_of(ctx)["usage_next_limit_markers"], 1)
        self.assertNotIn("usage_next_limit_row_expected", metrics_of(ctx))
        self.assertTrue(any("API contract half skipped" in n for n in notes_of(ctx)), notes_of(ctx))

    def test_a_403_with_a_rolled_back_bundle_fails_instead_of_skipping(self):
        with self.assertRaisesRegex(Fail, r"carries \['Next limit: '\]"):
            run_check(403, {"error": "forbidden"}, {"a.js": "x=1", "b.js": "y=2"})

    def test_an_owner_key_checks_both_halves(self):
        ctx, fetched = run_check(200, copy.deepcopy(ON_T1), {"a.js": ROW_JS, "b.js": "y=2"})
        self.assertEqual(metrics_of(ctx)["usage_next_limit_row_expected"], 1)
        self.assertEqual(metrics_of(ctx)["usage_next_limit_markers"], 1)
        self.assertIn("https://www.platinum.dev/dashboard", fetched)

    def test_an_org_with_no_next_step_still_has_its_bundle_checked(self):
        # Automatic upgrades off or a hand-set plan (the trimmed shape): no org needs automatic tiers on.
        trimmed = {"enabled": False, "managed": False, "currentTier": "custom", "limits": {}}
        ctx, _ = run_check(200, trimmed, {"a.js": ROW_JS, "b.js": "y=2"})
        self.assertEqual(metrics_of(ctx)["usage_next_limit_row_expected"], 0)
        self.assertEqual(metrics_of(ctx)["usage_next_limit_markers"], 1)

    def test_any_other_tier_error_still_fails_before_the_bundle(self):
        for code in (401, 500):
            with self.assertRaisesRegex(Fail, rf"-> {code}, wanted 200"):
                run_check(code, {}, {"a.js": ROW_JS, "b.js": "y=2"})


if __name__ == "__main__":
    unittest.main()
