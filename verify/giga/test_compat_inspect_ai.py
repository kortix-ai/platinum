"""Local oracle tests for checks_compat_inspect_ai; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_inspect_ai as c
from core import Fail, REGISTRY, Skip

GOOD = {"status": "success", "error": None, "id": "sbx_a", "exec_ms": 90,
        "exec": {"stdout": "from stdin\ninspect\n", "returncode": 3},
        "managed": {"stderr": "managed\n", "returncode": 4},
        "timeout": {"raised": True, "reason": "command", "kept": True, "seconds": 2.2},
        "exec_remote": {"stdout": "remote\n", "returncode": 5},
        "binary_round_trip": True, "missing": "FileNotFoundError",
        "score": "C", "tool_outputs": ["giga-inspect\nLinux\n"], "state_after_eval": "not_found"}


class InspectSandbox(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.inspect_ai_sandbox"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nRESULT {"status": "success"}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a"], {"status": "success"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nTraceback ...\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "did not succeed": {**GOOD, "status": "error"},
            "exec:": {**GOOD, "exec": {"stdout": "inspect\n", "returncode": 3}},
            "managed process": {**GOOD, "managed": {"stderr": "", "returncode": 0}},
            "2 s timeout": {**GOOD, "timeout": {"raised": True, "reason": "no_response", "kept": True, "seconds": 2}},
            "file operations": {**GOOD, "missing": "no error"},
            "tools server": {**GOOD, "exec_remote": {"stdout": "", "returncode": 1}},
            "bash tool": {**GOOD, "tool_outputs": ["cat: note.txt: No such file"]},
            "not deleted": {**GOOD, "state_after_eval": "running"},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "inspect_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.inspect_ai_sandbox(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "inspect_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.inspect_ai_sandbox(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")


if __name__ == "__main__":
    unittest.main()
