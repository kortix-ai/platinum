"""Local tests for checks_browsers_wake_list_refine; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_wake_list_refine as c
from core import REGISTRY

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
AGENT_GO = os.path.join(ROOT, "hosts", "host-agent", "cmd", "host-agent")
CONFIG_TS = os.path.join(ROOT, "apps", "api", "src", "config.ts")


class WakeListRefineCheck(unittest.TestCase):
    def test_registered_serial(self):
        self.assertIn("browsers.restore_wake_list_refine", REGISTRY)
        self.assertTrue(REGISTRY["browsers.restore_wake_list_refine"].serial)

    def test_flag_is_the_apis(self):
        with open(CONFIG_TS) as f:
            self.assertIn(f"'{c.FLAG}': {{ type: 'number'", f.read())

    def test_lines_are_the_agents(self):
        with open(os.path.join(AGENT_GO, "template_hot_refine.go")) as f:
            refine = f.read()
        with open(os.path.join(AGENT_GO, "template_hot.go")) as f:
            hot = f.read()
        self.assertIn('"[perf] %s template-hot %s refine recording"', refine)
        for line in ('"[template-hot] %s: refined by %s:', '"[template-hot] %s: no refinement from %s: %s"',
                     '"[template-hot] %s: refinement from %s not kept: %v"', '"[template-hot] %s: no list from %s: nothing recorded within %s"',
                     '"[template-hot] %s: %s torn down before its prefault was done;'):
            self.assertIn(line, hot)

    def test_unsettled_names_a_refining_create_with_no_end(self):
        log = "\n".join([
            "[perf] sbx_A template-hot stateful-tpl_x-vcpu4 refine recording",
            "[perf] sbx_B template-hot stateful-tpl_x-vcpu4 refine recording",
            "[perf] sbx_C template-hot stateful-tpl_x-vcpu4 replay pages=24484",
            "[template-hot] stateful-tpl_x-vcpu4: refined by sbx_A: 7718 missed pages of 7952 added, 32202 in the list",
            "[perf] sbx_Z template-hot stateful-tpl_x-vcpu4 refine recording",
        ])
        refined, open_ = c.unsettled(log, ["sbx_A", "sbx_B", "sbx_C"])
        self.assertEqual(refined, ["sbx_A", "sbx_B"])
        self.assertEqual(open_, ["sbx_B"])
        refined, open_ = c.unsettled(log + "\n[template-hot] stateful-tpl_x-vcpu4: no refinement from sbx_B: the clone's jail is gone", ["sbx_A", "sbx_B"])
        self.assertEqual(open_, [])
        self.assertTrue(re.search(c.SETTLED, "[template-hot] t: refinement from sbx_Q not kept: boom"))
        for line in ("[template-hot] t: sbx_B torn down before its prefault was done; its recording is withdrawn and the attempt given back",
                     "[template-hot] t: no list from sbx_B: nothing recorded within 2m0s"):
            self.assertEqual(c.unsettled(log + "\n" + line, ["sbx_B"])[1], [], line)
        # A line of another sandbox settles nothing.
        self.assertEqual(c.unsettled("[perf] sbx_B template-hot t refine recording\n[template-hot] t: refined by sbx_BB: 1 missed pages of 1 added, 2 in the list", ["sbx_B"])[1], ["sbx_B"])


if __name__ == "__main__":
    unittest.main()
