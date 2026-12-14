"""sandbox.create_beside_teardowns' reading of a host's journal (checks_net_locks.parse_total / parse_host: a restore's
TOTAL line, a cold boot's setupTAP= line, the deletes beside them) and its verdict (judge), on host-agent lines as the
agent prints them, before and after the netlocks= field."""
import unittest

import checks_net_locks as n
from core import Fail

TOTAL = ("{ts}+00:00 pt-us-east-1 host-agent[1]: 2026/12/14 06:33:02 [perf] {sid} restoreClone TOTAL=222ms ch=47ms "
         "clone=2ms warm=4ms(hot) jail=0ms tapup=2ms cfg=0ms hot=0ms launch=37ms resume=39ms ready=0ms reseed=16ms "
         "reconf=1ms identity_wait={iw}ms attach={attach}ms net={net}ms env=0ms ca=0ms scope=classic{locks} "
         "(oldIp=10.42.169.35 newIp=10.42.4.165 tap=pt-clo-1189)")
COLD = "{ts}+00:00 h host-agent[1]: 2026/12/14 07:00:32 [perf] {sid} setupTAP={setup}ms meter={meter}ms netlocks={locks}"
DEL = "{ts}+00:00 h host-agent[1]: 2026/12/14 06:33:03 [host-agent] cmd cmd_01X op=sandbox.delete sbx={sid}"
GONE = "{ts}+00:00 h host-agent[1]: 2026/12/14 06:33:03 [host-agent] sandbox {sid} stopped (released ip=10.42.4.165 tap=pt-clo-1189)"


def total(sid, attach, locks=None, ts="2026-12-14T06:33:02.416", net=112, iw=0):
    return TOTAL.format(ts=ts, sid=sid, attach=attach, net=net, iw=iw, locks=f" netlocks={locks}" if locks else "")


class ParseTotal(unittest.TestCase):
    def test_reads_attach_and_the_lock_order(self):
        out = "\n".join([total("sbx_other", 900, "fifo"), total("sbx_A", 41, "first")])
        self.assertEqual(n.parse_total(out, "sbx_A"), (41, "first", "fork"))

    def test_an_agent_before_netlocks_ran_the_plain_order(self):
        self.assertEqual(n.parse_total(total("sbx_A", 914), "sbx_A"), (914, "fifo", "fork"))

    def test_a_cold_boot_is_its_setup_plus_the_meter_bind(self):
        out = "\n".join([COLD.format(ts="2026-12-14T07:00:32.8", sid="sbx_other", setup=600, meter=300, locks="fifo"),
                         COLD.format(ts="2026-12-14T07:00:32.8", sid="sbx_A", setup=9, meter=31, locks="first")])
        self.assertEqual(n.parse_total(out, "sbx_A"), (40, "first", "cold"))

    def test_a_cold_boot_line_before_meter_is_not_read(self):
        self.assertIsNone(n.parse_total("2026/12/14 07:00:32 [perf] sbx_A setupTAP=5ms", "sbx_A"))

    def test_no_line_is_not_a_start(self):
        self.assertIsNone(n.parse_total(total("sbx_other", 3, "first"), "sbx_A"))
        self.assertIsNone(n.parse_total("", "sbx_A"))


class ParseHost(unittest.TestCase):
    def test_counts_the_old_teardowns_in_flight_during_the_attach(self):
        # sbx_N's attach ran 06:33:02.000-.300 (logged at .416 after net=100 + identity_wait=16).
        out = "\n".join([
            DEL.format(ts="2026-12-14T06:33:01.900", sid="sbx_O1"), GONE.format(ts="2026-12-14T06:33:02.100", sid="sbx_O1"),
            DEL.format(ts="2026-12-14T06:33:02.200", sid="sbx_O2"),  # still tearing down
            DEL.format(ts="2026-12-14T06:33:01.000", sid="sbx_O3"), GONE.format(ts="2026-12-14T06:33:01.500", sid="sbx_O3"),
            DEL.format(ts="2026-12-14T06:33:02.100", sid="sbx_someone_else"),
            total("sbx_N", 300, "first", ts="2026-12-14T06:33:02.416", net=100, iw=16),
            COLD.format(ts="2026-12-14T06:33:02.5", sid="sbx_C", setup=80, meter=20, locks="first"),
        ])
        found = n.parse_host(out, {"sbx_O1", "sbx_O2", "sbx_O3"}, {"sbx_N", "sbx_C"})
        self.assertEqual(found["sbx_N"], (300, "first", "fork", 2))
        self.assertEqual(found["sbx_C"], (100, "first", "cold", 0))

    def test_a_delete_that_never_stopped_counts_for_at_most_teardown_max(self):
        out = "\n".join([DEL.format(ts="2026-12-14T06:32:00.000", sid="sbx_O1"),
                         total("sbx_N", 300, "first", ts="2026-12-14T06:33:02.416", net=100, iw=16)])
        self.assertEqual(n.parse_host(out, {"sbx_O1"}, {"sbx_N"})["sbx_N"][3], 0)
        out = "\n".join([DEL.format(ts="2026-12-14T06:33:01.000", sid="sbx_O1"),
                         total("sbx_N", 300, "first", ts="2026-12-14T06:33:02.416", net=100, iw=16)])
        self.assertEqual(n.parse_host(out, {"sbx_O1"}, {"sbx_N"})["sbx_N"][3], 1)

    def test_a_fork_with_no_teardown_beside_it_counts_zero(self):
        found = n.parse_host(total("sbx_N", 5, "fifo"), {"sbx_O1"}, {"sbx_N"})
        self.assertEqual(found, {"sbx_N": (5, "fifo", "fork", 0)})


class Judge(unittest.TestCase):
    def test_first_beside_teardowns_under_the_bound_passes_and_the_rest_is_reported(self):
        out = n.judge({"sbx_A": (40, "first", "fork", 3), "sbx_B": (90, "first", "fork", 1),
                       "sbx_C": (914, "fifo", "fork", 5), "sbx_D": (700, "first", "cold", 0)})
        self.assertEqual(out["bring_ups"], 4)
        self.assertEqual(out["forks_beside_teardowns"], 3)
        self.assertEqual(out["bringup_max_ms_fork_first_beside_teardowns"], 90)
        self.assertEqual(out["bringup_max_ms_fork_fifo_beside_teardowns"], 914)
        self.assertEqual(out["bringup_max_ms_cold_first"], 700)

    def test_a_first_attach_beside_teardowns_that_waited_for_the_queue_fails(self):
        with self.assertRaises(Fail):
            n.judge({"sbx_A": (40, "first", "fork", 2), "sbx_B": (n.ATTACH_FIRST_MAX_MS + 1, "first", "fork", 4)})

    def test_a_slow_attach_with_no_teardown_beside_it_is_not_judged(self):
        out = n.judge({"sbx_A": (n.ATTACH_FIRST_MAX_MS + 100, "first", "fork", 0)})
        self.assertEqual(out["starts_fork_first"], 1)

    def test_a_slow_fifo_attach_does_not_fail(self):
        self.assertEqual(n.judge({"sbx_A": (1235, "fifo", "fork", 9)})["bringup_max_ms_fork_fifo_beside_teardowns"], 1235)

    def test_no_bring_ups(self):
        self.assertEqual(n.judge({}), {"bring_ups": 0, "forks_beside_teardowns": 0})


if __name__ == "__main__":
    unittest.main()
