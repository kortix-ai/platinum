"""The terminal-request burst checks run alone: in a parallel heavy tier the other checks' writes drain
the lane org's write limiter and the bursts get 429s that are not what they measure (2026-11-17)."""
import importlib
import unittest

import core

BURSTS = {
    "checks_deep_compat": "compat.own_clients_core_flow",
    "checks_delete_claim_tail": "sandbox.delete_claim_tail_burst",
    "checks_delete_plan_tail": "sandbox.delete_plan_tail_burst",
    "checks_delete_terminal_tail": "sandbox.delete_terminal_tail_burst",
}


class TailBurstsSerialTest(unittest.TestCase):
    def test_each_burst_check_runs_serial(self):
        for mod in BURSTS:
            importlib.import_module(mod)
        by_id = core.REGISTRY
        for mod, cid in BURSTS.items():
            c = by_id.get(cid)
            self.assertIsNotNone(c, f"{cid} is not registered")
            self.assertTrue(c.serial, f"{cid} must run serial")
            self.assertEqual(c.cost, "heavy")


if __name__ == "__main__":
    unittest.main()
