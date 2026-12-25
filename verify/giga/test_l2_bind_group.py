"""Local tests for sandbox.l2_bind_group_commit (checks_l2_bind_group); they do not replace the live check."""
import os
import re
import unittest

import checks_l2_bind_group as c
from core import REGISTRY
from giga import SERIAL_CHAIN_OF

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "l2_bind_group.go")
L2ISO_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent", "l2iso.go")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class L2BindGroupCheck(unittest.TestCase):
    def test_registered_serial_on_the_platform_chain(self):
        self.assertIn("sandbox.l2_bind_group_commit", REGISTRY)
        self.assertTrue(REGISTRY["sandbox.l2_bind_group_commit"].serial)
        self.assertEqual(SERIAL_CHAIN_OF.get("sandbox.l2_bind_group_commit"), "platform")

    def test_flag_is_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'boolean', default: false", f.read())

    def test_lines_are_the_agents(self):
        """The round line and the failure lines the check reads are the ones the agent writes."""
        with open(AGENT_GO) as f:
            src = f.read()
        fmt = re.search(r'log\.Printf\("(\[perf\] l2iso bind-round [^"]*)"', src).group(1)
        m = c.ROUND_LINE.search(fmt.replace("%d", "7", 1).replace("%d", "12", 1))
        self.assertEqual(m.groups(), ("7", "12"))
        self.assertIn(c.BAD_LINES[0], src)
        self.assertIn(c.ON_LINE.replace("= true", "= %v"), src)
        with open(L2ISO_GO) as f:
            l2 = f.read()
        for bad in c.BAD_LINES[1:]:
            self.assertIn(bad, l2)


class BurstFailureFilter(unittest.TestCase):
    TAP_SET = 'table bridge pt_l2_v1 {\n\tset tap_ip {\n\t\telements = { "pt-clo-2867" . 10.42.11.51, "pt-clo-12" . 10.42.0.12,\n\t\t\t"pt-fork-77" . 10.42.3.7 }\n\t}\n}'

    def test_taps_are_read_from_the_bindings(self):
        self.assertEqual(c.taps_of({"h1": self.TAP_SET}, ["10.42.11.51", "10.42.3.7"]), {"pt-clo-2867", "pt-fork-77"})
        self.assertEqual(c.taps_of({"h1": self.TAP_SET}, ["10.42.11.5"]), set())  # a prefix of another address

    def test_an_unrelated_uncovered_port_never_fails_the_burst(self):
        ex = "[host-agent] l2iso: anti-spoof EXEMPTS bridge ports with no binding: pt-tap-9 (every bound TAP stays checked)"
        logs = {"h1": ex + "\n" + ex}
        self.assertEqual(c.burst_failures(logs, {"h1": set()}, {"pt-clo-2867"}), [])
        # pt-clo-28 is a prefix of pt-clo-2867, not it
        self.assertEqual(c.burst_failures({"h1": ex.replace("pt-tap-9", "pt-clo-28")}, {}, {"pt-clo-2867"}), [])

    def test_an_exemption_of_a_burst_tap_fails(self):
        ex = "[host-agent] l2iso: anti-spoof EXEMPTS bridge ports with no binding: pt-tap-9,pt-clo-2867 (every bound TAP stays checked)"
        self.assertEqual(c.burst_failures({"h1": ex}, {"h1": {ex}}, {"pt-clo-2867"}), [("h1", ex)])

    def test_host_wide_lines_fail_only_when_new(self):
        dis = "[host-agent] l2iso: anti-spoof DISARMED — the set apply failed, so no TAP is proven bound (...)"
        batch = "[host-agent] l2iso: batched bindings of 8 TAPs failed (EBUSY); committing each on its own"
        self.assertEqual(c.burst_failures({"h1": dis}, {"h1": {dis}}, set()), [])
        self.assertEqual(c.burst_failures({"h1": dis + "\n" + batch}, {"h1": {dis}}, set()), [("h1", batch)])
        self.assertEqual(c.burst_failures({"h2": dis}, {"h1": {dis}}, set()), [("h2", dis)])  # another host's baseline
        self.assertEqual(c.burst_failures({"h1": "[perf] l2iso bind-round taps=4 took=3ms"}, {}, set()), [])


if __name__ == "__main__":
    unittest.main()
