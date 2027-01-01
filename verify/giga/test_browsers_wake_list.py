"""Local oracle tests for checks_browsers_wake_list against a fake API; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers_wake_list as c
from core import Fail, REGISTRY, Skip


class FakeApi:
    """POST/DELETE /v1/browsers as apps/api answers them, in memory."""

    def __init__(self, proxy_offered=True, fail_at=None, template_building=False):
        self.proxy_offered, self.fail_at, self.template_building = proxy_offered, fail_at, template_building
        self.creates, self.deleted = [], []

    def __call__(self, method, path, body=None, **kw):
        if path.startswith("/v1/browsers") and method == "GET":
            return 200, {"rows": []}, 1
        if path == "/v1/templates":
            return 200, [{"name": "steel-browser-x", "state": "ready"}], 1
        if method == "POST" and path == "/v1/browsers":
            if self.template_building:
                return 503, {"code": "browser_template_unavailable"}, 1
            if "proxy" in body and not self.proxy_offered:
                return 403, {"code": "residential_proxy_unavailable"}, 1
            self.creates.append(dict(body))
            n = len(self.creates)
            if self.fail_at == n:
                return 500, {"code": "internal"}, 1
            return 201, {"id": f"brw_{n}", "sandbox_id": f"sbx_{n}", "status": "running",
                         "cdp_url": f"wss://brw-{n}.example/cdp?t=x"}, 1
        if method == "DELETE":
            self.deleted.append(path.rsplit("/", 1)[1])
            return 200, {"ok": True}, 1
        raise AssertionError((method, path))


def run(api, product="Chrome/131.0"):
    ctx = Mock()
    ctx.req.side_effect = api
    with patch.object(c, "_resolves", return_value=True), \
            patch.object(c, "_cdp_version", return_value=product), \
            patch("checks_browsers._operator_key", return_value=None):
        c.browsers_restore_wake_list(ctx)
    return ctx


class RestoreWakeList(unittest.TestCase):
    def test_registered_as_a_serial_heavy_correctness_check(self):
        spec = REGISTRY["browsers.restore_wake_list"]
        self.assertEqual((spec.kind, spec.cost, spec.serial), ("correctness", "heavy", True))

    def test_three_managed_proxy_creates_in_a_row_each_answer_cdp_and_are_deleted(self):
        api = FakeApi()
        ctx = run(api)
        self.assertEqual(len(api.creates), c.WAKE_LIST_CREATES)
        self.assertTrue(all(b.get("proxy") == {"type": "managed", "country": "US"} for b in api.creates))
        self.assertEqual(api.deleted, ["brw_1", "brw_2", "brw_3"])
        timed = [call.args[0] for call in ctx.time.call_args_list]
        self.assertEqual(timed, ["wake_list_create_1", "wake_list_cdp_first_answer_1", "wake_list_create_2",
                                 "wake_list_cdp_first_answer_2", "wake_list_create_3", "wake_list_cdp_first_answer_3"])
        ctx.metric.assert_called_with("wake_list_proxy", True)

    def test_a_target_without_the_managed_proxy_creates_bare_and_says_so(self):
        api = FakeApi(proxy_offered=False)
        ctx = run(api)
        self.assertEqual(len(api.creates), c.WAKE_LIST_CREATES)
        self.assertTrue(all("proxy" not in b for b in api.creates))
        ctx.metric.assert_called_with("wake_list_proxy", False)
        self.assertIn("residential_proxy_unavailable", ctx.note.call_args_list[0].args[0])

    def test_a_restore_that_fails_fails_the_check_and_leaves_nothing_running(self):
        api = FakeApi(fail_at=2)
        with self.assertRaises(Fail) as e:
            run(api)
        self.assertIn("create 2 of 3", str(e.exception))
        self.assertEqual(api.deleted, ["brw_1"])

    def test_a_cdp_endpoint_that_is_not_chromium_fails(self):
        api = FakeApi()
        with self.assertRaises(Fail):
            run(api, product="nginx")
        self.assertEqual(api.deleted, ["brw_1"], "the browser that failed is still deleted")

    def test_a_template_still_building_skips(self):
        with self.assertRaises(Skip):
            run(FakeApi(template_building=True))


if __name__ == "__main__":
    unittest.main()
