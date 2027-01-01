"""Local tests for browsers.warm_pool_fallback_floor's reading of the admin sandbox list (pooled_split): a pooled
browser's sandbox is the org's with metadata.pool until its claim. They do not replace the live check."""
import unittest

import checks_browsers_prefer_hosts as ph

ORG, P, R = "org_test", "host_p", "host_r"


def row(host, state="running", pool=True, org=ORG):
    return {"id": "sbx_x", "orgId": org, "hostId": host, "state": state, "metadata": {"pool": True} if pool else {}}


class PooledSplit(unittest.TestCase):
    def test_counts_pooled_sandboxes_by_host(self):
        rows = [row(P), row(R), row(R), row(P)]
        self.assertEqual(ph.pooled_split(rows, ORG, P), (2, 2, 0))

    def test_claimed_other_org_and_unplaced_rows(self):
        rows = [
            row(P, pool=False),          # claimed: no longer pooled
            row(R, org="org_other"),     # another org's pool
            row(None, state="starting"),  # a fill not placed yet
            row(R, state="starting"),    # placed, not running yet
            row(R),
            "not a row",
            {"orgId": ORG, "metadata": None},
        ]
        self.assertEqual(ph.pooled_split(rows, ORG, P), (0, 1, 2))

    def test_no_rows(self):
        self.assertEqual(ph.pooled_split(None, ORG, P), (0, 0, 0))


if __name__ == "__main__":
    unittest.main()
