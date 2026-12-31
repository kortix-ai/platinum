"""The recovery eval must never replace a real operator grant."""
import os
import tempfile
import unittest
from types import SimpleNamespace

from checks_volume_stored_budget import _exact_grant
from core import Fail, Skip


class ExistingGrant(unittest.TestCase):
    def test_existing_grant_skips_without_any_mutation(self):
        calls = []
        class Ctx:
            t = SimpleNamespace(name="local", api="http://127.0.0.1:3088", meta={"stored_budget_isolated_org": "org_owned"})
            def req(self, method, path, body=None):
                calls.append((method, path))
                if path == "/v1/me":
                    return 200, {"role": "admin", "orgId": "org_owned"}, 0
                if path.endswith("/volume-limits"):
                    return 200, {"override": {}, "effective": {}}, 0
                if path == "/internal/admin/config.json":
                    return 200, {"config": [{"key": "limits.org_overrides", "value": {"org_owned": {
                        "volStoredBudget": {"volumeId": "vol_01KZE200000000000000000010", "bytes": 8589934592}
                    }}}]}, 0
                raise AssertionError("unexpected request")
        with self.assertRaisesRegex(Skip, "already exists"):
            _exact_grant(Ctx())
        self.assertTrue(all(method == "GET" for method, _ in calls))

    def test_shared_org_with_stale_readback_never_reaches_mutation(self):
        for api, meta in (("https://api-dev.platinum.dev", {}),
                          ("http://127.0.0.1:3088", {}),
                          ("http://127.0.0.1:3088", {"stored_budget_isolated_org": "org_other"})):
            with self.subTest(api=api, meta=meta):
                calls = []
                class Ctx:
                    t = SimpleNamespace(name="local", api=api, meta=meta)
                    def req(self, method, path, body=None):
                        calls.append((method, path))
                        if path == "/v1/me":
                            return 200, {"role": "admin", "orgId": "org_owned"}, 0
                        # An empty stale cache cannot authorize a shared-org test.
                        if path == "/internal/admin/config.json":
                            return 200, {"config": []}, 0
                        raise AssertionError("unexpected request")
                with self.assertRaises(Skip):
                    _exact_grant(Ctx())
                self.assertTrue(all(path == "/v1/me" and method == "GET" for method, path in calls))


LANE = "http://78.232.61.154:3000"
OWNED = "org_owned"
GIB = 1024 ** 3


def _token_file(test):
    fd, path = tempfile.mkstemp()
    os.write(fd, b"operator-token\n")
    os.close(fd)
    test.addCleanup(os.unlink, path)
    return path


class IsolatedTarget(unittest.TestCase):
    """Off a local stack: only a disposable target that names the org and holds an operator token."""

    def test_platinum_dev_environments_never_reach_a_request(self):
        token = _token_file(self)
        for api in ("https://api-dev.platinum.dev", "https://api-staging.platinum.dev",
                    "https://us-east.api.platinum.dev", "https://api-dev.platinum.dev.", "https://api.platinum.dev"):
            with self.subTest(api=api):
                calls = []
                class Ctx:
                    t = SimpleNamespace(name="dev", api=api, meta={"stored_budget_isolated_org": OWNED, "admin_key_file": token})
                    def req(self, *a, **k):
                        calls.append(a)
                        raise AssertionError("no request may be sent")
                with self.assertRaises(Skip):
                    _exact_grant(Ctx())
                self.assertEqual(calls, [])

    def test_lane_without_operator_token_never_reaches_a_request(self):
        for meta in ({"stored_budget_isolated_org": OWNED},
                     {"stored_budget_isolated_org": OWNED, "admin_key_file": "/nonexistent/admin.token"}):
            with self.subTest(meta=meta):
                class Ctx:
                    t = SimpleNamespace(name="lane", api=LANE, meta=meta)
                    def req(self, *a, **k):
                        raise AssertionError("no request may be sent")
                with self.assertRaisesRegex(Skip, "operator token"):
                    _exact_grant(Ctx())

    def test_lane_org_key_is_not_a_platform_admin_but_the_operator_token_reads_the_grants(self):
        token = _token_file(self)
        calls = []
        class Ctx:
            t = SimpleNamespace(name="lane", api=LANE, meta={"stored_budget_isolated_org": OWNED, "admin_key_file": token})
            def req(self, method, path, body=None, headers=None):
                calls.append((method, path, (headers or {}).get("Authorization")))
                if path == "/v1/me":
                    return 200, {"role": "org", "orgId": OWNED}, 0
                if path.endswith("/volume-limits"):
                    return 200, {"override": {}, "effective": {}}, 0
                if path == "/internal/admin/config.json":
                    return 200, {"config": [{"key": "limits.org_overrides", "value": {OWNED: {
                        "volStoredBudget": {"volumeId": "vol_01KZE200000000000000000010", "bytes": 8 * GIB}}}}]}, 0
                raise AssertionError("unexpected request")
        with self.assertRaisesRegex(Skip, "already exists"):
            _exact_grant(Ctx())
        self.assertEqual(calls[0], ("GET", "/v1/me", None))
        self.assertTrue(all(m == "GET" for m, _, _ in calls))
        self.assertTrue(all(auth == "Bearer operator-token" for _, p, auth in calls if p.startswith("/internal/admin/")))

    def test_lane_grant_reads_back_and_resets_with_the_operator_token(self):
        token = _token_file(self)
        calls = []
        state = {"grant": None, "volumes": {}}
        class Ctx:
            t = SimpleNamespace(name="lane", api=LANE, meta={"stored_budget_isolated_org": OWNED, "admin_key_file": token})
            metrics = {}
            def metric(self, k, v):
                self.metrics[k] = v
            def req(self, method, path, body=None, headers=None):
                auth = (headers or {}).get("Authorization")
                calls.append((method, path, auth))
                if path.startswith("/internal/admin/") and auth != "Bearer operator-token":
                    return 401, {}, 0
                if path == "/v1/me":
                    return 200, {"role": "org", "orgId": OWNED}, 0
                if path.endswith("/volume-limits"):
                    return 200, {"override": {}, "effective": {"volMaxCount": 50}}, 0
                if path == "/internal/admin/config.json":
                    return 200, {"config": [{"key": "limits.org_overrides", "value": {OWNED: {"volV1": True}}}]}, 0
                if method == "POST" and path == "/v1/volumes":
                    vid = f"vol_{len(state['volumes'])}"
                    state["volumes"][vid] = True
                    return 201, {"id": vid}, 0
                if method == "GET" and path.startswith("/v1/volumes/"):
                    vid = path.rsplit("/", 1)[1]
                    cap = state["grant"][1] if state["grant"] and state["grant"][0] == vid else 4 * GIB
                    return 200, {"id": vid, "type": "block", "size_limit_bytes": GIB, "retention": None,
                                 "head_commit_id": None, "logical_bytes": 0, "unique_bytes": 0,
                                 "limits": {"stored_bytes": cap}}, 0
                if method == "PATCH" and path == f"/internal/admin/org-overrides/{OWNED}":
                    if "set" in body:
                        g = body["set"]["volStoredBudget"]
                        state["grant"] = (g["volumeId"], g["bytes"])
                    else:
                        state["grant"] = None
                    return 200, {}, 0
                if method == "DELETE" and path.startswith("/v1/volumes/"):
                    state["volumes"].pop(path.rsplit("/", 1)[1], None)
                    return 204, None, 0
                raise AssertionError(f"unexpected request {method} {path}")
        ctx = Ctx()
        _exact_grant(ctx)
        self.assertEqual(ctx.metrics, {"cap_before_bytes": 4 * GIB, "cap_granted_bytes": 8 * GIB, "cap_restored_bytes": 4 * GIB})
        self.assertIsNone(state["grant"])
        self.assertEqual(state["volumes"], {})
        patches = [c for c in calls if c[0] == "PATCH"]
        self.assertEqual(len(patches), 2)
        self.assertTrue(all(auth == "Bearer operator-token" for _, _, auth in patches))
        self.assertTrue(all(auth is None for m, p, auth in calls if p.startswith("/v1/")))


