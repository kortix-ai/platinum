"""Local oracle tests for checks_compat_mastra; they do not replace the live check."""
import unittest
from unittest.mock import Mock, patch

import checks_compat_mastra as c
from core import REGISTRY, Skip

GOOD = {"start_ms": 900, "execute_ms": 60,
        "execute": {"exitCode": 3, "stdout": "hello mastra x1\n"},
        "timeout": {"exitCode": 124, "timedOut": True, "stdout": "before\n"},
        "managed": {"exitCode": 4, "stdout": "tick 1\ntick 2\ntick 3\n", "chunks": 3},
        "files": {"content": "giga-mastra\n", "listing": ["a.txt"], "via_shell": "giga-mastra\n", "workspace": True},
        "destroyed": True}


class MastraProvider(unittest.TestCase):
    def test_registered_as_light_correctness_compat(self):
        spec = REGISTRY["compat.mastra_provider"]
        self.assertEqual((spec.kind, spec.cost), ("correctness", "light"))

    def test_parse_flow_reads_created_ids_and_the_result(self):
        out = 'noise\nCREATED sbx_a\nRESULT {"destroyed": true}\n'
        self.assertEqual(c.parse_flow(out), (["sbx_a"], {"destroyed": True}))
        self.assertEqual(c.parse_flow("CREATED sbx_a\nError: boom\n"), (["sbx_a"], None))

    def test_a_correct_flow_has_no_errors(self):
        self.assertEqual(c.flow_errors(GOOD), [])

    def test_each_wrong_observation_is_named(self):
        cases = {
            "execute": {**GOOD, "execute": {"exitCode": 3, "stdout": "hello  \n"}},
            "1.5 s timeout": {**GOOD, "timeout": {"exitCode": 0, "timedOut": False, "stdout": "before\nafter\n"}},
            "managed process": {**GOOD, "managed": {**GOOD["managed"], "chunks": 1}},
            "file operations": {**GOOD, "files": {**GOOD["files"], "via_shell": ""}},
            "destroy": {**GOOD, "destroyed": False},
        }
        for word, r in cases.items():
            errs = c.flow_errors(r)
            self.assertEqual(len(errs), 1, word)
            self.assertIn(word, errs[0])

    def test_a_missing_provider_directory_skips(self):
        with patch.object(c, "mastra_dir", return_value="/nonexistent/mastra"):
            with self.assertRaises(Skip):
                c.mastra_provider(Mock())


if __name__ == "__main__":
    unittest.main()
