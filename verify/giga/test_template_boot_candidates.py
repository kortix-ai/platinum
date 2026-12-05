import unittest

from checks_template import boot_candidates


class BootCandidates(unittest.TestCase):
    def test_skips_other_checks_throwaway_templates(self):
        rows = [{"name": "giga-patch-20261205t195426-07f74c", "state": "ready"},
                {"name": "giga-img-1796500000", "state": "ready"},
                {"name": "giga-drv-x", "state": "ready"},
                {"name": "headful-browser-de0a4992", "state": "ready"},
                {"name": "giga-deep-20261205t19542", "state": None},
                {"name": "building", "state": "building"},
                {"state": "ready"}]
        self.assertEqual([t["name"] for t in boot_candidates(rows)],
                         ["headful-browser-de0a4992", "giga-deep-20261205t19542"])

    def test_caps_at_six(self):
        self.assertEqual(len(boot_candidates([{"name": f"t{i}", "state": "ready"} for i in range(9)])), 6)


if __name__ == "__main__":
    unittest.main()
