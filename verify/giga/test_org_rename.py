"""auth.org_rename_with_key renames only an organization made for the run, against an API in memory."""
import os
import unittest
from unittest.mock import patch

import checks_org_rename as c
from core import REGISTRY, Target, run_check


class Api:
    def __init__(self, **config):
        self.config, self.names, self.calls, self.renamed = config, {"key-shared": "Shared"}, [], []

    def req(self, ctx, method, path, body=None, token=None, cookie=None, **_):
        self.calls.append(f"{method} {path}")
        if path == "/v1/auth/config":
            return 200, self.config, 1, []
        if path == "/api/auth/sign-up/email":
            n = len(self.names)
            self.names[f"key-{n}"] = "New Workspace"
            return 200, {}, 1, [f"session={n}"]
        if path == "/v1/auth/api-keys":
            return 200, {"token": f"key-{cookie.split('=')[1]}"}, 1, []
        if path == "/api/auth/delete-user":
            del self.names[f"key-{cookie.split('=')[1]}"]
            return 200, {}, 1, []
        was = self.names[token]
        if method == "GET":
            return 200, {"activeOrg": {"id": "org_1", "name": was}}, 1, []
        if len(body["name"]) < 2:
            return 400, {}, 1, []
        self.renamed.append(token)
        self.names[token] = body["name"]
        return 200, {"name": body["name"], "previous_name": was}, 1, []


def run(api, url="http://api.invalid"):
    target = Target("local", url, "key-shared", allow=("destructive",))
    with patch("checks_referrals._req", api.req), patch.object(c, "_req", api.req), patch.dict(os.environ, {"GIGA_OTHER_KEY": "key-shared"}):
        return run_check(REGISTRY["auth.org_rename_with_key"], target, "r1")


class OrgRename(unittest.TestCase):
    def test_only_the_organization_made_for_the_run_is_renamed_and_it_is_deleted(self):
        api = Api(signupsOpen=True)
        r = run(api)
        self.assertEqual((r["status"], r["detail"]), ("pass", ""))
        self.assertEqual((api.renamed, api.names), (["key-1"], {"key-shared": "Shared"}))

    def test_nothing_is_renamed_where_none_can_be_made(self):
        for api, url in ((Api(signupsOpen=False), "http://api.invalid"), (Api(signupsOpen=True), "https://api.platinum.dev")):
            r = run(api, url)
            self.assertEqual((r["status"], api.renamed), ("skip", []))
            self.assertRegex(r["detail"], "sign-ups are closed|never run on prod")
            self.assertEqual([x for x in api.calls if x != "GET /v1/auth/config"], [])


if __name__ == "__main__":
    unittest.main()
