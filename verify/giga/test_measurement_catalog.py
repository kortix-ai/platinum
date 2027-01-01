"""Measurement receipts must not select only successes or fabricate legacy evidence."""
import unittest

import loadlab as api


def receipt(rid, ended, verdict="PASS", state="done", evidence=None):
    return {"id": rid, "ended": ended, "state": state,
            "summary": {"verdict": verdict, **({"evidence": evidence} if evidence is not None else {})}}


class MeasurementInventoryTests(unittest.TestCase):
    def test_latest_failure_remains_a_measurement_not_hidden_by_older_passes(self):
        rows = [receipt("old-pass", 10, evidence={"version": 1, "requests": {"n": 200}}),
                receipt("new-fail", 20, "FAIL", evidence={"version": 1, "requests": {"n": 7}})]
        result = api._measurement_inventory(rows)
        self.assertEqual([r["id"] for r in result["runs"]], ["new-fail", "old-pass"])
        self.assertEqual([r["summary"]["evidence"]["requests"]["n"] for r in result["runs"]], [7, 200])
        self.assertEqual(result["runs"][0]["summary"]["verdict"], "FAIL")

    def test_legacy_unknown_schema_and_active_partial_cannot_claim_new_measurements(self):
        rows = [receipt("legacy", 20), receipt("unsupported", 30, evidence={"version": 2}),
                receipt("active", 40, state="running", evidence={"version": 1})]
        result = api._measurement_inventory(rows)
        self.assertFalse(result["available"])
        self.assertEqual(result["runs"], [])
        self.assertEqual(result["legacy_or_unavailable_runs"], 2)

    def test_failed_or_stopped_runner_keeps_evidence_without_becoming_pass(self):
        rows = [receipt("stopped", 50, "INVALID", "stopped", {"version": 1}),
                receipt("crashed", 60, "FAIL", "failed", {"version": 1})]
        result = api._measurement_inventory(rows)
        self.assertEqual([(r["id"], r["state"], r["summary"]["verdict"]) for r in result["runs"]],
                         [("crashed", "failed", "FAIL"), ("stopped", "stopped", "INVALID")])


if __name__ == "__main__":
    unittest.main()
