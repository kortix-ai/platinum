"""Local oracle tests for checks_compat_adk; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_adk as c
from core import Fail, REGISTRY, Skip

GOOD = {"execute_ms": 70,
        "execute": {"stdout": "hello adk /workspace\n", "exit_code": 3},
        "managed": {"stderr": "managed\n", "exit_code": 4},
        "timeout": {"timed_out": True, "exit_code": 124, "kept": True, "seconds": 2.1},
        "files": {"content": "giga-adk\n", "listing": ["a.txt"], "missing": "FileNotFoundError"},
        "agent_calls": [
            {"name": "write_file_to_platinum", "response": {"status": "ok", "path": "/workspace/app/hi.py", "bytes": 21}},
            {"name": "execute_code_in_platinum", "response": {"status": "ok", "exit_code": 0, "stdout": "['hi.py']\n", "stderr": ""}},
            {"name": "Execute", "response": {"status": "ok", "stdout": "hi from adk\n"}},
            {"name": "list_files_in_platinum", "response": {"status": "ok", "path": "/workspace/app",
                                                            "entries": [{"name": "hi.py", "type": "file", "size": 21}]}},
        ],
        "agent_same_sandbox": True,
        "state_after_close": "not_found",
        "deleted_on_close": True}


class ADKPlugin(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.adk_plugin"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nCREATED sbx_b\nRESULT {"read": "x"}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a", "sbx_b"], {"read": "x"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nTraceback ...\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_each_wrong_observation_is_named(self):
        calls = GOOD["agent_calls"]
        cases = {
            "execute": {**GOOD, "execute": {"stdout": "hello  /\n", "exit_code": 3}},
            "managed process": {**GOOD, "managed": {"stderr": "", "exit_code": 0}},
            "2 s timeout": {**GOOD, "timeout": {"timed_out": False}},
            "file operations": {**GOOD, "files": {**GOOD["files"], "missing": ""}},
            "tool calls": {**GOOD, "agent_calls": calls[:2]},
            "same sandbox": {**GOOD, "agent_same_sandbox": False},
            "did not delete": {**GOOD, "deleted_on_close": False, "state_after_close": "running"},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])
        failed_call = [*calls[:2], {"name": "Execute", "response": {"status": "error", "error": "boom"}}, calls[3]]
        self.assertIn("all ok", c.flow_errors({**GOOD, "agent_calls": failed_call})[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "adk_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.adk_plugin(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "adk_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.adk_plugin(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")


if __name__ == "__main__":
    unittest.main()
