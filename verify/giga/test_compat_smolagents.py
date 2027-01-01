"""Local oracle tests for checks_compat_smolagents; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_smolagents as c
from core import Fail, REGISTRY, Skip

RUN = "20261223T020000-abcdef"
GOOD = {"start_ms": 9000, "step_ms": 120, "value": "40", "error": "ZeroDivisionError",
        "timeout": {"raised": True, "seconds": 2.1}, "survived": "20", "answer": "Linux 3628800", "marker": RUN,
        "state_after_cleanup": "not_found"}


class SmolagentsExecutor(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.smolagents_executor"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        self.assertEqual(c.parse_flow('CREATED sbx_a\nRESULT {"value": "40"}\n'), (["sbx_a"], {"value": "40"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD, RUN), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "a step's value": {**GOOD, "value": None},
            "exception in the code": {**GOOD, "error": "no error"},
            "2 s timeout": {**GOOD, "timeout": {"raised": True, "seconds": 0.4}},
            "state after the timeout": {**GOOD, "survived": None},
            "did not run in the sandbox": {**GOOD, "marker": "other-run"},
            "did not delete": {**GOOD, "state_after_cleanup": "running"},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r, RUN)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "smolagents_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.smolagents_executor(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "smolagents_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.smolagents_executor(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")


if __name__ == "__main__":
    unittest.main()
