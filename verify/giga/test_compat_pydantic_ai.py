"""Local oracle tests for checks_compat_pydantic_ai; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_pydantic_ai as c
from core import Fail, REGISTRY, Skip

GOOD = {"working_dir": "/workspace", "execute_ms": 70,
        "execute": {"stdout": "hello pydantic-ai x1\n", "exit_code": 3},
        "managed": {"stderr": "managed x2\n", "exit_code": 4},
        "timeout": {"raised": True, "seconds": 2.1, "kept": True},
        "files": {"content": "giga-pai\n", "size": 9, "listing": ["a.txt"], "missing": "FileNotFoundError"},
        "agent_same_sandbox": True,
        "agent_tool_outputs": ["Created directory: app", "Wrote 29 chars (1 lines) to app/hi.py.",
                               "[stdout]\nhi from pydantic ai\n"]}


class PydanticAIBackend(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.pydantic_ai_backend"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nCREATED sbx_b\nRESULT {"read": "x"}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a", "sbx_b"], {"read": "x"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nTraceback ...\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "working_dir": {**GOOD, "working_dir": ""},
            "execute": {**GOOD, "execute": {"stdout": "hello  \n", "exit_code": 3}},
            "managed process": {**GOOD, "managed": {"stderr": "", "exit_code": 0}},
            "2 s timeout": {**GOOD, "timeout": {"raised": False}},
            "file operations": {**GOOD, "files": {**GOOD["files"], "missing": ""}},
            "run_command tool": {**GOOD, "agent_tool_outputs": ["Created directory: app"]},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])
        self.assertIn("same sandbox", c.flow_errors({**GOOD, "agent_same_sandbox": False})[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "pydantic_ai_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.pydantic_ai_backend(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "pydantic_ai_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.pydantic_ai_backend(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")


if __name__ == "__main__":
    unittest.main()
