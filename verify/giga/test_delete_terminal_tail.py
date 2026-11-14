"""Negative controls for the public terminal DELETE oracle."""
import unittest
from unittest.mock import Mock, patch

import checks_delete_terminal_tail as c
from core import Fail


class DeleteTerminalTail(unittest.TestCase):
    def run_oracle(self, codes=None, get=404, start=404, rows=None):
        ctx = Mock()
        ctx.create.side_effect = [("box", {}), ("peer", {})]
        ctx.req.side_effect = [(get, {}, {}), (start, {}, {}),
                               (200, {"rows": rows or []}, {})]
        answers = [(code, {}, {}) for code in (codes or [200] + [404] * 19)]
        with patch.object(c.g, "parallel", return_value=answers):
            c.delete_terminal_tail_burst(ctx)
        ctx.exec.assert_any_call("peer", "true")
        ctx.delete.assert_called_once_with("peer")

    def test_success_and_progress(self):
        self.run_oracle()

    def test_all_refused_fails(self):
        with self.assertRaisesRegex(Fail, "did not complete cleanly"):
            self.run_oracle(codes=[429] * 20)

    def test_server_error_fails(self):
        with self.assertRaisesRegex(Fail, "did not complete cleanly"):
            self.run_oracle(codes=[200, 500])

    def test_resurrection_fails(self):
        with self.assertRaisesRegex(Fail, "tombstone reappeared"):
            self.run_oracle(get=200)

    def test_startable_tombstone_fails(self):
        with self.assertRaisesRegex(Fail, "accepted START"):
            self.run_oracle(start=200)

    def test_live_inventory_fails(self):
        with self.assertRaisesRegex(Fail, "live inventory"):
            self.run_oracle(rows=[{"id": "box"}])


if __name__ == "__main__":
    unittest.main()
