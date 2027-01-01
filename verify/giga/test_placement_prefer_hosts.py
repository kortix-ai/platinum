"""checks_placement_prefer_hosts: the shapes it creates on each target and its verdict on the small creates (local, no target)."""
import unittest

import giga
from checks_placement_prefer_hosts import lone_shape, own_entry, shapes, small_followed
from core import REGISTRY

giga.load_checks()


class PreferHostsCheck(unittest.TestCase):
    def test_registered_serial_destructive_fleet(self):
        c = REGISTRY["placement.sandbox_prefer_hosts"]
        self.assertTrue(c.serial)
        self.assertEqual(c.cost, "destructive")
        self.assertIn("fleet", c.needs)

    def test_lone_check_registered_and_its_shape_misses_the_snapshot(self):
        c = REGISTRY["placement.sandbox_prefer_hosts_lone"]
        self.assertTrue(c.serial)
        self.assertEqual(c.cost, "destructive")
        self.assertIn("fleet", c.needs)
        # The lane's kortix-twin minimum (4 vCPU / 8 GB, its warm snapshot's shape) gets 1 GiB more.
        self.assertEqual(lone_shape((4, 8192, 20)), (4, 9216, 20))
        self.assertEqual(lone_shape((1, 1024, 10)), (1, 2048, 10))

    def test_shapes_follow_the_template_minimum(self):
        # The lane: kortix-twin needs 4 vCPU / 8 GB, so the small create is that and the large one twice its vCPUs.
        self.assertEqual(shapes([4, 8192, 20], (4, 8192, 20)), ((4, 8192, 20), (8, 16384, 20)))
        # Dev or any pt-base target: 1 vCPU (the burst shape) against 2.
        self.assertEqual(shapes(None, (1, 1024, 10)), ((1, 1024, 10), (2, 2048, 10)))

    def test_the_old_entry_is_read_from_the_config_rows(self):
        rows = [{"key": "flags.x", "value": True},
                {"key": "limits.org_overrides", "value": {"org_a": {"sandboxPreferHosts": ["h"], "maxCpu": 8}, "org_b": 3}}]
        self.assertEqual(own_entry(rows, "org_a"), {"sandboxPreferHosts": ["h"], "maxCpu": 8})
        self.assertEqual(own_entry(rows, "org_b"), {})
        self.assertEqual(own_entry(rows, "org_c"), {})
        self.assertEqual(own_entry([], "org_a"), {})

    def test_small_creates_fail_only_when_all_followed_the_preference_in_every_round(self):
        A, B = "host_a", "host_b"
        self.assertTrue(small_followed([(A, [A, A, A, A]), (B, [B, B, B, B])]))
        # Placed as before: split, or all on one host whatever was preferred (e.g. its warm snapshot is there).
        self.assertFalse(small_followed([(A, [A, B, A, B]), (B, [A, B, B, A])]))
        self.assertFalse(small_followed([(A, [A, A, A, A]), (B, [A, A, A, A])]))
        self.assertFalse(small_followed([(A, [A, A, A, A]), (B, [B, B, B, A])]))
        self.assertFalse(small_followed([]))
        self.assertFalse(small_followed([(A, []), (B, [B])]))


if __name__ == "__main__":
    unittest.main()
