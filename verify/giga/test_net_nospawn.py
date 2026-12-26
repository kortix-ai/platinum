"""network.restore_burst_nospawn's host reading (checks_net_nospawn.parse_host, judge_host, reach_verdict)."""
import unittest

from checks_net_nospawn import HOST_OK, judge_host, parse_host, reach_verdict
from core import Fail


def helpers(tap, neigh, on=True):
    return (f"2026/12/26 18:20:01 [perf] net-helpers 60s spawned/native/fellback tap={tap[0]}/{tap[1]}/0 join=0/{tap[1]}/0 "
            f"del=0/{tap[1]}/0 neigh={neigh[0]}/{neigh[1]}/0 fairtc=0/0/0 nospawn={'true' if on else 'false'}")


class ParseHost(unittest.TestCase):
    def test_reads_flag_fallbacks_counts_and_dispatcher(self):
        out = "\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=0", helpers((0, 30), (0, 4)), helpers((0, 20), (0, 1)),
                         "DISPATCHER=inactive"])
        st = parse_host(out)
        self.assertTrue(st["on"])
        self.assertEqual(st["fallbacks"], 0)
        self.assertEqual(st["native"], {"tap": 50, "join": 50, "del": 50, "neigh": 5, "fairtc": 0})
        self.assertEqual(sum(st["spawned"].values()), 0)
        self.assertEqual(st["dispatcher"], "inactive")

    def test_off_counts_the_commands(self):
        st = parse_host("\n".join([HOST_OK, "FALLBACKS=0", helpers((50, 0), (12, 0), on=False), "DISPATCHER=active"]))
        self.assertFalse(st["on"])
        self.assertEqual(st["spawned"]["tap"], 50)
        self.assertEqual(st["spawned"]["neigh"], 12)
        self.assertEqual(judge_host(st)["helper_spawned"], 62)

    def test_unread_host_is_none(self):
        self.assertIsNone(parse_host("sudo: a password is required\n"))


class JudgeHost(unittest.TestCase):
    def test_metrics(self):
        st = parse_host("\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=0", helpers((0, 8), (0, 2)), "DISPATCHER=inactive"]))
        self.assertEqual(judge_host(st), {"nospawn_on": True, "native_fallbacks": 0, "helper_spawned": 0,
                                          "helper_native": 26, "networkd_dispatcher": "inactive"})

    def test_a_process_with_the_flag_on_fails(self):
        st = parse_host("\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=0", helpers((3, 8), (0, 2)), "DISPATCHER=inactive"]))
        with self.assertRaisesRegex(Fail, "started 3 ip process"):
            judge_host(st)

    def test_nothing_native_with_the_flag_on_fails(self):
        st = parse_host("\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=0", "DISPATCHER=inactive"]))
        with self.assertRaisesRegex(Fail, "no native network step"):
            judge_host(st)

    def test_the_fair_share_scan_is_not_the_bursts(self):
        line = helpers((0, 8), (0, 2)).replace("fairtc=0/0/0", "fairtc=7/0/0")
        st = parse_host("\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=0", line, "DISPATCHER=inactive"]))
        self.assertEqual(judge_host(st)["helper_spawned"], 0)

    def test_a_fallback_with_the_flag_on_fails(self):
        st = parse_host("\n".join([HOST_OK, "NOSPAWN_ON", "FALLBACKS=2", "DISPATCHER=inactive"]))
        with self.assertRaisesRegex(Fail, "2 native network step"):
            judge_host(st)

    def test_a_fallback_line_without_the_flag_is_only_a_metric(self):
        st = parse_host("\n".join([HOST_OK, "FALLBACKS=1", "DISPATCHER="]))
        self.assertEqual(judge_host(st)["networkd_dispatcher"], "unknown")


class Reach(unittest.TestCase):
    def test_verdicts(self):
        self.assertEqual(reach_verdict("REACH 1.1.1.1\n"), "ok")
        self.assertEqual(reach_verdict("NOTOOL\n"), "untested")
        self.assertEqual(reach_verdict("NONE\n"), "none")


if __name__ == "__main__":
    unittest.main()
