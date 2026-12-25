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
        self.assertEqual(c.ROUND_LINE.search(fmt.replace("%d", "7", 1).replace("%d", "12", 1)).groups(), ("7", "12"))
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


if __name__ == "__main__":
    unittest.main()
