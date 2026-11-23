"""Local tests for checks_runners.runners_switch; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_runners as c
from core import REGISTRY, Fail, Skip


def fake_ctx(on=True, secret=False, honour=True):
    """A target whose runners.enabled starts as `on`; PUTs flip it when `honour` (a build without the switch does not)."""
    state = {"on": on}
    puts = []

    def req(method, path, body=None, **kw):
        if method == "PUT":
            puts.append(body["value"])
            if not honour:
                return 400, {"error": "unknown config key"}, 1
            old, state["on"] = state["on"], body["value"]
            return 200, {"ok": True, "old": old, "value": body["value"]}, 1
        if path == "/v1/auth/me":
            return 200, {"features": {"runnersEnabled": state["on"]}}, 1
        if path == "/v1/runners/webhook/github":
            if secret:
                return 401, {"code": "bad_signature"}, 1
            return (503, {"code": "runners_unconfigured"}, 1) if state["on"] else (200, {"ok": True, "ignored": "runners are switched off"}, 1)
        if path.startswith("/v1/runners"):
            return (200, {"labels": []}, 1) if state["on"] else (404, {"code": "not_found"}, 1)
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx, puts, state


class RunnersSwitch(unittest.TestCase):
    def test_flipping_check_is_serial(self):
        self.assertTrue(REGISTRY["runners.switch"].serial)

    def test_found_off_asserts_the_off_contract_and_changes_nothing(self):
        for secret in (False, True):
            ctx, puts, _ = fake_ctx(on=False, secret=secret)
            c.runners_switch(ctx)
            self.assertEqual(puts, [])
            ctx.metric.assert_called_with("runners_switched_on", False)

    def test_on_without_operator_credential_skips(self):
        ctx, puts, _ = fake_ctx(on=True)
        with patch.object(c, "_operator_key", return_value=None):
            self.assertRaises(Skip, c.runners_switch, ctx)
        self.assertEqual(puts, [])

    def test_on_with_credential_switches_off_and_back(self):
        ctx, puts, state = fake_ctx(on=True)
        with patch.object(c, "_operator_key", return_value="op"):
            c.runners_switch(ctx)
        self.assertEqual(puts, [False, True])
        self.assertTrue(state["on"])

    def test_a_build_without_the_switch_fails(self):
        ctx, _, _ = fake_ctx(on=True, honour=False)
        with patch.object(c, "_operator_key", return_value="op"):
            self.assertRaises(Fail, c.runners_switch, ctx)

    def test_dashboard_gate_agrees_when_off(self):
        ctx, _, _ = fake_ctx(on=False)
        c.runners_dashboard_gate(ctx)
        ctx.metric.assert_called_with("runners_enabled", False)


if __name__ == "__main__":
    unittest.main()
