"""Local tests for sandbox.placement.image_create_follows_org against a fake API with the product's rules: with image
creates following placement, a region-less image create lands in GET /v1/me create_region; without it, in the default
host's region. They do not replace the live check."""
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import checks_image_placement as ip
from core import Fail, Skip

ORG = "org_test"
EU, US = "https://api.example", "https://api-us-east.example"
OS_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nVERSION_ID="24.04"\n'


class FakeApi:
    def __init__(self, regions=("eu-west", "us-east"), follows=True, own=None, create_region="us-east", pending=0, template="node22-us",
                 image_region="server"):
        self.regions, self.follows, self.own, self.create_region, self.pending = list(regions), follows, own, create_region, pending
        self.template = template
        # "server": GET /v1/me names image_create_region as apps/api/src/createRegion.ts does; else that value (None: left out).
        self.image_region = image_region
        self.created, self.bodies, self.patches = [], [], []
        self.fail_create = False

    def landing(self):
        on = self.own if self.own is not None else self.follows
        return self.create_region if on and self.create_region in self.regions else self.regions[0]

    def req(self, method, path, body=None, **_):
        p = path.split("?")[0]
        if p == "/v1/regions":
            return 200, [{"region": r, "api_url": EU if i == 0 else US} for i, r in enumerate(self.regions)], 0
        if p == "/v1/me":
            on = self.own if self.own is not None else self.follows
            image = (self.create_region if on and self.template else None) if self.image_region == "server" else self.image_region
            return 200, {"orgId": ORG, **({"create_region": self.create_region} if self.create_region else {}),
                         **({"image_create_region": image} if image else {})}, 0
        if p == "/internal/admin/config.json":
            ov = {ORG: {**({"defaultTemplate": self.template} if self.template else {}),
                        **({"imageCreatesFollowPlacement": self.own} if self.own is not None else {})}}
            return 200, {"config": [{"key": "flags.image_creates_follow_placement", "value": self.follows},
                                    {"key": "limits.org_overrides", "value": ov}]}, 0
        if method == "PATCH" and p == f"/internal/admin/org-overrides/{ORG}":
            self.patches.append(body)
            if "set" in body:
                self.own = body["set"]["imageCreatesFollowPlacement"]
            else:
                self.own = None
            return 200, {"ok": True}, 0
        if method == "POST" and p == "/v1/sandboxes" and self.fail_create:
            return 500, {"error": "boom"}, 0
        if method == "POST" and p == "/v1/sandboxes":
            self.bodies.append(body)
            if self.pending:
                self.pending -= 1
                return 503, {"code": "image_build_pending", "retryable": True, "retry_after": 1}, 0
            sid = f"sbx_{len(self.created) + 1}"
            self.created.append(sid)
            return 201, {"id": sid, "state": "running", "region": self.landing()}, 0
        raise AssertionError(f"unexpected {method} {path}")


def run(api, admin=True, name="lane"):
    key = tempfile.NamedTemporaryFile("w", delete=False)
    key.write("k")
    key.close()
    adopted = []
    ctx = SimpleNamespace(t=SimpleNamespace(api=EU, name=name, key="k", meta={"admin_key_file": key.name} if admin else {}),
                          req=api.req, run_id="r1", metrics={}, notes=[], adopted=adopted,
                          reserve=lambda n=1: None, adopt=adopted.append, wait_state=lambda *a, **k: "running",
                          exec=lambda sid, cmd, **k: (OS_RELEASE, 0, 12.5),
                          metric=lambda k, v: ctx.metrics.__setitem__(k, v), note=lambda m: ctx.notes.append(m))
    with patch.object(ip.time, "sleep"), patch.object(ip, "request_pause"):
        ip.image_create_follows_org(ctx)
    return ctx


