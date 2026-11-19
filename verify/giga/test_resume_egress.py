"""Local oracle tests do not replace the live check."""
import unittest
from unittest.mock import Mock, patch
import checks_resume_egress as c
from core import Fail, REGISTRY


class ResumeEgress(unittest.TestCase):
    def run_check(self, deny=(c.V4_B,), code=200):
        ctx = Mock()
        ctx.create.return_value = ("box", {})
        ctx.req.return_value = (code, {"ok": True}, 1)
        with patch.object(c.g, "stop") as stop, patch.object(c.g, "start") as start, \
                patch.object(c, "_until_reach") as reach, \
                patch.object(c, "_net_get", return_value={"deny_out": list(deny)}):
            c.resume_egress(ctx)
            self.assertEqual(stop.call_count, 2)
            self.assertEqual(start.call_count, 2)
            self.assertEqual([call.args[3] for call in reach.call_args_list],
                             [[True, True], [True, True], [True, False], [True, False]])

    def test_both_paths(self):
        self.assertEqual(REGISTRY["network.resume_open_and_policy_egress"].kind, "correctness")
        self.run_check()

    def test_lost_policy_fails(self):
        with self.assertRaisesRegex(Fail, "deny policy changed"):
            self.run_check(deny=())

    def test_rejected_policy_fails(self):
        with self.assertRaisesRegex(Fail, "set deny policy"):
            self.run_check(code=500)


if __name__ == "__main__":
    unittest.main()
