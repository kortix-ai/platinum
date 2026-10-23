"""Persisted partial banks expose failures without inventing terminal qualification."""
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import benchmark_catalog
import benchmark_inventory
import benchmark_plan
import benchmark_receipts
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
            # Local passes cannot qualify a case across all eight required loads.
            self.assertEqual(coverage["unproven_cases"], len(definitions) - 70)
            self.assertEqual(tuple(map(len, measured)), (102, 0, 70))
            observed_load = next(row for row in details["loads"] if row["run_id"] == "ll-partial-0")
            self.assertFalse(observed_load["qualified"])
            self.assertEqual(observed_load["failed_cases"], 70)
            self.assertEqual(observed_load["passed_cases"], 32)
            self.assertEqual(observed_load["unproven_cases"], len(definitions) - 102)
            self.assertTrue(details["failures"])
            cases = details["case_inventory"]
            self.assertEqual({row["id"] for row in cases["rows"]}, {row["case_id"] for row in definitions})
            self.assertEqual(sum(row["status"] == "FAIL" for row in cases["rows"]), coverage["failed_cases"])
            self.assertEqual(sum(row["status"] == "PASS" for row in cases["rows"]), coverage["passed_cases"])
            self.assertEqual(sum(row["status"] == "UNPROVEN" for row in cases["rows"]), coverage["unproven_cases"])
            self.assertEqual(sum(row["execution"] == "observed" for row in cases["rows"]), coverage["executed_cases"])
            local_pass = cases["rows"][70]
            self.assertEqual(local_pass["status"], "UNPROVEN")
            self.assertEqual((local_pass["observed_loads"], local_pass["passed_loads"]), (1, 0))
            self.assertEqual(len(local_pass["observations"]), 1)
            self.assertEqual(local_pass["observations"][0]["run_id"], "ll-partial-0")
            self.assertEqual(local_pass["observations"][0]["status"], "pass")
            self.assertFalse(local_pass["observations"][0]["qualified"])
            missing = cases["rows"][102]
            self.assertEqual(missing["execution"], "not_recorded")
            self.assertIsNone(missing["observed_loads"])
            self.assertEqual(missing["observations"], [])
            self.assertFalse(any(root.glob("*/summary.json")))

            # A source read failure is unknown, never a fabricated zero failure count.
            bank_path.write_text("{broken")
            unavailable, measured, _details = benchmark_inventory._coverage(root, catalog, definitions)
            self.assertFalse(unavailable["available"])
            self.assertIsNone(measured)
            for key in ("executed_cases", "passed_cases", "failed_cases", "unproven_cases",
                        "executed_observations", "passed_observations"):
                self.assertIsNone(unavailable[key])
            self.assertEqual({row["id"] for row in _details["case_inventory"]["rows"]},
                             {row["case_id"] for row in definitions})
            for row in _details["case_inventory"]["rows"]:
                self.assertEqual(row["status"], "UNPROVEN")
                self.assertEqual(row["execution"], "unavailable")
                self.assertIsNone(row["observed_loads"])
                self.assertIsNone(row["passed_loads"])
                self.assertIsNone(row["failed_loads"])

    def test_definitions_without_receipts_are_not_unexecuted_zeros(self):
        with tempfile.TemporaryDirectory() as temporary:
            coverage, measured, details = benchmark_inventory._coverage(
                Path(temporary), benchmark_catalog.describe(), dynamic_cases.catalog())
        self.assertEqual(coverage["executed_cases"], 0)
        self.assertEqual(len(measured[0]), 0)
        cases = details["case_inventory"]
        self.assertEqual({row["id"] for row in cases["rows"]}, {row["case_id"] for row in dynamic_cases.catalog()})
        self.assertIsNone(cases["cohort_id"])
        self.assertEqual(cases["availability"], "partial")
        for row in cases["rows"]:
            self.assertEqual(row["status"], "UNPROVEN")
            self.assertEqual(row["execution"], "not_recorded")
            self.assertIsNone(row["observed_loads"])
            self.assertIsNone(row["passed_loads"])
            self.assertIsNone(row["failed_loads"])
            self.assertEqual(row["observations"], [])

    @staticmethod
    def _record(definition, **changes):
        return {"case_id": definition["case_id"], "oracle_id": definition["oracle_id"],
                "definition_sha256": definition["definition_sha256"], "status": "pass", "executed": True,
                "oracle_verified": True, "rep": 0, "t": [101.0, 109.0],
                "evidence_sha256": "sha256:" + "a" * 64,
                "cleanup": {"status": "pass", "pending_operations": [], "quarantined": []}, **changes}

    @staticmethod
    def _bank(records):
        return {"case_set_id": dynamic_cases.CASE_SET_ID,
                "case_set_sha256": dynamic_cases.bank_sha256(), "results": records,
                "cleanup": {"status": "pass", "remaining_sandboxes": 0, "remaining_snapshots": 0}}

    def test_duplicate_and_foreign_definitions_cannot_confer_credit_or_copy_payloads(self):
        definitions = dynamic_cases.catalog()
        spec = {"dynamic_cases": {"case_set_sha256": dynamic_cases.bank_sha256()}}
        records = [self._record(definitions[0]), self._record(definitions[0]),
                   self._record(definitions[1], oracle_id="foreign-secret"),
                   self._record(definitions[2], definition_sha256="foreign-secret"),
                   self._record(definitions[3], status="fail", oracle_verified=False, detail="foreign-secret"),
                   self._record(definitions[4], status={"malformed": "foreign-secret"})]
        bank = self._bank(records)
        observed = benchmark_inventory._sets(spec, bank, {"running_window": [100.0, 110.0]})
        facts = benchmark_inventory._case_observations(
            bank, observed, load_id="exact-load", run_id="ll-exact", qualified=True,
            definitions={row["case_id"]: row for row in definitions})
        for definition in definitions[:3]:
            self.assertNotIn(definition["case_id"], observed[1])
            self.assertNotIn(definition["case_id"], observed[3])
        self.assertFalse(facts[definitions[0]["case_id"]]["qualified"])
        self.assertNotIn(definitions[1]["case_id"], facts)
        self.assertNotIn(definitions[2]["case_id"], facts)
        self.assertEqual(facts[definitions[3]["case_id"]]["status"], "fail")
        self.assertEqual(facts[definitions[4]["case_id"]]["status"], "unproven")
        self.assertNotIn("foreign-secret", json.dumps(facts))
        foreign_bank = self._bank([self._record(definitions[0])])
        foreign_bank["case_set_sha256"] = "foreign-secret"
        observed = benchmark_inventory._sets(spec, foreign_bank, {"running_window": [100.0, 110.0]})
        facts = benchmark_inventory._case_observations(
            foreign_bank, observed, load_id="exact-load", run_id="ll-exact", qualified=True,
            definitions={row["case_id"]: row for row in definitions})
        self.assertEqual(observed[1], set())
        self.assertFalse(facts[definitions[0]["case_id"]]["qualified"])
        self.assertNotIn("foreign-secret", json.dumps(facts))

    def test_failure_precedence_and_all_load_pass_project_coverage_sets(self):
        definitions = dynamic_cases.catalog()
        ids = {row["case_id"] for row in definitions}
        required = benchmark_catalog.describe()["decision"]["required_load_ids"]
        failed = definitions[0]["case_id"]
        partial = definitions[1]["case_id"]
        sets = {lid: (set(ids), set(ids), set()) for lid in required}
        # Retain a fail alongside passing observations in other loads: it wins.
        sets[required[-1]][2].add(failed)
        sets[required[-1]][1].discard(partial)
        coverage = {"available": True, "cohort_id": "exact-cohort"}
        cases = benchmark_inventory._case_inventory(
            definitions, required, coverage, sets, dict.fromkeys(required), {})
        by_id = {row["id"]: row for row in cases["rows"]}
        self.assertEqual(by_id[failed]["status"], "FAIL")
        self.assertEqual(by_id[partial]["status"], "UNPROVEN")
        self.assertEqual(sum(row["status"] == "PASS" for row in cases["rows"]), len(ids) - 2)
        self.assertEqual(sum(row["status"] == "FAIL" for row in cases["rows"]), 1)
        unavailable = benchmark_inventory._case_inventory(
            definitions, required, {**coverage, "available": False, "unavailable_reason": "ambiguous manifest"},
            sets, dict.fromkeys(required), {})
        self.assertTrue(all(row["status"] == "UNPROVEN" and row["passed_loads"] is None
                            for row in unavailable["rows"]))

    def test_unexecuted_requires_terminal_whole_selection_accounting(self):
        definitions = dynamic_cases.catalog()
        records = [self._record(row, status="skip", executed=False, oracle_verified=False) for row in definitions]
        bank = self._bank(records)
        bank["coverage"] = {"selected": len(definitions), "completed": len(definitions)}
        spec = {"dynamic_cases": {"case_set_sha256": dynamic_cases.bank_sha256()}}
        complete = benchmark_inventory._blocker_sets(spec, bank, canonical=True, terminal=True)
        running = benchmark_inventory._blocker_sets(spec, bank, canonical=True, terminal=False)
        self.assertTrue(complete["authoritative"])
        self.assertFalse(running["authoritative"])
        required = benchmark_catalog.describe()["decision"]["required_load_ids"]
        sets = {lid: (set(), set(), set()) for lid in required}
        cases = benchmark_inventory._case_inventory(
            definitions, required, {"available": True, "cohort_id": "terminal"}, sets,
            dict.fromkeys(required, complete), {})
        self.assertTrue(all(row["execution"] == "unexecuted" and row["observed_loads"] == 0
                            and row["status"] == "UNPROVEN" for row in cases["rows"]))
        bank["results"].pop()
        bank["coverage"]["completed"] = len(bank["results"])
        bank["coverage"]["selected"] = len(bank["results"])
        partial = benchmark_inventory._blocker_sets(spec, bank, canonical=True, terminal=True)
        self.assertFalse(partial["authoritative"])
        cases = benchmark_inventory._case_inventory(
            definitions, required, {"available": True, "cohort_id": "partial"}, sets,
            dict.fromkeys(required, partial), {})
        self.assertTrue(all(row["execution"] == "not_recorded" and row["observed_loads"] is None
                            for row in cases["rows"]))

    def test_prior_oracle_pass_is_not_reconstructed_from_cleanup(self):
        definitions = dynamic_cases.catalog()
        records = [
            self._record(definitions[0], status="error", oracle_verified=False, oracle_outcome="pass",
                         cleanup={"status": "error"}),
            self._record(definitions[1], status="error", oracle_verified=False,
                         cleanup={"status": "error"}, detail="old cleanup text claims a pass")]
        spec = {"dynamic_cases": {"case_set_sha256": dynamic_cases.bank_sha256()}}
        bank = self._bank(records)
        blockers = benchmark_inventory._blocker_sets(spec, bank, canonical=True, terminal=True)
        observed = benchmark_inventory._sets(spec, bank, {})
        facts = benchmark_inventory._case_observations(
            bank, observed, load_id="exact-load", run_id="ll-exact", qualified=False,
            definitions={row["case_id"]: row for row in definitions}, blockers=blockers)
        self.assertIn("Explicit prior oracle pass", facts[definitions[0]["case_id"]]["detail"])
        self.assertIn("prior oracle outcome is unknown", facts[definitions[1]["case_id"]]["detail"])
        self.assertTrue(all(not row["qualified"] and row["status"] == "error" for row in facts.values()))

    def test_workflow_records_are_safe_facts_not_product_certification(self):
        spec = {"workflows": ["W1", "W5"], "journey_reps": {"W1": 20}, "reps": 3}
        summary = {"evidence": {"workflows": {
            "W1": {"repetitions": [{"status": "pass", "wall_ms": 12.5, "t": [101, 102],
                                    "detail": "foreign-secret", "steps": {"payload": "foreign-secret"}},
                                   None, {"status": {}, "wall_ms": "foreign-secret", "t": [4, 2]}]},
            "W5": {"repetitions": {"payload": "foreign-secret"}}}}}
        facts = benchmark_inventory._workflow_observations(spec, summary, load_id="exact-load", run_id="ll-exact")
        self.assertEqual(set(facts), {"W1"})
        self.assertEqual(facts["W1"]["requested_repetitions"], 20)
        self.assertEqual([row["status"] for row in facts["W1"]["repetitions"]], ["pass", "unknown", "unknown"])
        self.assertIsNone(facts["W1"]["repetitions"][2]["wall_ms"])
        self.assertIsNone(facts["W1"]["repetitions"][2]["observed_at"])
        projected = benchmark_inventory._workflow_inventory(
            {"available": True, "cohort_id": "exact-cohort"}, ["exact-load"], {"W1": [facts["W1"]]})
        self.assertEqual(len(projected["rows"]), 16)
        self.assertTrue(all(row["status"] == "UNPROVEN" for row in projected["rows"]))
        self.assertNotIn("foreign-secret", json.dumps(projected))


