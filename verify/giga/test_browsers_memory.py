"""Local tests for checks_browsers' memory-pressure verdict; they do not replace the live check."""
import unittest

import checks_browsers as c
from core import REGISTRY

PROCS = "server 15 -1000\nbrowser 239 0\nrenderer 442 300\nrenderer 445 300\n"
LOG = "---\n---\n1 open\n2 renderer 701\n3 tab 0 T0\n4 alive\n5 crashed T0\n6 alive\n"


def guard(line):
    return f"148927 pt-guard: the box is short of memory (stalled 48% for 10s); {line}\n" + LOG


class MemoryPressure(unittest.TestCase):
    def setUp(self):
        self.before = c._mem_procs(PROCS)

    def verdict(self, look, after=PROCS):
        acts, kills, log = c._mem_look(look)
        return c._mem_verdict(self.before, c._mem_procs(after), {442, 445, 701}, acts, kills, log)

    def test_is_a_serial_heavy_correctness_check(self):
        spec = REGISTRY["browsers.memory_pressure"]
        self.assertTrue(spec.serial)
        self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"))

    def test_marks(self):
        self.assertIsNone(c._mem_marks_problem(self.before))
        self.assertIn("-1000", c._mem_marks_problem(c._mem_procs(PROCS.replace("15 -1000", "15 0"))))
        self.assertIn("renderer", c._mem_marks_problem(c._mem_procs(PROCS.replace("445 300", "445 0"))))
        self.assertIn("browser", c._mem_marks_problem(c._mem_procs(PROCS.replace("239 0", "239 -1000"))))

    def test_a_tab_killed_by_the_guard_passes(self):
        self.assertIsNone(self.verdict(guard("stopped chromium (pid 701, 0.2 GB), which its program marks ...")))

    def test_a_tab_killed_by_the_kernel_passes(self):
        self.assertIsNone(self.verdict("---\n[  9.1] Killed process 701 (chromium) total-vm:1kB\n---\n" + LOG[8:]))

    def test_the_browser_or_server_picked_fails(self):
        self.assertIn("browser process", self.verdict(guard("slowed chromium (pid 239), which holds 1.2 GB")))
        self.assertIn("server", self.verdict(guard("stopped node (pid 15, 0.1 GB) so the box stays usable.")))

    def test_a_kill_that_is_not_a_renderer_fails(self):
        self.assertIn("not only renderers", self.verdict(guard("stopped chromium (pid 900, 0.2 GB), which ...")))

    def test_nothing_killed_or_connection_lost_or_restart_fails(self):
        self.assertEqual(self.verdict(LOG), "nothing was killed")
        self.assertEqual(self.verdict(guard("stopped chromium (pid 701, 0.2 GB)") + "7 closed\n"),
                         "the CDP connection closed")
        self.assertIn("changed", self.verdict(guard("stopped chromium (pid 701, 0.2 GB)"),
                                              after=PROCS.replace("browser 239", "browser 240")))

    def test_no_answer_after_the_crash_fails(self):
        self.assertIn("did not answer", self.verdict(guard("stopped chromium (pid 701, 0.2 GB)").replace("6 alive\n", "")))


if __name__ == "__main__":
    unittest.main()
