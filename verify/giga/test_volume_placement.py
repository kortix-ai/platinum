"""Local tests for volume.placement.region_less_follows_sandboxes against a fake API with the product's rules: with
volumes following placement, a region-less create lands in the default template's region and calls by id through the
default host are forwarded there; without it, they land on the default host's region and a call about a volume held
elsewhere answers 409 volume_in_other_region. They do not replace the live check."""
import contextlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import checks_volume_placement as vp
from core import Fail, Skip

ORG = "org_test"
EU, US = "https://api.example", "https://api-us-east.example"


class FakeApi:
    def __init__(self, regions=("eu-west", "us-east"), follows=True, own=None, forwards=True, template="pt-base-us"):
        self.regions, self.follows, self.own, self.forwards, self.template = list(regions), follows, own, forwards, template
        self.vols, self.files, self.patches = {}, {}, []
        self.patch_fail = []  # per PATCH, in order: "lost" (commits, answer 503), "refuse" (503, no write), or None
        self.reads_off = False

    def landing(self):
        on = self.own if self.own is not None else self.follows
        return "us-east" if on and self.template and "us-east" in self.regions else self.regions[0]

    def served(self, vid):
        """What the default host answers for a volume: it holds it, or forwards it, or 409."""
        v = self.vols.get(vid)
        if v is None:
            return 404, {"code": "volume_not_found"}
        if v["region"] == self.regions[0] or self.forwards:
            return 200, v
        return 409, {"code": "volume_in_other_region"}

    def req(self, method, path, body=None, base_url=None, **_):
        p = path.split("?")[0]
        if base_url is not None:
            # A region's own API holds its volumes: the cleanup's direct delete.
            assert base_url == US and method == "DELETE", (base_url, method)
            self.vols.pop(p.split("/")[3], None)
            return 204, None, 0
        if p == "/v1/regions":
            return 200, [{"region": r, "api_url": getattr(self, "base", EU) if i == 0 else US} for i, r in enumerate(self.regions)], 0
        if p == "/v1/me":
            return 200, {"orgId": ORG}, 0
        if p == "/internal/admin/config.json":
            own = False if self.reads_off and self.own is True else self.own
            ov = {ORG: {**({"defaultTemplate": self.template} if self.template else {}), **({"volumesFollowPlacement": own} if own is not None else {})}}
            return 200, {"config": [{"key": "flags.volumes_follow_placement", "value": self.follows},
                                    {"key": "limits.org_overrides", "value": ov}]}, 0
        if method == "PATCH" and p == f"/internal/admin/org-overrides/{ORG}":
            self.patches.append(body)
            mode = self.patch_fail.pop(0) if self.patch_fail else None
            if mode == "refuse":
                return 503, {"code": "busy"}, 0
            if "volumesFollowPlacement" in (body.get("set") or {}):
                self.own = body["set"]["volumesFollowPlacement"]
            if "volumesFollowPlacement" in (body.get("unset") or []):
                self.own = None
            return (503, {"code": "busy"}, 0) if mode == "lost" else (200, {"ok": True}, 0)
        if p == "/v1/templates":
            return 200, [{"name": self.template, "region": "us-east"}], 0
        if method == "POST" and p == "/v1/volumes":
            vid = f"vol_{len(self.vols) + 1}"
            self.vols[vid] = {"id": vid, "name": body["name"], "region": self.landing()}
            return 201, self.vols[vid], 0
        vid = p.split("/")[3]
        if method == "GET":
            c, b = self.served(vid)
            return c, b, 0
        if method == "DELETE":
            c, b = self.served(vid)
            if c == 200:
                del self.vols[vid]
                return 204, None, 0
            # missing_ok turns only a 404 into 204: a volume held elsewhere still answers 409.
            return (204, None, 0) if c == 404 and "missing_ok" in path else (c, b, 0)
        raise AssertionError(f"unexpected {method} {path}")

    def put(self, ctx, vid, path, data):
        c, b = self.served(vid)
        if c != 200:
            return c, b, {}
        self.files[(vid, path)] = data
        return 201, {"commit_id": "c1"}, {}

    def get(self, ctx, vid, path):
        c, b = self.served(vid)
        return (200, self.files.get((vid, path)), {}) if c == 200 else (c, b, {})


def run(api, admin=True, name="lane", url=EU):
    api.base = url
    key = tempfile.NamedTemporaryFile("w", delete=False)
    key.write("k")
    key.close()
    ctx = SimpleNamespace(t=SimpleNamespace(api=url, name=name, key="k", meta={"admin_key_file": key.name} if admin else {}), req=api.req,
                          cleanup_phase=contextlib.nullcontext, metrics={}, notes=[],
                          metric=lambda k, v: ctx.metrics.__setitem__(k, v), note=lambda m: ctx.notes.append(m))
    with patch.object(vp, "put", api.put), patch.object(vp, "get", api.get), patch.object(vp, "request_pause"), patch.object(vp.time, "sleep"):
        vp.region_less_follows_sandboxes(ctx)
    return ctx