class HistoricalMembershipInventoryTests(unittest.TestCase):
    """Saved membership survives reader drift without becoming current proof."""

    def _fixture(self, root, *, pinned=False):
        catalog = benchmark_catalog.describe()
        # One ID still exists today, one has disappeared, and one old definition
        # shares an ID with a current definition. None gains current parameters.
        current = dynamic_cases.catalog()
        required = [
            {key: row[key] for key in ("case_id", "oracle_id", "definition_sha256")}
            for row in current[:6]]
        required[1] = {"case_id": "retired.case.unknown", "oracle_id": "retired/oracle",
                       "definition_sha256": "sha256:" + "1" * 64}
        required[2]["definition_sha256"] = "sha256:" + "2" * 64
        digest = benchmark_receipts.decision.content_sha256(required)
        source = {"case_set_id": dynamic_cases.CASE_SET_ID, "case_set_sha256": digest,
                  "catalog_sha256": catalog["catalog_sha256"],
                  "instrument_sha256": benchmark_plan.instrument_sha256(),
                  "source_sha256": "sha256:" + "3" * 64}
        pin_id = None
        if pinned:
            pin_manifest = {"source": source, "required_cases": required}
            pin_hash = benchmark_receipts.decision.content_sha256(pin_manifest)
            pin_id = pin_hash.removeprefix("sha256:")
            folder = root / "benchmarks" / "pins"
            folder.mkdir(parents=True)
            (folder / (pin_id + ".json")).write_text(json.dumps(
                {"manifest": pin_manifest, "manifest_sha256": pin_hash}))
        jobs = []
        for index, (lid, payload) in enumerate(benchmark_plan.fixed_load_payloads().items()):
            spec = {**payload, "dynamic_cases": {**payload["dynamic_cases"], "case_set_sha256": digest}}
            if pin_id:
                spec["benchmark_pin_id"] = pin_id
            rid = f"ll-historical-{index}"
            folder = root / rid
            folder.mkdir()
            records = [PartialBankInventoryTests._record(row, status="fail" if i == 1 else "pass",
                                                        oracle_verified=i != 1)
                       for i, row in enumerate(required[:3])]
            bank = {"case_set_id": dynamic_cases.CASE_SET_ID, "case_set_sha256": digest,
                    "results": records, "coverage": {"selected": 6, "completed": 3}}
            for name, value in (("spec", spec), ("status", {"state": "done"}),
                                ("dynamic-cases", bank), ("summary", {"verdict": "PASS",
                                 "running_window": [100, 110], "evidence": {"source": source}})):
                (folder / (name + ".json")).write_text(json.dumps(value))
            jobs.append({"id": rid, "preset": lid, "state": "done", "spec": spec})
        nightly = root / "nightly"
        nightly.mkdir()
        manifest = {"id": "historical-cohort", "cohort_kind": catalog["decision"]["id"],
                    "jobs": jobs, "benchmark_profile": {"feature_ids": []}, "benchmark_source": source}
        path = nightly / "2026-10-23-manifest.json"
        path.write_text(json.dumps(manifest))
        return path, manifest, required

    def test_sparse_history_preserves_unknown_failures_without_current_definitions_or_credit(self):
        import loadlab_engine
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            _path, _manifest, required = self._fixture(root)
            value = benchmark_inventory.inventory(root, loadlab_engine._load_all())
        coverage, cases = value["coverage"], value["case_inventory"]
        self.assertTrue(coverage["available"])
        self.assertEqual(coverage["definitions_scope"], "historical")
        self.assertEqual(coverage["defined_cases"], 6)
        self.assertEqual(coverage["current_defined_cases"], len(dynamic_cases.catalog()))
        self.assertEqual(coverage["required_observations"], 48)
        self.assertEqual((coverage["executed_cases"], coverage["failed_cases"], coverage["passed_cases"],
                          coverage["unproven_cases"], coverage["executed_observations"],
                          coverage["passed_observations"]), (3, 1, 0, 5, 24, 0))
        self.assertEqual(cases["membership"]["availability"], "partial")
        self.assertEqual(cases["membership"]["definitions_availability"], "unavailable")
        self.assertEqual(cases["membership"]["recovered_case_ids"], 3)
        by_id = {row["id"]: row for row in cases["rows"]}
        self.assertEqual(set(by_id), {row["case_id"] for row in required[:3]})
        self.assertEqual(by_id["retired.case.unknown"]["status"], "FAIL")
        for row in by_id.values():
            for field in ("family_id", "family_name", "feature_id", "inputs", "oracle"):
                self.assertIsNone(row[field])
            self.assertEqual(row["execution"], "observed")
            self.assertFalse(any(fact["qualified"] for fact in row["observations"]))
            self.assertEqual(row["passed_loads"], 0)
        self.assertFalse(any(row["qualified"] for row in value["loads"]))
        self.assertTrue(all(row["passed_cases"] is None for row in value["loads"]))
        self.assertTrue(all(row["executed"] is None and row["failed"] is None
                            for row in value["case_families"]))
        self.assertTrue(all(row["coverage"]["executed"] is None for row in value["features"]))
        self.assertEqual(value["case_set"]["required_cases"], len(dynamic_cases.catalog()))
        self.assertFalse(value["optimization"]["eligible"])
        self.assertIsNone(value["optimization"]["metric"])

    def test_linked_immutable_pin_recovers_unobserved_ids_not_historical_definitions(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            _path, _manifest, required = self._fixture(root, pinned=True)
            coverage, measured, details = benchmark_inventory._coverage(
                root, benchmark_catalog.describe(), dynamic_cases.catalog())
        self.assertTrue(coverage["available"])
        self.assertEqual(coverage["membership"]["availability"], "available")
        self.assertEqual(coverage["membership"]["recovered_case_ids"], 6)
        self.assertEqual(tuple(map(len, measured)), (3, 0, 1))
        rows = {row["id"]: row for row in details["case_inventory"]["rows"]}
        self.assertEqual(set(rows), {row["case_id"] for row in required})
        self.assertTrue(all(rows[row["case_id"]]["execution"] == "not_recorded"
                            and rows[row["case_id"]]["observed_loads"] is None for row in required[3:]))
        self.assertTrue(all(row["oracle"] is None for row in rows.values()))

    def test_malformed_or_ambiguous_history_is_unavailable_not_reinterpreted_as_current(self):
        mutations = ("missing_source", "invalid_source", "bank_identity", "spec_identity",
                     "manifest_spec", "selected_count", "duplicate", "conflicting_definition",
                     "completed_count", "malformed_status", "corrupt_pin")
        for mutation in mutations:
            with self.subTest(mutation=mutation), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                path, manifest, _required = self._fixture(root, pinned=mutation == "corrupt_pin")
                folder = root / manifest["jobs"][0]["id"]
                bank_path = folder / "dynamic-cases.json"
                bank = json.loads(bank_path.read_text())
                if mutation == "missing_source":
                    manifest.pop("benchmark_source")
                elif mutation == "invalid_source":
                    manifest["benchmark_source"]["case_set_sha256"] = "invalid"
                elif mutation == "bank_identity":
                    bank["case_set_sha256"] = "sha256:" + "4" * 64
                elif mutation == "spec_identity":
                    spec_path = folder / "spec.json"
                    spec = json.loads(spec_path.read_text())
                    spec["dynamic_cases"]["case_set_sha256"] = "sha256:" + "4" * 64
                    spec_path.write_text(json.dumps(spec))
                elif mutation == "manifest_spec":
                    manifest["jobs"][0]["spec"]["dynamic_cases"]["selection"] = "subset"
                elif mutation == "selected_count":
                    bank["coverage"]["selected"] = 7
                elif mutation == "duplicate":
                    bank["results"].append(bank["results"][0])
                    bank["coverage"]["completed"] = 4
                elif mutation == "conflicting_definition":
                    bank["results"][0]["definition_sha256"] = "sha256:" + "4" * 64
                elif mutation == "completed_count":
                    bank["coverage"]["completed"] = 4
                elif mutation == "malformed_status":
                    bank["results"][0]["status"] = "maybe"
                elif mutation == "corrupt_pin":
                    pin_path = next((root / "benchmarks" / "pins").iterdir())
                    pin = json.loads(pin_path.read_text())
                    pin["manifest"]["required_cases"].pop()
                    pin_path.write_text(json.dumps(pin))
                path.write_text(json.dumps(manifest))
                bank_path.write_text(json.dumps(bank))
                coverage, measured, details = benchmark_inventory._coverage(
                    root, benchmark_catalog.describe(), dynamic_cases.catalog())
                self.assertFalse(coverage["available"])
                self.assertIsNone(measured)
                self.assertTrue(all(coverage[key] is None for key in benchmark_inventory._MEASUREMENTS))
                self.assertFalse(any(row["qualified"] for row in details["loads"]))
                self.assertTrue(all(row["status"] == "UNPROVEN" and row["passed_loads"] is None
                                    for row in details["case_inventory"]["rows"]))


if __name__ == "__main__":
    unittest.main()
