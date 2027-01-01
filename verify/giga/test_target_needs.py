"""Check.needs: a check Skips on a target whose configuration lacks what it needs (a fleet, the compat
layer, a user-scoped owner token), decided before the check sends anything; on a target that has the
capability the same answer is still a failure. Real loopback HTTP, no network."""
import http.server
import json
import threading
import unittest

import checks_deep_account  # noqa: F401 — registers the checks under test
import checks_deep_compat  # noqa: F401
import checks_deep_template  # noqa: F401
import checks_deep_volumes  # noqa: F401
import checks_template  # noqa: F401
import core
from core import REGISTRY, Target

NO_HOST = {"error": "no volume-capable host matches this control plane's object storage configuration; retry shortly",
           "code": "unavailable", "retry_after": 5}
FLEET_CHECKS = ["volume.deep.crud_contract_quota_errors", "volume.deep.files_api_matrix",
                "volume.deep.listing_carries_mode_owner", "volume.deep.durability_fsync_setting",
                "volume.deep.single_write_cap_413", "volume.deep.history_tags_restore_fork",
                "template.catalogue_lists_target_template", "template.deep.contract_and_errors"]
USER_CHECKS = ["auth.identity_and_org_reads", "account.platform_reads", "auth.profile_avatar_roundtrip",
               "auth.org_member_invite_guards", "secrets.lifecycle_never_reveals_value", "billing.reads_consistent",
               "billing.limits_roundtrip", "audit.records_account_actions", "errors.account_routes_machine_codes"]


class _Handler(http.server.BaseHTTPRequestHandler):
    """A control plane with no hosts and no compat layer, whose key is org-scoped (as staging answers)."""
    seen: list = []

    def _answer(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n:
            self.rfile.read(n)
        path = self.path.split("?")[0]
        _Handler.seen.append(f"{self.command} {path}")
        if path == "/v1/me":
            code, out = 200, {"orgId": "org_01GIGA", "role": "org"}
        elif path == "/v1/templates":
            code, out = 200, []
        elif path == "/v1/volumes" and self.command == "POST":
            code, out = 503, NO_HOST
        elif path == "/v1/volumes":
            code, out = 200, {"volumes": []}
        else:
            code, out = 404, {"error": "no such route", "code": "not_found"}
        body = json.dumps(out).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

    def log_message(self, *a):
        pass


class _Loopback(unittest.TestCase):
    def setUp(self):
        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        _Handler.seen = []
        pause = core.request_pause
        core.request_pause = lambda ctx, s, **kw: None   # no real sleeping in a unit test
        self.addCleanup(lambda: setattr(core, "request_pause", pause))

    def target(self, name="staging", budget=4, **meta):
        return Target(name=name, api=f"http://127.0.0.1:{self.srv.server_address[1]}", key="not-a-credential",
                      budget_sandboxes=budget, meta=meta)

    def run_check(self, cid, target):
        return core.run_check(REGISTRY[cid], target, "run")


class FleetTests(_Loopback):
    def test_a_target_with_no_fleet_skips_volume_and_template_checks_before_any_request(self):
        t = self.target(budget=0, fleet="none: staging is a control plane with no hosts")
        for cid in FLEET_CHECKS:
            r = self.run_check(cid, t)
            self.assertEqual(r["status"], "skip", cid)
            self.assertEqual(r["detail"], "needs a fleet; staging has no hosts (budget_sandboxes 0; "
                                          "none: staging is a control plane with no hosts)", cid)
        self.assertEqual(_Handler.seen, [])

    def test_a_fleet_target_answering_no_volume_capable_host_still_fails(self):
        r = self.run_check("volume.deep.files_api_matrix", self.target(name="lane"))
        self.assertEqual(r["status"], "fail")
        self.assertIn("no volume-capable host", r["detail"])
        self.assertEqual(_Handler.seen.count("POST /v1/volumes"), 6)   # retried as before, then failed

    def test_a_fleet_target_with_an_empty_catalogue_still_fails(self):
        for cid in ("template.catalogue_lists_target_template", "template.deep.contract_and_errors"):
            r = self.run_check(cid, self.target(name="prod"))
            self.assertEqual(r["status"], "fail", cid)


class TokenScopeTests(_Loopback):
    def test_an_org_scoped_target_skips_the_user_scoped_checks_before_any_request(self):
        t = self.target(budget=0, token_scope="org")
        for cid in USER_CHECKS:
            r = self.run_check(cid, t)
            self.assertEqual(r["status"], "skip", cid)
            self.assertEqual(r["detail"], "needs a user-scoped owner token; this target's key is org-scoped", cid)
        self.assertEqual(_Handler.seen, [])

    def test_a_user_scoped_target_whose_me_lacks_user_id_still_fails(self):
        t = self.target(name="lane")   # no token_scope: the key is a user's, as on the lane, dev and prod
        for cid in ("auth.identity_and_org_reads", "account.platform_reads"):
            r = self.run_check(cid, t)
            self.assertEqual(r["status"], "fail", cid)
            self.assertIn("/v1/me lacks userId", r["detail"])
        r = self.run_check("auth.profile_avatar_roundtrip", t)
        self.assertIn(r["status"], ("fail", "error"))
        self.assertIn("userId", r["detail"])

    def test_a_target_that_only_lacks_a_fleet_still_runs_the_user_scoped_checks(self):
        r = self.run_check("auth.identity_and_org_reads", self.target(budget=0))
        self.assertEqual(r["status"], "fail")


class CompatTests(_Loopback):
    def test_a_target_declaring_compat_off_skips_compat_errors_before_any_request(self):
        r = self.run_check("compat.errors", self.target(budget=0, compat=False))
        self.assertEqual(r["status"], "skip")
        self.assertEqual(r["detail"], "needs the compat layer; staging declares it off (meta.compat false)")
        self.assertEqual(_Handler.seen, [])

    def test_compat_errors_still_fails_on_404s_where_compat_is_not_declared_off(self):
        r = self.run_check("compat.errors", self.target(name="lane"))
        self.assertEqual(r["status"], "fail")
        self.assertIn("error-contract breaks", r["detail"])


class DeclarationTests(unittest.TestCase):
    def test_an_unknown_need_is_refused_when_the_check_is_declared(self):
        with self.assertRaises(ValueError):
            core.check("giga.test.unknown_need", "meta", needs=("hosts",))
        self.assertNotIn("giga.test.unknown_need", REGISTRY)

    def test_the_checks_staging_failed_on_declare_their_needs(self):
        for cid in FLEET_CHECKS:
            self.assertIn("fleet", REGISTRY[cid].needs, cid)
        for cid in USER_CHECKS:
            self.assertIn("user_token", REGISTRY[cid].needs, cid)
        self.assertIn("compat", REGISTRY["compat.errors"].needs)

    def test_a_target_lacks_nothing_by_default(self):
        t = Target(name="dev", api="http://127.0.0.1:9", key="not-a-credential", budget_sandboxes=60)
        self.assertIsNone(t.lacks(core.NEEDS))


if __name__ == "__main__":
    unittest.main()
