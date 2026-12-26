"""Local tests for sandbox.meter_bind_group_commit (checks_meter_bind_group); they do not replace the live check."""
import os
import re
import unittest

import checks_meter_bind_group as c
from core import REGISTRY
from giga import SERIAL_CHAIN_OF

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class MeterBindGroupCheck(unittest.TestCase):
    def test_registered_serial_on_the_platform_chain(self):
        self.assertIn("sandbox.meter_bind_group_commit", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.meter_bind_group_commit"].serial)
        self.assertEqual(SERIAL_CHAIN_OF.get("sandbox.meter_bind_group_commit"), "platform")

    def test_flag_is_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())

    def test_lines_are_the_agents(self):
        with open(os.path.join(AGENT, "netmeter_group.go")) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("(\[perf\] netmeter bind-round [^"]*)"', src).group(1)
        line = fmt.replace("%d", "7", 1).replace("%d", "12", 1).replace("%s", "sbx_a,sbx_b", 1)
        self.assertEqual(c.ROUND_LINE.search(line).groups(), ("7", "12", "sbx_a,sbx_b"))
        self.assertIn("binding each on its own: %s", src)  # the failed batch names its sandboxes
        self.assertIn(c.BAD_LINES[0], src)
        self.assertIn(c.ON_LINE.replace("= true", "= %v"), src)
        with open(os.path.join(AGENT, "netmeter.go")) as f:
            self.assertIn('"' + c.BAD_LINES[1] + "%s", f.read())  # log.Printf("[netmeter] WARN bind %s tap=...

    def test_metered_reads_nft_output(self):
        state = ('table inet pt_meter {\n\tmap m4 {\n\t\ttype ipv4_addr : counter\n\t\telements = { 10.42.1.5 : "eg_sbx_01ABC_0011aabb",'
                 ' 10.42.1.6 : "eg_sbx_other_00000001" }\n\t}\n}\ncounter eg_sbx_01ABC_0011aabb\ncounter eg_sbx_other_00000001\n')
        self.assertTrue(c.metered(state, "sbx_01ABC", "10.42.1.5"))
        self.assertFalse(c.metered(state, "sbx_01ABC", "10.42.1.6"))   # another sandbox's counter
        self.assertFalse(c.metered(state, "sbx_01ABC", "10.42.1.7"))   # no element
        self.assertFalse(c.metered(state.replace("counter eg_sbx_01ABC_0011aabb\n", ""), "sbx_01ABC", "10.42.1.5"))  # no counter


class BurstFailureFilter(unittest.TestCase):
    def test_only_lines_naming_this_bursts_sandboxes_count(self):
        mine = "[netmeter] WARN bind sbx_mine tap=pt-clo-1 ip=10.42.1.5: exit status 1: Error"
        other = "[netmeter] WARN bind sbx_other tap=pt-clo-2 ip=10.42.1.6: exit status 1: Error"
        prefix = "[netmeter] WARN bind sbx_mine2 tap=pt-clo-3 ip=10.42.1.7: exit status 1"  # sbx_mine is its prefix
        their_batch = "[netmeter] batched bindings of 4 TAPs failed (EBUSY); binding each on its own: sbx_a,sbx_b,sbx_c,sbx_d"
        our_batch = "[netmeter] batched bindings of 3 TAPs failed (EBUSY); binding each on its own: sbx_x,sbx_mine,sbx_y"
        logs = {"h1": "\n".join([mine, other, prefix, their_batch, our_batch]), "h2": other}
        self.assertEqual(c.burst_failures(logs, ["sbx_mine"]), [("h1", mine), ("h1", our_batch)])
        self.assertEqual(c.burst_failures({"h1": other + "\n" + their_batch}, ["sbx_mine"]), [])

    def test_a_grouped_round_must_include_the_burst(self):
        ours = "[perf] netmeter bind-round taps=3 took=4ms sandboxes=sbx_a,sbx_mine,sbx_b"
        theirs = "[perf] netmeter bind-round taps=2 took=1ms sandboxes=sbx_c,sbx_d"
        self.assertEqual(c.grouped_rounds({"h1": theirs}, ["sbx_mine"]), [])
        self.assertEqual(c.grouped_rounds({"h1": theirs + "\n" + ours}, ["sbx_mine"]), [(3, ["sbx_a", "sbx_mine", "sbx_b"])])


class Bursts(unittest.TestCase):
    def test_a_burst_without_a_grouped_round_is_run_again(self):
        seen = []

        def burst(i):
            seen.append(i)
            return [] if i == 1 else [(2, ["sbx_a", "sbx_b"])]

        self.assertEqual(c.run_bursts(burst), ([(2, ["sbx_a", "sbx_b"])], 2))
        self.assertEqual(seen, [1, 2])

    def test_no_grouped_round_in_any_burst_is_recorded_not_failed(self):
        # Meter binds rarely contend on the lane: three correct bursts with no grouped round pass, with 0 recorded.
        seen = []

        def burst(i):
            seen.append(i)
            return []

        self.assertEqual(c.run_bursts(burst), ([], 3))
        self.assertEqual(seen, [1, 2, 3])

    def test_a_bad_line_fails_at_once(self):
        seen = []

        def burst(i):
            seen.append(i)
            raise c.Fail(f"burst {i}: h1 logged ...")

        with self.assertRaises(c.Fail):
            c.run_bursts(burst)
        self.assertEqual(seen, [1])


class SandboxBudget(unittest.TestCase):
    def test_the_capture_wait_stops_at_what_the_bursts_leave(self):
        self.assertEqual(c.probe_budget(40, 0), 40 - c.BURST * c.MAX_BURSTS)
        made = []

        def never():
            made.append(1)
            return "cold-boot"

        with self.assertRaises(c.Fail) as e:
            c.wait_for_restore(never, c.probe_budget(40, 0), timeout=10**9, sleep=lambda s: None)
        self.assertEqual(len(made), 40 - c.BURST * c.MAX_BURSTS)
        self.assertIn("budget", str(e.exception))
        # A restore within the limit returns how many creates it took.
        seq = iter(["cold-boot", "cold-boot", "restore"])
        self.assertEqual(c.wait_for_restore(lambda: next(seq), 5, timeout=10**9, sleep=lambda s: None), 3)
        # Nothing left for probes: fails before any create.
        with self.assertRaises(c.Fail):
            c.wait_for_restore(never, 0, sleep=lambda s: None)

    def test_the_capture_wait_still_times_out(self):
        t = iter([0, 5, 700, 700])
        with self.assertRaises(c.Fail) as e:
            c.wait_for_restore(lambda: "cold-boot", 100, timeout=600, now=lambda: next(t), sleep=lambda s: None)
        self.assertIn("600 s", str(e.exception))

    def test_a_burst_starts_only_when_all_its_creates_fit(self):
        c.check_burst_budget(40 - c.BURST, 40, 1)
        with self.assertRaises(c.Fail) as e:
            c.check_burst_budget(40 - c.BURST + 1, 40, 3)
        self.assertIn("burst 3", str(e.exception))


if __name__ == "__main__":
    unittest.main()
