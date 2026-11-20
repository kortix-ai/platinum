"""Local oracle tests for checks_compat_openai_agents; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_openai_agents as c
from core import Fail, REGISTRY, Skip

GOOD = {"exec_ms": 120, "exec": {"stdout": "from-options\n/workspace\n", "exit_code": 3}, "timeout": "ExecTimeoutError",
        "timeout_s": 1.08, "read": "giga-oai\n", "archive_bytes": 10240, "hydrated": "giga-oai\n"}


class OpenAIAgentsProvider(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.openai_agents_provider"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nCREATED sbx_b\nRESULT {"read": "x"}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a", "sbx_b"], {"read": "x"}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nTraceback ...\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_a_login_profile_banner_is_not_the_providers_output(self):
        # bench 2026-11-20, lane a25828b16: the conda template's login profile prints /opt/conda/bin/xz under `sh -lc`
        b = "/opt/conda/bin/xz\n"
        r = {**GOOD, "login_banner": b, "exec": {"stdout": b + "from-options\n/workspace\n", "exit_code": 3},
             "hydrated": b + "giga-oai\n"}
        self.assertEqual(c.flow_errors(r), [])
        self.assertEqual(len(c.flow_errors({**r, "hydrated": b + "wrong\n"})), 1)
        self.assertEqual(len(c.flow_errors({**GOOD, "hydrated": b + "giga-oai\n"})), 1)  # unrecorded banner stays an error

    def test_each_wrong_observation_is_named(self):
        cases = {
            "exec": {**GOOD, "exec": {"stdout": "\n/\n", "exit_code": 0}},
            "1 s timeout": {**GOOD, "timeout": "returned", "timeout_s": 5.1},
            "write then read": {**GOOD, "read": ""},
            "empty archive": {**GOOD, "archive_bytes": 0},
            "hydrate_workspace": {**GOOD, "hydrated": ""},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_venv_skips(self):
        with patch.object(c, "oai_python", return_value="/nonexistent/python"):
            with self.assertRaises(Skip):
                c.openai_agents_provider(Mock())

    def test_a_crashed_flow_fails_and_its_sandboxes_are_adopted(self):
        ctx = Mock()
        ctx.t.shape = (1, 1024, 10)
        done = Mock(returncode=1, stdout="CREATED sbx_a\n", stderr="Traceback\nImportError: nope\n")
        with patch.object(c, "oai_python", return_value=__file__), patch.object(c.subprocess, "run", return_value=done):
            with self.assertRaisesRegex(Fail, "ImportError: nope"):
                c.openai_agents_provider(ctx)
        ctx.adopt.assert_called_once_with("sbx_a")


if __name__ == "__main__":
    unittest.main()