class VolumePlacement(unittest.TestCase):
    def test_prod_with_the_flag_lands_where_sandboxes_land_and_is_used_by_id(self):
        api = FakeApi()
        ctx = run(api)
        self.assertEqual(ctx.metrics["volume_placement_region"], "us-east")
        self.assertEqual(api.vols, {})

    def test_the_org_override_wins_over_the_flag(self):
        self.assertEqual(run(FakeApi(follows=False, own=True)).metrics["volume_placement_region"], "us-east")

    def test_single_region_turns_the_org_setting_on_proves_the_round_trip_and_unsets_it(self):
        # The lane and Dev are single-region: the release gate must still run the feature's code, not skip.
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        ctx = run(api)
        self.assertEqual(ctx.metrics["volume_placement_region"], "eu-west")
        self.assertEqual(ctx.metrics["volumes_follow_placement"], "on (single-region: local use only)")
        self.assertEqual(api.patches, [{"set": {"volumesFollowPlacement": True}}, {"unset": ["volumesFollowPlacement"]}])
        self.assertIsNone(api.own)
        self.assertEqual(api.vols, {})

    def test_single_region_puts_back_an_org_setting_that_was_there(self):
        api = FakeApi(regions=("eu-west",), follows=False, own=False, template=None)
        run(api)
        self.assertEqual(api.patches[-1], {"set": {"volumesFollowPlacement": False}})
        self.assertIs(api.own, False)

    def test_single_region_a_volume_made_elsewhere_fails_and_the_setting_still_goes_back(self):
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        api.landing = lambda: "us-east"
        with self.assertRaisesRegex(Fail, "landed in 'us-east'"):
            run(api)
        self.assertIsNone(api.own)

    def test_single_region_never_changes_an_org_on_production(self):
        api = FakeApi(regions=("eu-west",), template=None)
        with self.assertRaisesRegex(Skip, "production"):
            run(api, name="prod")
        self.assertEqual(api.patches, [])

    def test_single_region_expects_the_only_region_whatever_the_template(self):
        # A template this API cannot place (no listed region) must not turn the gate's run into a skip.
        api = FakeApi(regions=("eu-west",), follows=False, template="pt-base-us")
        self.assertEqual(run(api).metrics["volume_placement_region"], "eu-west")
        self.assertIsNone(api.own)

    def test_single_region_a_patch_whose_answer_is_lost_is_still_put_back(self):
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        api.patch_fail = ["lost"]
        with self.assertRaisesRegex(Fail, "PATCH"):
            run(api)
        self.assertIsNone(api.own)

    def test_single_region_retries_an_undo_that_fails_once(self):
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        api.patch_fail = [None, "refuse"]
        run(api)
        self.assertEqual(len(api.patches), 3)
        self.assertIsNone(api.own)

    def test_single_region_an_undo_that_never_lands_fails_the_check(self):
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        api.patch_fail = [None, "refuse", "refuse", "refuse"]
        with self.assertRaisesRegex(Fail, "could not put back"):
            run(api)

    def test_single_region_a_setting_that_reads_off_fails_and_is_put_back(self):
        api = FakeApi(regions=("eu-west",), follows=False, template=None)
        api.reads_off = True
        with self.assertRaisesRegex(Fail, "reads it off"):
            run(api)
        self.assertIsNone(api.own)

    def test_single_region_a_production_host_is_never_changed(self):
        api = FakeApi(regions=("eu-west",), template=None)
        with self.assertRaisesRegex(Skip, "production"):
            run(api, name="lane", url="https://us-east.api.platinum.dev")
        self.assertEqual(api.patches, [])

    def test_single_region_without_the_operator_key_skips(self):
        api = FakeApi(regions=("eu-west",), template=None)
        with self.assertRaisesRegex(Skip, "operator key"):
            run(api, admin=False)
        self.assertEqual(api.patches, [])

    def test_flag_off_skips(self):
        with self.assertRaisesRegex(Skip, "off"):
            run(FakeApi(follows=False))
        with self.assertRaisesRegex(Skip, "off"):
            run(FakeApi(follows=True, own=False))

    def test_no_operator_key_skips(self):
        with self.assertRaisesRegex(Skip, "operator key"):
            run(FakeApi(), admin=False)

    def test_a_volume_left_on_the_default_host_fails(self):
        api = FakeApi()
        api.landing = lambda: "eu-west"
        with self.assertRaisesRegex(Fail, "landed in 'eu-west'"):
            run(api)
        self.assertEqual(api.vols, {})

    def test_a_409_by_id_through_the_default_host_fails(self):
        api = FakeApi(forwards=False)
        with self.assertRaisesRegex(Fail, "PUT /v1/volumes/vol_1/files/content"):
            run(api)
        self.assertEqual(api.vols, {})  # deleted at us-east's own API


if __name__ == "__main__":
    unittest.main()
