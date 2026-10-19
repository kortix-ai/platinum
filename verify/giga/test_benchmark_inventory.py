"""Persisted partial banks expose failures without inventing terminal qualification."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import benchmark_catalog
import benchmark_inventory
import benchmark_plan
import dynamic_cases


class PartialBankInventoryTests(unittest.TestCase):
    def test_running_bank_reports_execution_and_failure_before_terminal_summary(self):
        catalog = benchmark_catalog.describe()
        definitions = dynamic_cases.catalog()
        loads = benchmark_plan.fixed_load_payloads()
        rows = []
        for index, definition in enumerate(definitions[:102]):
            cid = definition["case_id"]
            rows.append({"case_id": cid, "oracle_id": definition["oracle_id"],
                         "definition_sha256": definition["definition_sha256"],
                         "status": "fail" if index < 70 else "pass", "executed": True,
                         "oracle_verified": index >= 70, "rep": 0, "t": [101.0, 109.0],
                         "evidence_sha256": "sha256:" + hashlib.sha256(cid.encode()).hexdigest(),
                         "cleanup": {"status": "pass", "pending_operations": [], "quarantined": []}})
        bank = {"case_set_id": dynamic_cases.CASE_SET_ID,
                "case_set_sha256": dynamic_cases.bank_sha256(), "results": rows}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            nightly = root / "nightly"
            nightly.mkdir()
            jobs = []
            for index, (lid, spec) in enumerate(loads.items()):
                rid = f"ll-partial-{index}"
                jobs.append({"preset": lid, "id": rid, "state": "submitted"})
                folder = root / rid
                folder.mkdir()
                (folder / "spec.json").write_text(json.dumps(spec))
                (folder / "status.json").write_text(json.dumps({"state": "running" if index == 0 else "queued"}))
                if index == 0:
                    bank_path = folder / "dynamic-cases.json"
                    bank_path.write_text(json.dumps(bank))
            manifest = {"id": "partial-bank", "cohort_kind": catalog["decision"]["id"],
                        "benchmark_profile": {"feature_ids": []}, "jobs": jobs}
            (nightly / "2026-10-19-manifest.json").write_text(json.dumps(manifest))

            coverage, measured, details = benchmark_inventory._coverage(root, catalog, definitions)
            self.assertTrue(coverage["available"])
            self.assertEqual(coverage["required_loads"], 8)
            self.assertEqual(coverage["executed_cases"], 102)
            self.assertEqual(coverage["executed_observations"], 102)
            self.assertEqual(coverage["failed_cases"], 70)
            self.assertEqual(coverage["passed_cases"], 0)
            self.assertEqual(coverage["passed_observations"], 0)
            # The 32 local passes still lack all-eight-load terminal authority:
            # cohort unproven is 458, not the raw bank's 426 unobserved cases.
            self.assertEqual(coverage["unproven_cases"], 458)
            self.assertEqual(tuple(map(len, measured)), (102, 0, 70))
            observed_load = next(row for row in details["loads"] if row["run_id"] == "ll-partial-0")
            self.assertFalse(observed_load["qualified"])
            self.assertEqual(observed_load["failed_cases"], 70)
            self.assertEqual(observed_load["passed_cases"], 32)
            self.assertEqual(observed_load["unproven_cases"], 426)
            self.assertTrue(details["failures"])
            self.assertFalse(any(root.glob("*/summary.json")))

            # A source read failure is unknown, never a fabricated zero failure count.
            bank_path.write_text("{broken")
            unavailable, measured, _details = benchmark_inventory._coverage(root, catalog, definitions)
            self.assertFalse(unavailable["available"])
            self.assertIsNone(measured)
            for key in ("executed_cases", "passed_cases", "failed_cases", "unproven_cases",
                        "executed_observations", "passed_observations"):
                self.assertIsNone(unavailable[key])


if __name__ == "__main__":
    unittest.main()
