"""Local tests for checks_browsers.browsers_on; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers as c
import checks_mcp_browsers  # noqa: F401  registers mcp.browser_tools
from core import REGISTRY, Skip

READY = [{"name": "steel-browser-9ba1a6d6-54d2f983", "state": "ready"}]


def fake_ctx(on=False):
    """A target whose flag starts as `on`; PUTs to the flag flip it, as the admin config route does."""
    state = {"on": on}
    puts = []

    def req(method, path, body=None, **kw):
        if method == "PUT":
            puts.append(body["value"])
            old, state["on"] = state["on"], body["value"]
            return 200, {"ok": True, "old": old, "value": body["value"]}, 1
        if path.startswith("/v1/browsers"):
            return (200, {"rows": []}, 1) if state["on"] else (404, {"code": "not_found"}, 1)
        if path == "/v1/templates":
            return 200, READY, 1
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx, puts, state


class BrowsersOn(unittest.TestCase):
    def test_flag_flipping_checks_are_serial(self):
        self.assertTrue(REGISTRY["browsers.survive"].serial)
        self.assertTrue(REGISTRY["browsers.lifecycle"].serial)

    def test_lifecycle_off_without_operator_credential_asserts_off_contract(self):
        ctx, puts, _ = fake_ctx(on=False)
        with patch.object(c, "_operator_key", return_value=None):
            c.browsers_lifecycle(ctx)
        self.assertEqual(puts, [])
        ctx.metric.assert_called_with("browsers_enabled", False)

    def test_mcp_browser_tools_is_a_serial_correctness_check(self):
        spec = REGISTRY["mcp.browser_tools"]
        self.assertTrue(spec.serial)
        self.assertEqual(spec.kind, "correctness")

    def test_profiles_runs_under_browsers_on(self):
        self.assertTrue(REGISTRY["browsers.profiles"].serial)
        ctx, puts, state = fake_ctx(on=False)
        ran = []
        with patch.object(c, "_operator_key", return_value="op"), \
                patch.object(c, "_profiles", side_effect=lambda _: ran.append(state["on"])):
            REGISTRY["browsers.profiles"].fn(ctx)
        self.assertEqual(ran, [True])
        self.assertEqual(puts, [True, False])

    def test_off_without_operator_credential_skips_and_changes_nothing(self):
        ctx, puts, _ = fake_ctx(on=False)
        with patch.object(c, "_operator_key", return_value=None), self.assertRaises(Skip) as e:
            with c.browsers_on(ctx):
                self.fail("ran without browsers")
        self.assertIn("no operator credential", str(e.exception))
        self.assertEqual(puts, [])

    def test_off_with_credential_turns_on_and_restores_even_on_failure(self):
        ctx, puts, state = fake_ctx(on=False)
        with patch.object(c, "_operator_key", return_value="op"), self.assertRaises(RuntimeError):
            with c.browsers_on(ctx):
                self.assertTrue(state["on"])
                raise RuntimeError("check failed")
        self.assertEqual(puts, [True, False])
        self.assertFalse(state["on"])

    def test_already_on_is_left_alone(self):
        ctx, puts, state = fake_ctx(on=True)
        with patch.object(c, "_operator_key", return_value="op"):
            with c.browsers_on(ctx):
                pass
        self.assertEqual(puts, [])
        self.assertTrue(state["on"])


if __name__ == "__main__":
    unittest.main()
