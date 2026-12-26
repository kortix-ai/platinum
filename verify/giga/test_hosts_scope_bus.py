"""hosts.scope_bus_open_at_start's reading of a host (checks_hosts_scope_bus.parse_host) and its verdict (judge),
on host-agent lines as the agent prints them (2026-12-26 prod journal shapes)."""
import unittest

import checks_hosts_scope_bus as s
from core import Fail

OPENED = "2026/12/26 16:31:02 [host-agent] native scope bus: opened before ready in 4ms (attempt 1, PT_SCOPE_BUS_PREWARM)"


def admitted(sid, kind="RESTORE"):
    return f"2026/12/26 06:26:09 [host-agent] {sid} native {kind} scope admitted pid 2934920"


def fell_back(sid, why="context deadline exceeded"):
    return f"2026/12/26 06:24:36 [host-agent] {sid} native RESTORE scope unavailable, using systemd-run: {why}"


class ParseHost(unittest.TestCase):
    def test_the_open_before_the_first_admission(self):
        h = s.parse_host("\n".join(["on", OPENED, admitted("sbx_A"), admitted("sbx_B", "CREATE")]))
        self.assertTrue(h["flag"] and h["opened"] and h["opened_first"])
        self.assertEqual(h["admitted"], ["sbx_A", "sbx_B"])

    def test_the_incident_shape(self):
        h = s.parse_host("\n".join(["off", fell_back("sbx_A"), fell_back("sbx_B", "dial unix /run/systemd/private: i/o timeout"),
                                    admitted("sbx_C")]))
        self.assertFalse(h["flag"] or h["opened"])
        self.assertEqual(h["fell_back"], {"sbx_A": "context deadline exceeded",
                                          "sbx_B": "dial unix /run/systemd/private: i/o timeout"})

    def test_an_open_after_an_admission_is_not_first(self):
        h = s.parse_host("\n".join(["on", admitted("sbx_A"), OPENED]))
        self.assertTrue(h["opened"])
        self.assertFalse(h["opened_first"])

    def test_the_head_and_tail_overlap_counts_each_sandbox_once(self):
        h = s.parse_host("\n".join(["on", OPENED, admitted("sbx_A"), admitted("sbx_B"), OPENED, admitted("sbx_A"), admitted("sbx_B")]))
        self.assertEqual(h["admitted"], ["sbx_A", "sbx_B"])
        self.assertTrue(h["opened_first"])

    def test_a_flagged_host_without_native_admission_is_not_judged(self):
        h = s.parse_host("\n".join(["on", "2026/12/26 16:31:02 [host-agent] native scope bus: not opened at start "
                                     "(PT_SCOPE_BUS_PREWARM=1, but no native admission here: prelaunch=true pt-vms.slice=false)"]))
        self.assertFalse(h["flag"])
        self.assertEqual(s.judge({"h1": h}, set())["flag_off_hosts"], 1)

    def test_a_host_that_answered_nothing_fails(self):
        with self.assertRaises(Fail):
            s.parse_host("")


class Judge(unittest.TestCase):
    def test_flagged_host_opened_first_and_admitted_the_burst(self):
        out = s.judge({"h1": s.parse_host("\n".join(["on", OPENED, admitted("sbx_A"), admitted("sbx_B")])),
                       "h2": s.parse_host("\n".join(["off", fell_back("sbx_old"), admitted("sbx_C")]))},
                      {"sbx_A", "sbx_B", "sbx_C"})
        self.assertEqual((out["flag_on_hosts"], out["flag_off_hosts"]), (1, 1))
        self.assertEqual(out["burst_admitted"], 3)
        self.assertEqual(out["burst_fell_back"], 0)
        self.assertEqual(out["fell_back_since_agent_start"], 1)

    def test_a_flagged_host_whose_burst_fell_back_fails(self):
        with self.assertRaises(Fail):
            s.judge({"h1": s.parse_host("\n".join(["on", OPENED, fell_back("sbx_A")]))}, {"sbx_A"})

    def test_a_flagged_host_that_never_opened_at_start_fails(self):
        with self.assertRaises(Fail):
            s.judge({"h1": s.parse_host("\n".join(["on", admitted("sbx_A")]))}, {"sbx_A"})
        with self.assertRaises(Fail):
            s.judge({"h1": s.parse_host("\n".join(["on", admitted("sbx_A"), OPENED]))}, {"sbx_A"})

    def test_an_unflagged_host_is_the_baseline(self):
        out = s.judge({"h1": s.parse_host("\n".join(["off", fell_back("sbx_A"), fell_back("sbx_B")]))}, {"sbx_A", "sbx_B"})
        self.assertEqual(out["burst_fell_back"], 2)


if __name__ == "__main__":
    unittest.main()