class ImagePlacement(unittest.TestCase):
    def test_with_the_flag_an_image_create_lands_in_the_create_region(self):
        api = FakeApi()
        ctx = run(api)
        self.assertEqual(ctx.metrics["image_create_region"], "us-east")
        self.assertEqual(ctx.adopted, ["sbx_1"])
        body = api.bodies[0]
        self.assertNotIn("region", body)
        self.assertNotIn("template", body)
        self.assertEqual(body["image"], {"base_image": "ubuntu:24.04"})

    def test_the_org_override_wins_over_the_flag(self):
        self.assertEqual(run(FakeApi(follows=False, own=True)).metrics["image_create_region"], "us-east")
        with self.assertRaisesRegex(Skip, "off"):
            run(FakeApi(follows=True, own=False))

    def test_an_image_create_left_on_the_default_host_fails_and_is_still_adopted_for_cleanup(self):
        api = FakeApi()
        api.landing = lambda: "eu-west"
        with self.assertRaisesRegex(Fail, "landed in 'eu-west'"):
            run(api)

    def test_a_pending_inline_build_is_retried(self):
        api = FakeApi(pending=2)
        self.assertEqual(run(api).metrics["image_create_region"], "us-east")
        self.assertEqual(len(api.bodies), 3)

    def test_me_must_name_the_image_create_region_while_image_creates_follow(self):
        with self.assertRaisesRegex(Fail, "image_create_region is None"):
            run(FakeApi(image_region=None))
        with self.assertRaisesRegex(Fail, "image_create_region is 'eu-west'"):
            run(FakeApi(image_region="eu-west"))

    def test_me_names_no_image_create_region_while_they_do_not(self):
        with self.assertRaisesRegex(Fail, "while image creates do not follow"):
            run(FakeApi(follows=False, image_region="us-east"))

    def test_single_region_lane_turns_the_flag_on_creates_in_the_only_region_and_puts_it_back(self):
        # The lane is single-region; a skipped feature check fails the gate's Features (2026-12-15, #4600/#4606).
        api = FakeApi(regions=("eu-west",), follows=False, create_region="eu-west")
        ctx = run(api)
        self.assertEqual(api.created, ["sbx_1"])
        self.assertEqual(ctx.metrics["image_create_region"], "eu-west")
        self.assertEqual(api.patches, [{"set": {"imageCreatesFollowPlacement": True}}, {"unset": ["imageCreatesFollowPlacement"]}])
        self.assertIsNone(api.own)

    def test_single_region_puts_back_an_org_setting_that_was_false(self):
        api = FakeApi(regions=("eu-west",), follows=False, own=False, create_region="eu-west")
        run(api)
        self.assertEqual(api.patches[-1], {"set": {"imageCreatesFollowPlacement": False}})
        self.assertIs(api.own, False)

    def test_single_region_puts_the_setting_back_when_the_create_fails(self):
        api = FakeApi(regions=("eu-west",), follows=False, create_region="eu-west")
        api.fail_create = True
        with self.assertRaisesRegex(Fail, "naming no region -> 500"):
            run(api)
        self.assertIsNone(api.own)

    def test_single_region_production_skips_and_changes_nothing(self):
        api = FakeApi(regions=("eu-west",), follows=False, create_region="eu-west")
        with self.assertRaisesRegex(Skip, "single-region production"):
            run(api, name="prod-eu")
        self.assertEqual(api.patches, [])

    def test_single_region_without_operator_key_skips(self):
        with self.assertRaisesRegex(Skip, "no operator key"):
            run(FakeApi(regions=("eu-west",)), admin=False)

    def test_registered_with_a_cost_the_gate_runs(self):
        from core import REGISTRY
        self.assertIn(REGISTRY["sandbox.placement.image_create_follows_org"].cost, ("light", "heavy", "destructive"))

    def test_flag_off_skips(self):
        with self.assertRaisesRegex(Skip, "off"):
            run(FakeApi(follows=False))

    def test_no_operator_key_skips(self):
        with self.assertRaisesRegex(Skip, "operator key"):
            run(FakeApi(), admin=False)

    def test_no_default_template_of_its_own_skips(self):
        with self.assertRaisesRegex(Skip, "defaultTemplate"):
            run(FakeApi(template=None))

    def test_a_create_region_served_by_the_default_host_skips(self):
        with self.assertRaisesRegex(Skip, "would not move"):
            run(FakeApi(create_region="eu-west"))

    def test_no_create_region_skips(self):
        with self.assertRaisesRegex(Skip, "create_region"):
            run(FakeApi(create_region=None))


if __name__ == "__main__":
    unittest.main()
