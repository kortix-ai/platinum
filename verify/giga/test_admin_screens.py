"""Local oracle tests for checks_admin_screens; they do not replace the live check."""
import json
import unittest
from unittest.mock import Mock, patch

import checks_admin_screens as c
from core import Fail, REGISTRY, Skip

GOOD_TOPOLOGY = {
    "hosts": [{"id": "h1", "metadata": {"templatePresence": {"templates": [{"name": "d", "hasRootfs": True}]},
                                         "warmedTemplates": []}}],
    "templates": [{"id": "t1", "liveSbx": 1, "totalSbx": 3}],
}
GOOD_PAGE = {"rows": [{}], "total": 10000, "total_exact": False, "has_more": True}
GOOD_INFERENCE = {"capacity": {"node": "cp-1"}, "breakers": {"node": "cp-1"}}


def answers(topology=GOOD_TOPOLOGY, page=GOOD_PAGE, inference=GOOD_INFERENCE, anonymous=401):
    def http(ctx, method, path, key=None, **_):
        if key is False:
            return anonymous, {}, b""
        body = topology if path == c.TOPOLOGY else page if path == c.SANDBOXES else inference
        return 200, {}, json.dumps(body).encode()
    return http


class AdminScreenReads(unittest.TestCase):
    def run_check(self, **kw):
        ctx = Mock()
        with patch.object(c, "_admin_key", return_value="op-token"), patch.object(c, "_http", side_effect=answers(**kw)):
            c.admin_screen_reads(ctx)
        return ctx

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["admin.screen_reads"].kind, "correctness")
        self.assertEqual(REGISTRY["admin.screen_reads"].cost, "light")

    def test_the_current_contract_passes_and_records_timings(self):
        ctx = self.run_check()
        names = [call.args[0] for call in ctx.metric.call_args_list]
        self.assertEqual(names, ["topology_first_ms", "topology_second_ms", "topology_templates", "sandboxes_page_ms", "inference_ms"])

    def test_full_host_metadata_fails(self):
        heavy = {**GOOD_TOPOLOGY, "hosts": [{"id": "h1", "metadata": {"templatePresence": {}, "juicefsMetrics": {}}}]}
        with self.assertRaisesRegex(Fail, "juicefsMetrics"):
            self.run_check(topology=heavy)

    def test_presence_without_rootfs_fails(self):
        heavy = {**GOOD_TOPOLOGY, "hosts": [{"id": "h1", "metadata": {"templatePresence": {"templates": [{"name": "d", "hasRootfs": False}]}}}]}
        with self.assertRaisesRegex(Fail, "without a named rootfs"):
            self.run_check(topology=heavy)

    def test_unbounded_total_shape_fails(self):
        with self.assertRaisesRegex(Fail, "total_exact"):
            self.run_check(page={"rows": [], "total": 70701, "has_more": True})

    def test_anonymous_read_must_be_refused(self):
        with self.assertRaisesRegex(Fail, "anonymous"):
            self.run_check(anonymous=200)

    def test_no_operator_key_skips(self):
        with patch.object(c, "_admin_key", return_value=None), self.assertRaises(Skip):
            c.admin_screen_reads(Mock())


if __name__ == "__main__":
    unittest.main()