class LaneFake:
    """A lane-like API: an org key in OWNED, an operator token for /internal/admin, one grant per org."""

    def __init__(self, token, grant_reply=200, unset_reply=200, delete_reply=204):
        self.t = SimpleNamespace(name="lane", api=LANE, meta={"stored_budget_isolated_org": OWNED, "admin_key_file": token})
        self.grant, self.volumes, self.calls, self.metrics = None, {}, [], {}
        self.grant_reply, self.unset_reply, self.delete_reply = grant_reply, unset_reply, delete_reply

    def metric(self, k, v):
        self.metrics[k] = v

    def req(self, method, path, body=None, headers=None):
        self.calls.append((method, path))
        if path == "/v1/me":
            return 200, {"role": "org", "orgId": OWNED}, 0
        if path.endswith("/volume-limits"):
            return 200, {"override": {}, "effective": {}}, 0
        if path == "/internal/admin/config.json":
            return 200, {"config": [{"key": "limits.org_overrides", "value": {}}]}, 0
        if method == "POST":
            vid = f"vol_{len(self.volumes)}"
            self.volumes[vid] = True
            return 201, {"id": vid}, 0
        if method == "GET":
            vid = path.rsplit("/", 1)[1]
            cap = self.grant[1] if self.grant and self.grant[0] == vid else 4 * GIB
            return 200, {"id": vid, "limits": {"stored_bytes": cap}}, 0
        if method == "PATCH" and "set" in body:
            g = body["set"]["volStoredBudget"]
            self.grant = (g["volumeId"], g["bytes"])   # stored, whatever the reply says
            return self.grant_reply, {}, 0
        if method == "PATCH":
            if self.unset_reply == 200:
                self.grant = None
            return self.unset_reply, {}, 0
        if method == "DELETE":
            if self.delete_reply == 204:
                self.volumes.pop(path.rsplit("/", 1)[1], None)
            return self.delete_reply, None, 0
        raise AssertionError(f"unexpected request {method} {path}")


class Cleanup(unittest.TestCase):
    def test_a_grant_stored_with_a_lost_reply_is_still_unset(self):
        for reply in (0, 400):
            with self.subTest(reply=reply):
                api = LaneFake(_token_file(self), grant_reply=reply)
                with self.assertRaisesRegex(Fail, f"grant -> {reply}"):
                    _exact_grant(api)
                self.assertIsNone(api.grant, "the stored grant must not outlive the run")
                self.assertEqual(api.volumes, {})

    def test_a_failed_unset_still_deletes_the_owned_volumes(self):
        api = LaneFake(_token_file(self), unset_reply=500)
        with self.assertRaisesRegex(Fail, "reset -> 500|could not reset"):
            _exact_grant(api)
        self.assertEqual(api.volumes, {})
        self.assertEqual(sum(1 for m, _ in api.calls if m == "DELETE"), 2)


if __name__ == "__main__":
    unittest.main()
