"""The rename checks leave no organization renamed (checks_org_rename.org_to_rename), against an API in memory."""
import os
import unittest
from unittest.mock import patch

import checks_org_rename as c
from core import REGISTRY, Target, run_check


class Api:
    """PATCH /v1/auth/orgs/current and GET /v1/auth/me, for one organization per key. `refuse`: how many renames back to
    the first name it answers 500; `lose`: how many it says 200 to and does not do."""

    def __init__(self, name, refuse=0, lose=0, **more):
        self.names = {"key-a": name, **more}
        self.first, self.refuse, self.lose, self.renames = dict(self.names), refuse, lose, []

    def req(self, ctx, method, path, body=None, headers=None, **_):
        key = (headers or {"Authorization": f"Bearer {ctx.t.key}"})["Authorization"].removeprefix("Bearer ")
        was = self.names[key]
        if method == "GET":
            return 200, {"orgId": f"org_{key}", "activeOrg": {"id": f"org_{key}", "name": was}}, 1
        new = body["name"].strip()
        self.renames.append((key, new))
        if not 2 <= len(new) <= 80:
            return 400, {"error": "too small"}, 1
        if new == self.first[key] != was and (self.refuse or self.lose):
            if self.refuse:
                self.refuse -= 1
                return 500, {"error": "internal"}, 1
            self.lose -= 1
            return 200, {"name": new, "previous_name": was}, 1
        self.names[key] = new
        return 200, {"id": f"org_{key}", "name": new, "previous_name": was}, 1


def run(api, check="auth.org_rename_with_key", other=""):
    target = Target("local", "http://api.invalid", "key-a", allow=("destructive",))
    with patch("core.Ctx.req", lambda ctx, *a, **kw: api.req(ctx, *a, **kw)), patch("time.sleep"), \
            patch.dict(os.environ, {"GIGA_OTHER_KEY": other}):
        return run_check(REGISTRY[check], target, "r1")


class OrgRename(unittest.TestCase):
    CHECK = "auth.org_rename_with_key"

    def test_the_name_is_put_back(self):
        api = Api("Acme")
        self.assertEqual(run(api, self.CHECK)["status"], "pass")
        self.assertEqual(api.names["key-a"], "Acme")
        self.assertTrue(any(n.startswith("giga-rename-") for _, n in api.renames))

    def test_a_name_the_route_would_not_take_back_is_never_replaced(self):
        for name in ("A", "Acme ", "x" * 81, "\U0001f600" * 41):
            api = Api(name)
            r = run(api, self.CHECK)
            self.assertEqual((r["status"], api.renames), ("skip", []), name)
            self.assertIn("org_key-a", r["detail"])

    def test_a_restore_that_fails_is_tried_again(self):
        for api in (Api("Acme", refuse=2), Api("Acme", lose=2)):
            self.assertEqual(run(api, self.CHECK)["status"], "pass")
            self.assertEqual(api.names["key-a"], "Acme")

    def test_a_restore_that_never_works_fails_and_names_the_organization(self):
        for api in (Api("Acme", refuse=99), Api("Acme", lose=99)):
            r = run(api, self.CHECK)
            self.assertEqual(r["status"], "fail")
            self.assertIn("organization org_key-a was NOT given its name back: rename it to 'Acme'", r["detail"])

    def test_the_second_organization_is_the_one_renamed(self):
        api = Api("Acme", **{"key-b": "Spare"})
        self.assertEqual(run(api, self.CHECK, other="key-b")["status"], "pass")
        self.assertEqual({k for k, _ in api.renames}, {"key-b"})
        self.assertEqual(api.names, {"key-a": "Acme", "key-b": "Spare"})


if __name__ == "__main__":
    unittest.main()
