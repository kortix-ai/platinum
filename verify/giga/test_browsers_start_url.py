"""The start_url and guarded-save checks are registered as serial browser checks (they may switch the
browsers flag) and their light check makes no browser."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers_start_url as s
from core import REGISTRY, Fail

NOBODY = "/v1/browsers/brw_00000000000000000000000000/save-profile"


def branch(method, path, body=None, **kw):
    """What this branch's API answers (api/browsers.ts CreateBody, api/browserProfiles.ts SaveBody)."""
    if path == "/v1/browsers":
        if body.get("idle_timeout_minutes") == -1:
            return 400, {"error": "idle_timeout_minutes: Too small: expected number to be >=0", "code": "bad_request"}, 1
        if not body["start_url"].startswith("http"):
            return 400, {"error": "start_url: must be an http or https URL", "code": "bad_request"}, 1
        return 400, {"error": "a browser with cdp_access \"restricted\" opens only the public web", "code": "bad_request"}, 1
    if path == NOBODY:
        ok = body.get("require_origins") == ["https://example.com"] or (body.get("min_cookies") or 0) >= 1 and "require_origins" not in body
        return (404, {"error": "profile not found", "code": "not_found"}, 1) if ok else (400, {"error": "bad guard", "code": "bad_request"}, 1)
    raise AssertionError(path)


def main(method, path, body=None, **kw):
    """main's API: every new key is unknown to the strict bodies."""
    key = "start_url" if path == "/v1/browsers" else next(k for k in body if k != "profile_id")
    return 400, {"error": f'body: Unrecognized key: "{key}"', "code": "bad_request"}, 1


def run(answers):
    ctx = Mock()
    ctx.req.side_effect = answers
    with patch.object(s, "browsers_on") as on:
        on.return_value.__enter__ = lambda _: None
        on.return_value.__exit__ = lambda _, *a: False
        s.browsers_start_url_contract(ctx)
        on.assert_called_once_with(ctx, template=False)
    return ctx


class StartUrlChecks(unittest.TestCase):
    def test_registered_serial_browser_checks(self):
        for cid, cost in (("browsers.start_url_contract", "light"), ("browsers.start_url_guarded_save", "heavy")):
            spec = REGISTRY[cid]
            self.assertTrue(spec.serial, cid)
            self.assertEqual(spec.cost, cost)
            self.assertEqual(spec.category, "browsers")

    def test_the_contract_passes_on_this_branchs_answers(self):
        ctx = run(branch)
        self.assertEqual(ctx.req.call_count, 8)

    def test_main_without_the_fields_fails(self):
        with self.assertRaises(Fail):
            run(main)

    def test_a_guard_the_body_does_not_take_fails(self):
        def no_guard(method, path, body=None, **kw):
            return main(method, path, body) if path == NOBODY else branch(method, path, body)
        with self.assertRaises(Fail) as e:
            run(no_guard)
        self.assertIn("the guard is taken", str(e.exception))


if __name__ == "__main__":
    unittest.main()
