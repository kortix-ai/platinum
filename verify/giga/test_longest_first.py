"""giga run --longest-first: the parallel pool starts the longest checks first (2026-11-13 lane heavy tier: 11.7 min
in registry order vs a 10.0 min floor at 4-wide)."""
import json
import os
import tempfile
import unittest
from types import SimpleNamespace

import giga


def C(i):
    return SimpleNamespace(id=i)


class LongestFirst(unittest.TestCase):
    def write(self, rows):
        fd, p = tempfile.mkstemp(suffix=".jsonl")
        with os.fdopen(fd, "w") as f:
            f.write(json.dumps({"header": True, "checks": [r[0] for r in rows]}) + "\n")
            f.write("not json\n")
            for c, ms in rows:
                f.write(json.dumps({"check": c, "status": "pass", "wall_ms": ms}) + "\n")
        self.addCleanup(os.unlink, p)
        return p

    def test_longest_first_and_unknown_checks_lead(self):
        p = self.write([("a", 1000), ("b", 281000), ("c", 50000), ("a", 3000)])
        got = [c.id for c in giga.longest_first([C("a"), C("b"), C("c"), C("new")], p)]
        self.assertEqual(got, ["new", "b", "c", "a"])          # a takes its slowest sample, 3000

    def test_an_unreadable_file_keeps_the_order(self):
        cs = [C("x"), C("y")]
        self.assertEqual(giga.longest_first(cs, "/nonexistent/run.jsonl"), cs)

    def test_the_flag_exists(self):
        import contextlib, io, sys
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit):
            sys.argv = ["giga.py", "run", "--help"]
            giga.main()
        self.assertIn("--longest-first", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
