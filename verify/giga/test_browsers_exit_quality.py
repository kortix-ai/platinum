"""Local oracle for checks_browsers_exit_quality: the check reads the filter's list from this checkout (the vendored
ASNs and the seed) the way the control plane has it: every network seen as hosting on Dev is in it, none of the
consumer ones is, and the count is the vendored source's plus the seed's. No network."""
import os
import re
import unittest

import checks_browsers_exit_quality as c


class HostingList(unittest.TestCase):
    def test_the_checkout_list(self):
        nums = c.hosting_asns()
        with open(os.path.join(c._API, "data", "hostingAsns.ts")) as f:
            count = int(re.search(r"count: (\d+)", f.read()).group(1))
        self.assertEqual(len(nums), count + 4)
        for a in (62816, 21743, 219329, 20055, 16509, 14061):
            self.assertIn(a, nums)
        for a in (7922, 22773, 7018, 6079, 701, 21928, 19331, 22709, 22987, 27611, 395748):
            self.assertNotIn(a, nums)


if __name__ == "__main__":
    unittest.main()
