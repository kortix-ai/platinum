"""Distinct check coverage cannot be inflated by attempts, stale passes or other campaigns."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import loadlab as api


def plan(selected, ids):
    return {"selection": {"selected": selected, "excluded": [{"id": "outside", "reason": "separate fixture"}]},
            "jobs": [{"id": rid} if rid else {"state": "submitting"} for rid in ids]}


def record(rid, verdict, checks, state="done"):
    return {"id": rid, "state": state, "summary": {"verdict": verdict, "checks": checks}}


class CoverageTests(unittest.TestCase):
    def test_repetitions_are_not_extra_tests_and_failure_dominates_other_passing_runs(self):
        p = plan(["a", "b", "c", "d"], ["ll-one", "ll-two", "ll-three", "ll-queued"])
        rows = [record("ll-one", "PASS", {"a": {"pass": 10000}, "b": {"pass": 7}}),
                record("ll-two", "FAIL", {"a": {"fail": 1}, "c": {"skip": 15}}),
                record("ll-three", "INVALID", {"d": {"pass": 8}}),
                record("ll-queued", "PASS", {"c": {"pass": 10}}, state="queued")]
        result = api._campaign_coverage(p, rows)
        self.assertEqual(result["observed_checks"], ["a", "b", "d"])
        self.assertEqual(result["proven_checks"], ["b"])
        self.assertEqual(result["failed_checks"], ["a"])
        self.assertEqual(result["unproven_checks"], ["c", "d"])
        self.assertEqual(result["states"], {"done": 3, "queued": 1})
        self.assertEqual(result["verdicts"], {"PASS": 1, "FAIL": 1, "INVALID": 1})

    def test_other_campaign_passes_cannot_fill_missing_coverage(self):
        result = api._campaign_coverage(plan(["a"], ["ll-current"]), [
            record("ll-previous", "PASS", {"a": {"pass": 1}})])
        self.assertEqual(result["proven_checks"], [])
        self.assertEqual(result["unproven_checks"], ["a"])
        self.assertEqual(result["states"], {"missing": 1})

    def test_duplicate_receipts_and_definition_ids_never_inflate_counts(self):
        result = api._campaign_coverage(plan(["a", "a"], ["ll-one", "ll-one", None]), [
            record("ll-one", "PASS", {"a": {"pass": 5}})])
        self.assertEqual(result["selected_checks"], ["a"])
        self.assertEqual(result["proven_checks"], ["a"])
        self.assertEqual(result["planned_runs"], 3)
        self.assertEqual(result["accepted_runs"], 1)
        self.assertEqual(result["unconfirmed_runs"], 2)
        self.assertEqual(result["verdicts"], {"PASS": 1})

    def test_skips_and_failed_runner_stale_passes_remain_unproven(self):
        result = api._campaign_coverage(plan(["a", "b"], ["ll-skip", "ll-dead"]), [
            record("ll-skip", "INVALID", {"a": {"skip": 12}}),
            record("ll-dead", "PASS", {"b": {"pass": 4}}, state="failed")])
        self.assertEqual(result["proven_checks"], [])
        self.assertEqual(result["unproven_checks"], ["a", "b"])
        self.assertEqual(result["verdicts"], {"INVALID": 1, "UNPROVEN": 1})


class ManifestTests(unittest.TestCase):
    def test_bad_latest_manifest_never_silently_uses_an_older_healthy_plan(self):
        with tempfile.TemporaryDirectory() as root, patch.object(api, "ROOT", root):
            directory = Path(root, "nightly")
            directory.mkdir()
            (directory / "2026-01-manifest.json").write_text(json.dumps(plan(["old"], ["ll-old"])))
            (directory / "2026-02-manifest.json").write_text("{broken")
            with patch.object(api, "_run_record") as read:
                result = api._campaign_inventory()
            self.assertFalse(result["available"])
            self.assertEqual(result["manifest"], "2026-02-manifest.json")
            self.assertNotIn("proven_checks", result)
            read.assert_not_called()

    def test_manifest_receipt_cannot_read_outside_the_evidence_root(self):
        with tempfile.TemporaryDirectory() as root, patch.object(api, "ROOT", root):
            directory = Path(root, "nightly")
            directory.mkdir()
            (directory / "2026-01-manifest.json").write_text(json.dumps(plan(["a"], ["../other"])))
            with patch.object(api, "_run_record") as read:
                result = api._campaign_inventory()
            self.assertFalse(result["available"])
            read.assert_not_called()


if __name__ == "__main__":
    unittest.main()
