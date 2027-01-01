"""Local oracle tests for checks_compat_openai_agents; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_deepagents as c
from core import Fail, REGISTRY, Skip

GOOD = {"execute_ms": 110, "execute": {"output": "hello\n", "exit_code": 3},
        "timeout": {"exit_code": 124, "seconds": 2.04, "kept": True},
        "files": {"upload_error": None, "content": "giga-da\n", "missing": "file_not_found"},
        "agent_tool_outputs": ["Updated file /workspace/app/hi.py", "hi from deep agents\n[Command succeeded with exit code 0]"]}


class OpenAIAgentsProvider(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.deepagents_backend"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nCREATED sbx_b\nRESULT {"read": "x"}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a", "sbx_b"], {"read": "x"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nTraceback ...\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "execute": {**GOOD, "execute": {"output": "", "exit_code": 0}},
            "2 s timeout": {**GOOD, "timeout": {"exit_code": 0, "seconds": 10.1, "kept": False}},
            "upload/download": {**GOOD, "files": {"upload_error": "invalid_path", "content": "", "missing": None}},
            "the agent's execute tool": {**GOOD, "agent_tool_outputs": ["Updated file /workspace/app/hi.py"]},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "deepagents_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.deepagents_backend(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "deepagents_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.deepagents_backend(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")



RUN = "20261223T020000-abcdef"
CLI_GOOD = {"create_ms": 1200, "workdir": "/workspace", "execute_ms": 80,
            "execute": {"output": "/workspace\n", "exit_code": 3},
            "attached": {"same_id": True, "output": f"{RUN}\n"}, "state_after_delete": "not_found"}


class DeepAgentsCLIProvider(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.deepagents_cli_provider"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.cli_flow_errors(CLI_GOOD, RUN), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "working directory": {**CLI_GOOD, "execute": {"output": "/\n", "exit_code": 3}},
            "attach": {**CLI_GOOD, "attached": {"same_id": True, "output": ""}},
            "did not delete": {**CLI_GOOD, "state_after_delete": "running"},
        }
        for word, r in cases.items():
            errs = c.cli_flow_errors(r, RUN)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "deepagents_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.deepagents_cli_provider(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "deepagents_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.deepagents_cli_provider(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")

if __name__ == "__main__":
    unittest.main()
