"""Local oracle tests for checks_browsers_browser_use; they do not replace the live check."""
import contextlib
import unittest
from unittest.mock import Mock, patch

import checks_browsers_browser_use as c
from core import REGISTRY, Fail, Skip

GOOD = {"runs": [
    {"on_exit": "delete", "browser_id": "brw_a", "is_browser_use_browser": True, "title": "Example Domain",
     "errors": [], "status_after_exit": "deleted", "create_ms": 900, "agent_ms": 2100},
    {"on_exit": "pause", "browser_id": "brw_b", "is_browser_use_browser": True, "title": "Example Domain",
     "errors": [], "status_after_exit": "paused", "status_after_cleanup": "deleted", "create_ms": 950, "agent_ms": 2000},
]}


def _with(on_exit, **kw):
    return {"runs": [{**x, **kw} if x["on_exit"] == on_exit else x for x in GOOD["runs"]]}


class BrowserUseAdapter(unittest.TestCase):
    def test_registered_as_heavy_serial_browsers_correctness(self):
        spec = REGISTRY["browsers.browser_use_adapter"]
        self.assertEqual((spec.kind, spec.cost, spec.category), ("correctness", "heavy", "browsers"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED brw_a sbx_a\nCREATED brw_b -\nRESULT {"runs": []}\n'
        self.assertEqual(c.parse_flow(out), ([("brw_a", "sbx_a"), ("brw_b", "-")], {"runs": []}))
        self.assertEqual(c.parse_flow("CREATED brw_a sbx_a\nTraceback ...\n"), ([("brw_a", "sbx_a")], None))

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
            "on_exit=pause: no run": {"runs": GOOD["runs"][:1]},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r, "")
            self.assertEqual(len(errs), 1, (word, errs))
            self.assertIn(word, errs[0])

    def test_a_cdp_url_in_the_output_fails(self):
        out = "connecting wss://3000-sbx_a.dev.example/?t=abcdef0123456789\n"
        self.assertIn("CDP URL", c.flow_errors(GOOD, out)[0])
        self.assertEqual(c.flow_errors(GOOD, "goto_url('https://example.com/?q=1')\n"), [])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "browser_use_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.browsers_browser_use_adapter(Mock())

    def test_a_crashed_flow_fails_and_its_browsers_are_cleaned_up(self):
        ctx = Mock()
        ctx.req.return_value = (200, {}, {})
        done = Mock(returncode=1, stdout="CREATED brw_a sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "browser_use_python", return_value=__file__), \
                patch.object(c, "browsers_on", return_value=contextlib.nullcontext()), \
                patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.browsers_browser_use_adapter(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")
        ctx.req.assert_called_once_with("DELETE", "/v1/browsers/brw_a", timeout=120, retry_503=False)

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
