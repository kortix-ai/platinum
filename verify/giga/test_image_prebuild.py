"""Local tests for template.prebuild.org_image_cache_hit against a fake API with the product's rules: the prebuild
answers 202 while it builds and 200 once ready, idempotently, and the org's image create after it is served from the
prebuilt template at once; without it (gh/main: no route), the check fails. They do not replace the live check."""
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import checks_image_prebuild as ip
from core import Fail, Skip

ORG = "org_test"
OS_RELEASE = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n'


class FakeApi:
    def __init__(self, route=True, polls=2, create_pending=False, same_template=True):
        self.route, self.polls, self.create_pending, self.same_template = route, polls, create_pending, same_template
        self.builds, self.creates = 0, []

    def req(self, method, path, body=None, **_):
        p = path.split("?")[0]
        if p == "/v1/me":
            return 200, {"orgId": ORG}, 0
        if p == f"/internal/admin/orgs/{ORG}/images/prebuild":
            if not self.route:
                return 404, {"error": "no such route"}, 0
            if body["image"].endswith(":latest"):
                return 400, {"code": "floating_tag_rejected"}, 0
            if self.builds == 0:
                self.builds = 1
                return 202, {"template_id": "tpl_1", "state": "building", "started": True}, 0
            if self.polls:
                self.polls -= 1
                return 202, {"template_id": "tpl_1", "state": "building", "started": False}, 0
            return 200, {"template_id": "tpl_1", "state": "ready", "started": False}, 0
        if method == "POST" and p == "/v1/sandboxes":
            self.creates.append(body)
            if self.create_pending:
                return 503, {"code": "image_build_pending"}, 0
            return 201, {"id": "sbx_1", "state": "running", "templateId": "tpl_1" if self.same_template else "tpl_2"}, 12.0
        raise AssertionError(f"unexpected {method} {path}")


def run(api, admin=True, name="lane", url="https://api.example"):
    key = tempfile.NamedTemporaryFile("w", delete=False)
    key.write("k")
    key.close()
    adopted = []
    ctx = SimpleNamespace(t=SimpleNamespace(api=url, name=name, key="k", meta={"admin_key_file": key.name} if admin else {}),
                          req=api.req, run_id="r1", metrics={}, notes=[], adopted=adopted,
                          reserve=lambda n=1: None, adopt=adopted.append, wait_state=lambda *a, **k: "running",
                          exec=lambda sid, cmd, **k: (OS_RELEASE, 0, 9.0),
                          metric=lambda k, v: ctx.metrics.__setitem__(k, v), note=lambda m: ctx.notes.append(m))
    with patch.object(ip.time, "sleep"):
        ip.org_image_cache_hit(ctx)
    return ctx


class ImagePrebuild(unittest.TestCase):
    def test_prebuild_polls_to_ready_and_the_first_create_is_a_cache_hit(self):
        api = FakeApi()
        ctx = run(api)
        self.assertEqual(ctx.metrics["prebuild_template"], "tpl_1")
        self.assertEqual(ctx.adopted, ["sbx_1"])
        self.assertEqual(api.creates, [{"image": {"base_image": "debian:12-slim"}, "metadata": {"giga_run": "r1"}, "wait": True}])

    def test_without_the_route_the_check_fails(self):
        with self.assertRaisesRegex(Fail, "prebuild of debian:12-slim"):
            run(FakeApi(route=False))

    def test_a_create_that_still_builds_fails(self):
        with self.assertRaisesRegex(Fail, "first image create after the prebuild"):
            run(FakeApi(create_pending=True))

    def test_a_create_from_another_template_fails(self):
        with self.assertRaisesRegex(Fail, "not the prebuilt"):
            run(FakeApi(same_template=False))

    def test_production_and_no_operator_key_skip(self):
        with self.assertRaisesRegex(Skip, "production"):
            run(FakeApi(), name="prod")
        with self.assertRaisesRegex(Skip, "production"):
            run(FakeApi(), url="https://us-east.api.platinum.dev")
        with self.assertRaisesRegex(Skip, "operator key"):
            run(FakeApi(), admin=False)


if __name__ == "__main__":
    unittest.main()
