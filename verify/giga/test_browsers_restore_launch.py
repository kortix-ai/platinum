"""browsers.restore_launch_burst's reading of a host (checks_browsers_restore_launch.parse_host) and its verdict
(judge), on host-agent TOTAL lines as the agent prints them, before and after the scope= field."""
import unittest

import checks_browsers_restore_launch as r
from core import Fail

LINE = ("2026/12/11 19:30:02 [perf] {sid} restoreClone TOTAL=371ms ch=167ms clone=134ms warm=0ms(hot) jail=0ms tapup=4ms "
        "cfg=0ms hot=0ms launch={launch}ms resume=35ms ready=2ms reseed=26ms reconf=5ms identity_wait=0ms attach=4ms "
        "net=90ms env=39ms ca=0ms{scope} (oldIp=10.42.43.30 newIp=10.42.191.253 tap=pt-clo-49149)")


def line(sid, launch, scope=None):
    return LINE.format(sid=sid, launch=launch, scope=f" scope={scope}" if scope else "")


class ParseHost(unittest.TestCase):
    def test_reads_the_flag_and_only_the_bursts_restores(self):
        out = "\n".join(["on", line("sbx_A", 2, "native"), line("sbx_B", 5, "systemd-run"), line("sbx_other", 90, "classic")])
        flag, found = r.parse_host(out, {"sbx_A", "sbx_B"})
        self.assertTrue(flag)
        self.assertEqual(found, {"sbx_A": (2, "native"), "sbx_B": (5, "systemd-run")})

    def test_a_line_without_scope_is_a_classic_launch(self):
        flag, found = r.parse_host("off\n" + line("sbx_A", 37), {"sbx_A"})
        self.assertFalse(flag)
        self.assertEqual(found, {"sbx_A": (37, "classic")})

    def test_a_host_that_answered_nothing_fails(self):
        with self.assertRaises(Fail):
            r.parse_host("", {"sbx_A"})


class Judge(unittest.TestCase):
    def test_gated_restores_under_the_bound_pass(self):
        out = r.judge({"h1": (True, {"sbx_A": (1, "native"), "sbx_B": (3, "native"), "sbx_C": (12, "systemd-run")}),
                       "h2": (False, {"sbx_D": (37, "classic")})})
        self.assertEqual(out["flag_on_restores"], 3)
        self.assertEqual(out["launch_p50_ms_flag_on"], 3)
        self.assertEqual(out["launch_p95_ms_flag_off"], 37)

    def test_a_classic_launch_on_a_flagged_host_fails(self):
        with self.assertRaises(Fail):
            r.judge({"h1": (True, {"sbx_A": (1, "native"), "sbx_B": (30, "classic")})})

    def test_a_flagged_host_still_waiting_on_systemd_fails(self):
        # Dev's classic burst numbers (37 ms p50, 54 ms p95) on a flagged host: the gate did not take the wait away.
        with self.assertRaises(Fail):
            r.judge({"h1": (True, {f"sbx_{i}": (ms, "native") for i, ms in enumerate([30, 37, 41, 54])})})

    def test_flag_off_only_reports_the_baseline(self):
        out = r.judge({"h1": (False, {"sbx_A": (37, "classic"), "sbx_B": (54, "classic")})})
        self.assertEqual(out["flag_on_restores"], 0)
        self.assertNotIn("launch_p50_ms_flag_on", out)


if __name__ == "__main__":
    unittest.main()
