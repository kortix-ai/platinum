"""Failure and discovery checks for the CI runner; no database or network."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("ci_api_tests", Path(__file__).with_name("ci-api-tests.py"))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "src").mkdir()
        (self.root / "scripts").mkdir()
        self.output = self.root / "output"
        self.output.mkdir()

    def file(self, name, content=""):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return name

    def test_discovery_covers_both_roots_and_new_files(self):
        files = [self.file("src/a.test.ts"), self.file("src/nested/b.int.test.ts"),
                 self.file("scripts/c.test.ts"), self.file("scripts/d.int.test.ts")]
        self.file("src/not-a-test.ts")
        all_files = runner.discover(self.root, "coverage")
        self.assertEqual(all_files, sorted(files))
        self.assertEqual(sorted(runner.discover(self.root, "unit") +
                                runner.discover(self.root, "integration")), all_files)
        shards = [runner.partition(all_files, i, 3) for i in (1, 2, 3)]
        self.assertEqual(sorted(sum(shards, [])), all_files)
        self.assertEqual(len(set(sum(shards, []))), len(all_files))

    def test_empty_inventory_and_bad_shards_fail(self):
        with self.assertRaises(ValueError):
            runner.discover(self.root, "unit")
        for shard, total in [(0, 3), (4, 3), (1, 0)]:
            with self.assertRaises(ValueError):
                runner.partition(["a"], shard, total)

    def test_assertion_failure_is_not_hidden_by_a_passing_file(self):
        bad = self.file("src/fail.test.ts", "import {test,expect} from 'bun:test'; test('bad',()=>expect(1).toBe(2));")
        good = self.file("src/pass.test.ts", "import {test,expect} from 'bun:test'; test('ok',()=>expect(1).toBe(1));")
        failed, _ = runner.run_file(self.root, bad, self.output, False, "bun")
        passed, _ = runner.run_file(self.root, good, self.output, False, "bun")
        self.assertNotEqual(failed["exit"], 0)
        self.assertEqual(passed["exit"], 0)
        self.assertEqual(passed["tests"], 1)

    def test_exit_zero_before_tests_is_a_failure(self):
        file = self.file("src/exit.test.ts", "process.exit(0);")
        result, text = runner.run_file(self.root, file, self.output, False, "bun")
        self.assertNotEqual(result["exit"], 0)
        self.assertIn("without a successful nonempty Bun test report", text)

    def test_printed_child_summary_cannot_hide_an_early_exit(self):
        file = self.file("src/exit-child.test.ts", "console.log('Ran 1 test across 1 file. [1ms]'); process.exit(0);")
        result, _ = runner.run_file(self.root, file, self.output, False, "bun")
        self.assertNotEqual(result["exit"], 0)

    def test_hung_process_fails_boundedly(self):
        file = self.file("src/hang.test.ts", "await Bun.sleep(60000);")
        result, _ = runner.run_file(self.root, file, self.output, False, "bun", timeout=0.2)
        self.assertEqual(result["exit"], 124)
        self.assertLess(result["seconds"], 5)

    def reports(self):
        files = [self.file("src/a.test.ts"), self.file("src/b.test.ts")]
        for shard in (1, 2):
            directory = self.output / str(shard)
            directory.mkdir()
            selected = runner.partition(files, shard, 2)
            (directory / "manifest.json").write_text(json.dumps({
                "lane": "coverage", "shard": shard, "shards": 2,
                "discovered": files, "selected": selected}))
            (directory / "results.json").write_text(json.dumps({"results": [
                {"file": file, "exit": 0, "tests": 1} for file in selected]}))

    def test_failed_or_empty_results_cannot_publish_coverage(self):
        self.reports()
        report = self.output / "1/results.json"
        for status, tests in [(1, 1), (0, 0)]:
            report.write_text(json.dumps({"results": [
                {"file": "src/a.test.ts", "exit": status, "tests": tests}]}))
            with self.assertRaises(ValueError):
                runner.verify_reports(self.root, "coverage", self.output, 2)

    def test_missing_shard_cannot_produce_a_complete_report(self):
        self.reports()
        runner.verify_reports(self.root, "coverage", self.output, 2)
        (self.output / "2/manifest.json").unlink()
        with self.assertRaises(ValueError):
            runner.verify_reports(self.root, "coverage", self.output, 2)

    def test_missing_or_duplicate_file_is_rejected(self):
        self.reports()
        report = self.output / "1/results.json"
        for results in [[], [{"file": "src/a.test.ts"}] * 2]:
            report.write_text(json.dumps({"results": results}))
            with self.assertRaises(ValueError):
                runner.verify_reports(self.root, "coverage", self.output, 2)

    def test_stale_manifest_does_not_hide_a_new_test(self):
        self.reports()
        self.file("scripts/new.test.ts")
        with self.assertRaises(ValueError):
            runner.verify_reports(self.root, "coverage", self.output, 2)


if __name__ == "__main__":
    unittest.main()
