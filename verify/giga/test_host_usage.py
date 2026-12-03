"""Local oracle tests for checks_host_usage; they do not replace the live check."""
import copy
import json
import unittest
from unittest.mock import Mock, patch

import checks_host_usage as c
from core import Fail, REGISTRY, Skip

HOST = {"host_id": "h1", "region": "eu-west", "pool": "general", "ram_physical_mb": 393216, "ram_sold_mb": 400000,
        "vm_used_mb": 120000, "vm_declared_mb": 300000, "cpu_advertised": 240, "cpu_sold": 120, "running": 80,
        "stopped": 30, "vm_sampled": 78, "residency": 0.4, "residency_p50": 0.3, "residency_p90": 0.7,
        "residency_max": 1.01, "mem_used_pct": 41.0, "slice_pct": 38.0, "cpu_used_pct": 9.0}
GOOD = {"step_seconds": 300, "thresholds": {"host_ram_refuse_pct": 90, "vm_slice_refuse_pct": 95},
        "hosts": [HOST],
        "pools": [{"region": "eu-west", "pool": "general", "series": [{}], "summary": {"configured_ram_ratio": 1.3}}]}


def answers(usage=GOOD, anonymous=401, bad=400):
    def http(ctx, method, path, key=None, **_):
        if key is False:
            return anonymous, {}, b""
        if path != c.USAGE:
            return bad, {}, json.dumps({"code": "invalid_request"}).encode()
        return 200, {}, json.dumps(usage).encode()
    return http


class HostUsage(unittest.TestCase):
    def run_check(self, **kw):
        ctx = Mock()
        with patch.object(c, "_admin_key", return_value="op-token"), patch.object(c, "_http", side_effect=answers(**kw)):
            c.admin_host_usage(ctx)
        return ctx

    def with_host(self, **changes):
        usage = copy.deepcopy(GOOD)
        usage["hosts"][0].update(changes)
        return usage

    def test_registered_as_light_correctness(self):
        self.assertEqual(REGISTRY["admin.host_usage"].kind, "correctness")
        self.assertEqual(REGISTRY["admin.host_usage"].cost, "light")

    def test_the_contract_passes_and_records_the_fleet_numbers(self):
        ctx = self.run_check()
        got = {call.args[0]: call.args[1] for call in ctx.metric.call_args_list}
        self.assertEqual(got["host_usage_hosts"], 1)
        self.assertEqual(got["ram_resident_pct_of_sold"], 30.0)
        self.assertEqual(got["ram_sold_pct_of_physical"], 101.7)

    def test_no_sample_fails(self):
        usage = copy.deepcopy(GOOD)
        usage["hosts"] = []
        with self.assertRaisesRegex(Fail, "no host has a usage sample"):
            self.run_check(usage=usage)

    def test_impossible_values_fail(self):
        for changes, msg in (({"vm_used_mb": 400000}, "vm_used_mb"), ({"vm_sampled": 81}, "vm_sampled"),
                             ({"residency_max": 3.0}, "residency_max"), ({"ram_physical_mb": 0}, "ram_physical_mb"),
                             ({"running": None}, "running"), ({"free_page_reporting": "yes"}, "free_page_reporting")):
            with self.subTest(changes=changes), self.assertRaisesRegex(Fail, msg):
                self.run_check(usage=self.with_host(**changes))

    def test_a_sampled_pool_without_a_series_fails(self):
        usage = copy.deepcopy(GOOD)
        usage["pools"] = []
        with self.assertRaisesRegex(Fail, "no series"):
            self.run_check(usage=usage)

    def test_an_open_route_or_an_accepted_bad_window_fails(self):
        with self.assertRaisesRegex(Fail, "anonymous"):
            self.run_check(anonymous=200)
        with self.assertRaisesRegex(Fail, "hours=0"):
            self.run_check(bad=200)

    def test_without_an_operator_credential_it_skips(self):
        with patch.object(c, "_admin_key", return_value=None), self.assertRaises(Skip):
            c.admin_host_usage(Mock())


if __name__ == "__main__":
    unittest.main()
