"""Run browser-side health evidence invariants in the blocking Giga discovery."""
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

PANEL = Path(__file__).resolve().parents[2] / "research_notes" / "autoeng-loop"
sys.path.insert(0, str(PANEL))
import benchboard


class OperationalHealthTests(unittest.TestCase):
    def test_snapshot_and_smoke_freshness_invariants(self):
        # board_check executes explicit stale/future/empty/partial/skipped and
        # invalid-counter cases against the actual rendered page functions.
        with tempfile.TemporaryDirectory(prefix="panel-health-") as folder:
            root = Path(folder)
            data, script = root / "data.json", root / "board.js"
            data.write_text("{}\n")
            script.write_text("\n".join(re.findall(r"<script\b[^>]*>(.*?)</script>", benchboard.HTML, re.S)))
            result = subprocess.run(["bun", str(PANEL / "board_check.js"), str(data), str(script)],
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
