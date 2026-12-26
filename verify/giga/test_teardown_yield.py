"""sandbox.delete_beside_restores_frees's host reading (checks_teardown_yield.parse_host, judge_host)."""
import unittest

from checks_teardown_yield import HOST_OK, judge_host, parse_host
from core import Fail

A, B, C = "sbx_01AAAAAAAAAAAAAAAAAAAAAAAA", "sbx_01BBBBBBBBBBBBBBBBBBBBBBBB", "sbx_01CCCCCCCCCCCCCCCCCCCCCCCC"


def line_total(sid, mode, kill=180, net=2):
    return f"2026/12/26 15:36:09 [perf] {sid} teardown total=200ms kill={kill}ms net={net}ms({mode}) files=1ms yield=bringups=3"


def line_deferred(sid, waited):
    return (f"2026/12/26 15:36:11 [perf] {sid} teardown-deferred waited={waited}ms net=41ms why=quiet bringups=0 "
            "(released ip=10.42.4.2 tap=pt-clo-1026)")


class ParseHost(unittest.TestCase):
    def test_reads_flag_bound_and_both_lines(self):
        out = "\n".join([HOST_OK, "YIELD_ON", "MAXMS=3000", line_total(A, "deferred"), line_deferred(A, 1450),
                         line_total(B, "inline")])
        st = parse_host(out)
        self.assertTrue(st["yield"])
        self.assertEqual(st["max_ms"], 3000)
        self.assertEqual(st["teardowns"][A], {"total": 200, "kill": 180, "net": 2, "mode": "deferred", "waited": 1450,
                                              "deferred_net": 41, "why": "quiet"})
        self.assertEqual(st["teardowns"][B]["mode"], "inline")
        self.assertNotIn("waited", st["teardowns"][B])

    def test_default_bound_and_off(self):
        self.assertEqual(parse_host(f"{HOST_OK}\nMAXMS=\n"), {"yield": False, "max_ms": 5000, "teardowns": {}})

    def test_bound_is_clamped_like_the_agent(self):
        self.assertEqual(parse_host(f"{HOST_OK}\nMAXMS=10\n")["max_ms"], 250)
        self.assertEqual(parse_host(f"{HOST_OK}\nMAXMS=999999\n")["max_ms"], 60000)
        self.assertEqual(parse_host(f"{HOST_OK}\nMAXMS=0\n")["max_ms"], 5000)  # <= 0 is the default, as in the agent

    def test_unread_host_is_none(self):
        self.assertIsNone(parse_host("sudo: a password is required\n"))


class JudgeHost(unittest.TestCase):
    def test_counts_and_maxima(self):
        st = parse_host("\n".join([HOST_OK, "YIELD_ON", line_total(A, "deferred", kill=210), line_deferred(A, 900),
                                   line_total(B, "inline", kill=150), line_total(C, "deferred"), line_deferred(C, 4000)]))
        self.assertEqual(judge_host(st, {A, B, C}), {"teardowns_read": 3, "teardowns_deferred": 2,
                                                     "deferred_waited_max_ms": 4000, "delete_kill_max_ms": 210})

    def test_ignores_other_sandboxes(self):
        st = parse_host("\n".join([HOST_OK, line_total(C, "deferred")]))
        self.assertEqual(judge_host(st, {A}), {"teardowns_read": 0, "teardowns_deferred": 0})

    def test_a_held_teardown_that_never_finished_fails(self):
        st = parse_host("\n".join([HOST_OK, "YIELD_ON", line_total(A, "deferred")]))
        with self.assertRaisesRegex(Fail, "never finished"):
            judge_host(st, {A})

    def test_a_held_teardown_past_its_bound_fails(self):
        st = parse_host("\n".join([HOST_OK, "YIELD_ON", "MAXMS=2000", line_total(A, "deferred"), line_deferred(A, 3200)]))
        with self.assertRaisesRegex(Fail, "past its 2000 ms bound"):
            judge_host(st, {A})


if __name__ == "__main__":
    unittest.main()
