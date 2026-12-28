"""apps.github_connect makes its account while the target takes no sign-ups, and leaves nothing behind, in memory."""
import contextlib
import json
import unittest
from unittest.mock import patch

import checks_apps_github_connect as c
from core import REGISTRY, Fail, Target, run_check

AS_RULED = [["reader", 403, 0], ["admin", 200, 1], ["reader", 200, 1]]
NOTHING = {"account": None, "organization": None, "granted": False, "connections": []}


class ControlPlane:
    """`dies`: where its copy does. `fails`: the paths it answers 500, with all it was sent in the answer."""

    def __init__(self, dies=None, fails=(), open_after=False, came_back=AS_RULED, **config):
        self.config, self.dies, self.fails, self.open_after, self.came_back = {"signupsOpen": False, **config}, dies, fails, open_after, came_back
        self.left, self.calls, self.secrets = {**NOTHING, "connections": []}, [], []

    def req(self, ctx, method, path, body=None, token=None, **_):
        self.calls.append(f"{method} {path}")
        if path in self.fails:
            return 500, {"message": f"{body} {token}"}, 1, []
        account = self.left["account"]
        if path == "/v1/auth/config":
            return 200, dict(self.config), 1, []
        if path == "/api/auth/sign-in/email":
            known = account and body == {k: account[k] for k in ("email", "password")}
            return (200, {"token": "session-of-the-person"}, 1, []) if known else (401, {}, 1, [])
        if not account or token != "session-of-the-person":
            return 401, {}, 1, []
        if path == "/v1/auth/me":
            return 200, {"orgId": self.left["organization"]}, 1, []
        if path.startswith("/v1/apps/connections"):
            if not self.left["granted"]:
                return 404, {}, 1, []
            if method == "DELETE":
                self.left["connections"].remove(path.rsplit("/", 1)[1])
            return 200, {"connections": [{"id": x} for x in self.left["connections"]]}, 1, []
        if path == "/api/auth/organization/delete" and body == {"organizationId": self.left["organization"]}:
            self.left["organization"] = None
        elif path == "/api/auth/delete-user" and body == {"password": account["password"]}:
            self.left["account"] = None
        else:
            return 400, {}, 1, []
        return 200, {}, 1, []

    def copy(self, ctx, standin, body, env=None, person=None, session=None):
        def dead(where):
            if self.dies == where:
                raise Fail("the copy of the control plane: no answer")
        if person:
            dead("before the account")
            if (env or {}).get("PT_SIGNUP_MODE") != "open" or env.get("PT_SIGNUP_DOMAIN_ALLOWLIST") != "":
                return {"status": 403}
            self.left.update(account=person, organization="org_new")
            self.secrets = [person["password"], "session-of-the-person"]
            dead("after the account")
            return {"status": 200}
        assert session == "session-of-the-person" and self.left["granted"] and not env
        self.left["connections"] = ["gc_1"]
        dead("after connecting")
        self.config["signupsOpen"] = self.config["signupsOpen"] or self.open_after
        return {"app": True, "came_back": self.came_back}

    def grant(self, ctx, key, org, body):
        if "grant" in self.fails and "unset" in body:
            raise Fail("PATCH /internal/admin/org-overrides/org_new -> 500")
        self.left["granted"] = "set" in body


def run(cp, url="http://api.invalid"):
    with patch.object(c, "_req", cp.req), patch.object(c, "with_copy", cp.copy), patch.object(c, "_grant", cp.grant), \
            patch.object(c, "_operator_key", lambda ctx: "operator"), patch.object(c, "apps_on", lambda ctx: contextlib.nullcontext()):
        return run_check(REGISTRY["apps.github_connect"], Target("local", url, "key"), "r1")


class GithubConnect(unittest.TestCase):
    def ends(self, cp, status, detail="", left=NOTHING):
        r = run(cp)
        self.assertEqual((r["status"], cp.left), (status, left))
        self.assertRegex(r["detail"], detail)
        for secret in cp.secrets:
            self.assertNotIn(secret, json.dumps(r))

    def test_it_runs_where_the_target_takes_no_sign_ups_or_any(self):
        for config in ({}, {"signupsOpen": True}):
            self.ends(ControlPlane(**config), "pass", "^$")

    def test_a_copy_that_dies_leaves_nothing(self):
        for where in ("before the account", "after the account", "after connecting"):
            self.ends(ControlPlane(dies=where), "fail", "^the copy of the control plane: no answer$")

    def test_an_answer_against_the_rule_fails_and_leaves_nothing(self):
        self.ends(ControlPlane(came_back=[["reader", 200, 1], *AS_RULED[1:]]), "fail", "^who came back")

    def test_what_could_not_be_taken_away_fails_the_check_and_the_rest_is_gone(self):
        gone = {**NOTHING, "connections": []}
        for path, left in (("/v1/apps/connections/gc_1", {"connections": ["gc_1"]}), ("grant", {"granted": True}),
                           ("/api/auth/organization/delete", {"organization": "org_new"})):
            self.ends(ControlPlane(fails=(path,)), "fail", "-> 500$", {**gone, **left})
        cp = ControlPlane(fails=("/api/auth/delete-user",))
        self.assertEqual((run(cp)["status"], cp.left["account"] is None, cp.left["organization"]), ("fail", False, None))

    def test_it_says_when_it_cannot_tell_whether_an_account_is_left(self):
        cp = ControlPlane(dies="after the account", fails=("/api/auth/sign-in/email",))
        self.assertRegex(run(cp)["detail"], "^an account may be left")

    def test_sign_ups_that_are_open_afterwards_fail_it(self):
        self.ends(ControlPlane(open_after=True), "fail", "signupsOpen False before this check, and says True")

    def test_nothing_is_made_on_production_or_while_sign_ups_are_paused(self):
        for cp, url, detail in ((ControlPlane(), "https://api.platinum.dev", "never on production"), (ControlPlane(signupsPaused=True), "http://api.invalid", "are paused")):
            r = run(cp, url)
            self.assertEqual((r["status"], [x for x in cp.calls if x != "GET /v1/auth/config"]), ("skip", []))
            self.assertRegex(r["detail"], detail)


if __name__ == "__main__":
    unittest.main()
