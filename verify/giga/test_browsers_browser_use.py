"""Local oracle tests for checks_browsers_browser_use; they do not replace the live check."""
import contextlib
import unittest
from unittest.mock import Mock, patch

import checks_browsers_browser_use as c
from core import REGISTRY, Fail, Skip

REFUSED = ("raised RuntimeError: {'code': -32601, 'message': 'Network.getAllCookies is refused: this browser was "
           "created with restricted CDP'}")
GOOD = {"runs": [
    {"kind": "delete", "on_exit": "delete", "browser_id": "brw_a", "is_browser_use_browser": True, "title": "Example Domain",
     "errors": [], "status_after_exit": "deleted", "create_ms": 900, "agent_ms": 2100, "cdp_access": "full"},
    {"kind": "pause", "on_exit": "pause", "browser_id": "brw_b", "is_browser_use_browser": True, "title": "Example Domain",
     "errors": [], "status_after_exit": "paused", "status_after_cleanup": "deleted", "create_ms": 950, "agent_ms": 2000,
     "cdp_access": "full"},
    {"kind": "profile-save", "on_exit": "delete", "browser_id": "brw_c", "is_browser_use_browser": True,
     "title": "Example Domain", "errors": [], "status_after_exit": "deleted", "cdp_access": "restricted",
     "all_cookies": REFUSED, "cookie": "giga_bu=v12345"},
    {"kind": "profile-load", "on_exit": "delete", "browser_id": "brw_d", "is_browser_use_browser": True,
     "title": "Example Domain", "errors": [], "status_after_exit": "not_found", "cdp_access": "restricted",
     "all_cookies": REFUSED, "cookie": "giga_bu=v12345"},
], "profile": {"id": "bpf_a", "saved": True, "cookie_count_after_save": 1, "cookie_read_back": True, "deleted": True}}


def _with(kind, **kw):
    return {**GOOD, "runs": [{**x, **kw} if x["kind"] == kind else x for x in GOOD["runs"]]}


def _profile(**kw):
    return {**GOOD, "profile": {**GOOD["profile"], **kw}}


class BrowserUseAdapter(unittest.TestCase):
    def test_registered_as_heavy_serial_browsers_correctness(self):
        spec = REGISTRY["browsers.browser_use_adapter"]
        self.assertEqual((spec.kind, spec.cost, spec.category), ("correctness", "heavy", "browsers"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED brw_a sbx_a\nCREATED brw_b -\nRESULT {"runs": []}\n'
        self.assertEqual(c.parse_flow(out), ([("brw_a", "sbx_a"), ("brw_b", "-")], {"runs": []}))
        self.assertEqual(c.parse_flow("CREATED brw_a sbx_a\nTraceback ...\n"), ([("brw_a", "sbx_a")], None))
        self.assertEqual(c.parse_profiles("CREATED brw_a sbx_a\nPROFILE bpf_a\nPROFILE\nRESULT {}\n"), ["bpf_a"])

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD, "Platinum browser brw_a: https://dev.example/dashboard#browsers\n"), [])
        self.assertEqual(c.flow_errors(_with("delete", status_after_exit="not_found"), ""), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "browser_use.Browser": _with("delete", is_browser_use_browser=False),
            "delivered": _with("pause", title="about:blank"),
            "after the exit the API shows 'running'": _with("delete", status_after_exit="running"),
            "want paused": _with("pause", status_after_exit="deleted"),
            "not deleted at the end": _with("pause", status_after_cleanup="paused"),
            "pause: no run": {**GOOD, "runs": [x for x in GOOD["runs"] if x["kind"] != "pause"]},
            "profile-load: no run": {**GOOD, "runs": GOOD["runs"][:3]},
            "profile-save: a browser from a saved profile was created with cdp_access 'full'": _with("profile-save", cdp_access="full"),
            "profile-load: cdp('Network.getAllCookies') was not refused": _with("profile-load", all_cookies="answered 3 cookies"),
            "profile-save: cdp('Network.getAllCookies') was not refused": _with(
                "profile-save", all_cookies="raised NameError: name 'cdp' is not defined"),
            "profile-save: after the exit the API shows 'running'": _with("profile-save", status_after_exit="running"),
            "without the run's cookies": _profile(cookie_count_after_save=0),
            "did not read back the cookie": _profile(cookie_read_back=False),
            "saved profile was not deleted": _profile(deleted=False),
        }
        for word, r in cases.items():
            errs = c.flow_errors(r, "")
            self.assertEqual(len(errs), 1, (word, errs))
            self.assertIn(word, errs[0])

    def test_only_the_restricted_filters_own_refusal_counts(self):
        self.assertTrue(c.filter_refused(REFUSED))
        self.assertTrue(c.filter_refused("raised RuntimeError: Network.getAllCookies is refused: restricted CDP"))
        self.assertTrue(c.filter_refused("raised RuntimeError: CDP error -32601"))
        for other in ("raised NameError: name 'cdp' is not defined", "raised RuntimeError: cdp_disconnected",
                      "raised RuntimeError: Network.getAllCookies timed out after 15s waiting for the daemon",
                      "raised RuntimeError: Network.getAllCookies is refused while this page navigates",
                      "refused: anything", "answered 3 cookies", "", None):
            self.assertFalse(c.filter_refused(other), other)
            self.assertEqual(len(c.flow_errors(_with("profile-load", all_cookies=other), "")), 1, other)

    def test_a_cdp_url_in_the_output_fails(self):
        out = "connecting wss://3000-sbx_a.dev.example/?t=abcdef0123456789\n"
        self.assertIn("CDP URL", c.flow_errors(GOOD, out)[0])
        self.assertEqual(c.flow_errors(GOOD, "goto_url('https://example.com/?q=1')\n"), [])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "browser_use_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.browsers_browser_use_adapter(Mock())

    def test_a_crashed_flow_fails_and_its_browsers_and_profile_are_cleaned_up(self):
        ctx = Mock()
        ctx.req.return_value = (200, {}, {})
        done = Mock(returncode=1, stdout="CREATED brw_a sbx_a\nPROFILE bpf_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "browser_use_python", return_value=__file__), \
                patch.object(c, "browsers_on", return_value=contextlib.nullcontext()), \
                patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.browsers_browser_use_adapter(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")
        self.assertEqual([call.args for call in ctx.req.call_args_list],
                         [("DELETE", "/v1/browsers/brw_a"), ("DELETE", "/v1/browsers/profiles/bpf_a")])

    def test_a_failure_message_never_carries_a_cdp_token(self):
        ctx = Mock()
        done = Mock(returncode=1, stdout="", stderr="RuntimeError: could not connect wss://h/?t=secret0123456789\n")
        with patch.object(c, "browser_use_python", return_value=__file__), \
                patch.object(c, "browsers_on", return_value=contextlib.nullcontext()), \
                patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaises(Fail) as e:
                c.browsers_browser_use_adapter(ctx)
        self.assertNotIn("secret0123456789", str(e.exception))


if __name__ == "__main__":
    unittest.main()
