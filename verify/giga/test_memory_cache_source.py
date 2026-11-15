"""Unit failures prove the lifecycle oracle checks generations and real freezes."""
import unittest
from unittest.mock import Mock, patch

import checks_memory_cache_source as c
from core import Fail


class MemoryCacheSource(unittest.TestCase):
    def run_oracle(self, hashes=("a", "b", "c"), frozen=2.0, state_error=None):
        ctx = Mock()
        ctx.create.return_value = ("box", {})
        with patch.object(c, "arm_state", side_effect=[(h, "42") for h in hashes]), \
                patch.object(c, "verify_same_machine", side_effect=state_error, return_value=0.1) as verify, \
                patch.object(c.g, "arm_freeze_witness"), patch.object(c.g, "freeze_mark"), \
                patch.object(c.g, "freeze_since", return_value={"frozen_s": frozen}), \
                patch.object(c.g, "hold_stopped"), patch.object(c.g, "stop") as stop, \
                patch.object(c.g, "start") as start:
            c.memory_cache_source_generations(ctx)
            self.assertEqual(start.call_count, 3)
            self.assertEqual(stop.call_count, 3)
            self.assertEqual([call.args[2] for call in verify.call_args_list], list(hashes))

    def test_three_generations(self):
        self.run_oracle()

    def test_repeated_generation_fails(self):
        with self.assertRaisesRegex(Fail, "generation did not change"):
            self.run_oracle(hashes=("a", "a", "b"))

    def test_not_frozen_fails(self):
        with self.assertRaisesRegex(Fail, "no real stopped interval"):
            self.run_oracle(frozen=0)

    def test_state_loss_fails(self):
        with self.assertRaisesRegex(Fail, "RAM changed"):
            self.run_oracle(state_error=Fail("RAM changed"))


if __name__ == "__main__":
    unittest.main()
