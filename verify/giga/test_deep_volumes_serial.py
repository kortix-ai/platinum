"""The volume checks that compare the org's used_volumes before and after run alone (serial)."""
import unittest

import checks_deep_volumes  # noqa: F401  (registers the checks)
from core import REGISTRY

# Each reads GET /v1/volumes/limits used_volumes, the whole org's count, twice and wants it unmoved.
# gutil.VOLUME_LOCK holds only its own process; the lane runs non-serial checks in three processes at once.
ORG_COUNT_CHECKS = ("volume.deep.create_refused_leaves_nothing", "volume.deep.fork_refused_leaves_nothing")


class OrgCountChecksRunAlone(unittest.TestCase):
    def test_serial(self):
        for cid in ORG_COUNT_CHECKS:
            with self.subTest(cid):
                self.assertTrue(REGISTRY[cid].serial, f"{cid} must be serial: another round's volume moves used_volumes")


if __name__ == "__main__":
    unittest.main()
