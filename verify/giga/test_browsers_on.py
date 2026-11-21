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


class CreatePhases(unittest.TestCase):
    # A cold create measured on prod 2026-11-21: row 0.42 s after the call, guest kernel
    # 0.18 s after the row, 201 5.18 s after the kernel.
    def test_cold_create_splits_into_boot_and_startup(self):
        row = c._iso_s("2026-11-21T11:00:00.420Z")
        ph = c.create_phases(sent=row - 0.42, answered=row + 0.18 + 5.18, row_created=row,
                             guest_now=row + 0.18 + 6.0, guest_uptime=6.0)
        self.assertFalse(ph["warm"])
        self.assertAlmostEqual(ph["to_sandbox_row"], 420, delta=1)
        self.assertAlmostEqual(ph["sandbox_row_to_guest_boot"], 180, delta=1)
        self.assertAlmostEqual(ph["guest_boot_to_answer"], 5180, delta=1)

    def test_restored_guest_is_older_than_its_row(self):
        row = 1_795_000_000.0
        ph = c.create_phases(sent=row - 0.4, answered=row + 1.2, row_created=row,
                             guest_now=row + 2.0, guest_uptime=900.0)
        self.assertTrue(ph["warm"])
        self.assertNotIn("guest_boot_to_answer", ph)
        self.assertAlmostEqual(ph["sandbox_row_to_answer"], 1200, delta=1)


class WaitWarm(unittest.TestCase):
    def test_waits_for_the_current_template_then_for_a_restored_create(self):
        row = c._iso_s("2026-11-17T08:26:40Z")
        calls, states, uptimes = [], iter(["building", "ready"]), iter(["5.0", "900.0"])

        def req(method, path, body=None, **kw):
            calls.append((method, path))
            if path == "/v1/browsers/template":
                return 200, {"name": "steel-browser-x", "state": next(states)}, 1
            if method == "POST" and path == "/v1/browsers":
                return 201, {"id": f"brw_{len(calls)}", "sandbox_id": "sbx_1"}, 1
            if path == "/v1/sandboxes/sbx_1":
                return 200, {"createdAt": "2026-11-17T08:26:40Z"}, 1
            if method == "DELETE":
                return 200, {"status": "deleted"}, 1
            raise AssertionError(path)
        ctx = Mock()
        ctx.req.side_effect = req
        ctx.exec.side_effect = lambda sid, cmd, **kw: (f"{row + 6.0} {next(uptimes)}", 0, None)
        with patch.object(c, "_operator_key", return_value="op"), patch.object(c.time, "sleep"):
            c._wait_warm(ctx)
        self.assertEqual(sum(1 for m, p in calls if m == "POST" and p == "/v1/browsers"), 2)
        self.assertEqual(sum(1 for m, _ in calls if m == "DELETE"), 2)
        ctx.metric.assert_called_with("browser_warm_after_creates", 2)

    def test_without_operator_credential_waits_for_nothing(self):
        ctx = Mock()
        with patch.object(c, "_operator_key", return_value=None):
            c._wait_warm(ctx)
        ctx.req.assert_not_called()


if __name__ == "__main__":
    unittest.main()
