"""Synthetic offline receipt falsification, not live load/correctness certification."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from functools import lru_cache

import loadlab_decision as decision
import benchmark_catalog
import benchmark_plan
import benchmark_receipts
import dynamic_cases
import loadlab_variations as variations
import loadlab_identity as identity_evidence


def digest(value):
    return decision.content_sha256(value)


def runtime_snapshot(arm, start, end):
    """A complete synthetic endpoint observation, never an observe() stub."""
    return {"schema_version": 1, "observed_at": start, "completed_at": end,
            "control_plane_version": "git:" + ("a" if arm == "reference" else "b") * 40,
            "hosts": {"host-a": {
                "boot_id": "11111111-2222-3333-4444-555555555555", "kernel_release": "6.12.0",
                "agent_invocation_id": "1" * 32, "agent_main_pid": 123,
                "agent_executable_stat": "1:2:100:fixture-mtime:fixture-ctime",
                "agent_executable_sha256": digest({"binary": arm}).removeprefix("sha256:")}},
            "errors": []}


@lru_cache(maxsize=2)
def _experiment_template(feature_ids=()):
    """Real full bank and all eight compiled loads; only observations are synthetic."""
    catalog = benchmark_catalog.describe()
    source = {"source_sha256": digest("synthetic-detector-source"), "instrument_sha256": benchmark_plan.instrument_sha256()}
    source.update(catalog_sha256=catalog["catalog_sha256"], case_set_id=dynamic_cases.CASE_SET_ID,
                  case_set_sha256=dynamic_cases.bank_sha256())
    cases = [{key: row[key] for key in ("case_id", "oracle_id", "definition_sha256")}
             for row in dynamic_cases.catalog()]
    journey = benchmark_plan.journey_definition()
    loads = [{"load_id": sid, "payload": spec, "payload_sha256": variations.payload_sha256(spec)}
             for sid, spec in benchmark_plan.fixed_load_payloads(feature_ids=feature_ids).items()]
    manifest = {"schema_version": 1, "decision_id": decision.DECISION_ID,
                "load_space_id": variations.LOAD_SPACE_ID, "source": source, "loads": loads, "feature_ids": list(feature_ids),
                "required_cases": cases, "repeats": 1, "minimum_samples_per_load": 20, "journey": journey,
                "arms": {arm: {"product_identity": identity_evidence.signature(runtime_snapshot(arm, 0, 1))}
                         for arm in ("reference", "candidate")}}

    def receipt(arm):
        rows = []
        for i, fixed in enumerate(loads):
            start = 1000 + i * 3000
            window = [start, start + fixed["payload"]["duration_s"]]
            observed = [{**case, "rep": rep, "status": "pass", "executed": True,
                         "oracle_verified": True, "evidence_sha256": digest({"observation": case["case_id"], "rep": rep}),
                         "t": [start + 0.01, start + 0.02]} for case in cases for rep in range(manifest["repeats"])]
            # Different load baselines cannot be pooled into one percentile.
            wall = 100 if i == 0 else 1000
            samples = [{**journey, "sample_id": f"journey-{j:03d}", "status": "pass", "executed": True,
                        "oracle_verified": True, "evidence_sha256": digest({"journey_observation": j}),
                        "scope": decision.JOURNEY_SCOPE, "includes_retries_and_waits": True,
                        "wall_ms": wall, "t": [start + 2 + j * 2, start + 2 + j * 2 + wall / 1000]}
                       for j in range(20)]
            rows.append({**copy.deepcopy(fixed), "window": window, "product_verdict": "PASS",
                         "product_identity_proof": {"before": runtime_snapshot(arm, start - 2, start - 1),
                                                    "after": runtime_snapshot(arm, window[1] + 1, window[1] + 2)},
                         "cleanup": {"verified": True, "leaked": 0, "unverified": []},
                         "load_evidence": {"executed": True, "verified": True, "evidence_sha256": digest({"load": i}),
                                           "running_window": list(window)},
                         "cases": observed, "samples": samples})
        return {"schema_version": 1, "decision_id": decision.DECISION_ID, "arm": arm,
                "load_space_id": variations.LOAD_SPACE_ID, "feature_ids": list(feature_ids), "source": copy.deepcopy(source), "loads": rows}

    reference, candidate = receipt("reference"), receipt("candidate")
    manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
    return manifest, reference, candidate


def experiment(feature_ids=()):
    return copy.deepcopy(_experiment_template(tuple(feature_ids)))


def set_tail(receipt, load_index, wall_ms):
    for row in receipt["loads"][load_index]["samples"]:
        row["wall_ms"] = wall_ms
        row["t"][1] = row["t"][0] + wall_ms / 1000


class CorrectnessFirstDecisionTests(unittest.TestCase):
    def evaluate(self, manifest, reference, candidate, pin=None):
        return decision.evaluate(manifest, reference, candidate, manifest_sha256=digest(manifest) if pin is None else pin)

    def codes(self, result):
        return {reason["code"] for reason in result["reasons"]}

    def assert_no_metric(self, result, status="INVALID"):
        self.assertEqual(result["status"], status, result["reasons"])
        self.assertIsNone(result["metric"])
        self.assertFalse(result["eligible"])
        self.assertEqual(result["ratios_by_load"], {})
        self.assertFalse(result["statistical_performance_win"])

    def test_complete_actual_proof_is_eligible_but_intentionally_different_builds_are_not_a_win(self):
        manifest, reference, candidate = experiment()
        result = self.evaluate(manifest, reference, candidate)
        self.assertEqual(result["status"], "PASS", result["reasons"])
        self.assertEqual(result["metric"], 1)
        self.assertEqual(result["coverage"]["planned_loads"], len(benchmark_catalog.describe()["decision"]["required_load_ids"]))
        self.assertEqual(result["coverage"]["required_cases_per_load"], len(manifest["required_cases"]))
        for arm in ("reference", "candidate"):
            self.assertEqual(result["coverage"]["arms"][arm]["valid_case_passes"],
                             len(manifest["loads"]) * len(manifest["required_cases"]))
            self.assertEqual(result["p95_ms_by_arm"][arm],
                             {row["load_id"]: 100 if index == 0 else 1000 for index, row in enumerate(manifest["loads"])})
        self.assertFalse(result["statistical_performance_win"])
        self.assertFalse(result["causal_performance_win"])

    def test_superfast_candidate_cannot_score_with_one_failed_missing_skipped_or_error_case(self):
        for outcome in ("fail", "missing", "skip", "error"):
            manifest, reference, candidate = experiment()
            set_tail(candidate, 0, 1)
            set_tail(candidate, 1, 1)
            if outcome == "missing":
                candidate["loads"][1]["cases"].pop()
            else:
                candidate["loads"][1]["cases"][-1]["status"] = outcome
            with self.subTest(outcome=outcome):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result, "FAIL" if outcome == "fail" else "INVALID")
                self.assertIn("missing_cases" if outcome == "missing" else "case_unproven", self.codes(result))
                self.assertEqual(result["coverage"]["arms"]["candidate"]["loads"]["file-io-pressure"][0]["missing_cases"],
                                 1 if outcome == "missing" else 0)

    def test_both_arms_require_all_correctness_and_failure_dominates_invalid(self):
        manifest, reference, candidate = experiment()
        reference["loads"][0]["cases"][0]["status"] = "fail"
        candidate["loads"].pop()
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result, "FAIL")
        self.assertIn("demonstrated_failure", self.codes(result))
        self.assertIn("reference_receipt_mismatch", self.codes(result))
        self.assertIn("missing_load", self.codes(result))
        manifest, reference, candidate = experiment()
        reference["loads"][0]["cases"].pop()
        self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_append_only_retry_pass_cannot_erase_the_first_failure(self):
        manifest, reference, candidate = experiment()
        rows = candidate["loads"][0]["cases"]
        retry_pass = copy.deepcopy(rows[0])
        rows[0].update(status="fail", oracle_verified=False)
        rows.append(retry_pass)
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result, "FAIL")
        self.assertIn("duplicate_case", self.codes(result))
        self.assertIn("demonstrated_failure", self.codes(result))
        # A whole load retry is equally unable to replace a failed first load.
        manifest, reference, candidate = experiment()
        candidate["loads"].append(copy.deepcopy(candidate["loads"][0]))
        candidate["loads"][0]["cases"][0]["status"] = "fail"
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result, "FAIL")
        self.assertIn("duplicate_load", self.codes(result))

    def test_duplicate_passing_case_or_load_is_invalid_not_more_coverage(self):
        for duplicate_load in (False, True):
            manifest, reference, candidate = experiment()
            if duplicate_load:
                candidate["loads"].append(copy.deepcopy(candidate["loads"][0]))
            else:
                candidate["loads"][0]["cases"].append(copy.deepcopy(candidate["loads"][0]["cases"][0]))
            result = self.evaluate(manifest, reference, candidate)
            self.assert_no_metric(result)
            self.assertIn("duplicate_load" if duplicate_load else "duplicate_case", self.codes(result))

    def test_distinct_exported_runs_of_one_load_cannot_inflate_unique_case_coverage(self):
        # Reference export accepts eight unique run IDs, not necessarily eight load IDs.
        # These intentionally incomplete native artifacts establish accounting, never a platform PASS.
        for arm in ("reference", "candidate"):
            manifest, reference, candidate = experiment()
            original = reference if arm == "reference" else candidate
            load = original["loads"][0]
            run_ids = [f"ll-offline-duplicate-{index}" for index in range(len(manifest["loads"]))]
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                for run_id in run_ids:
                    folder = root / run_id
                    folder.mkdir()
                    spec = copy.deepcopy(load["payload"])
                    spec["expected_runtime_identity"] = manifest["arms"][arm]["product_identity"]
                    summary = {
                        "running_window": load["window"], "load_evidence": load["load_evidence"],
                        "evidence": {"source": {
                            **original["source"], "product_observation": load["product_identity_proof"],
                            "product_identity": load["product_identity_proof"]["before"]["control_plane_version"]}},
                        "cleanup": {"leaked": 0, "left": [], "unverified": []}}
                    bank = {
                        "case_set_id": original["source"]["case_set_id"],
                        "case_set_sha256": original["source"]["case_set_sha256"], "results": load["cases"],
                        "cleanup": {"status": "pass", "remaining_sandboxes": 0, "remaining_snapshots": 0,
                                    "failure_categories": [], "pending_operations": [], "quarantined": False}}
                    for name, value in (("spec.json", spec), ("status.json", {"state": "done", "created": 1}),
                                        ("summary.json", summary), ("dynamic-cases.json", bank)):
                        (folder / name).write_text(json.dumps(value))
                exported, context = benchmark_receipts.export_runs(root, run_ids, arm)
            self.assertEqual(context["native_verdict"], "INVALID")
            if arm == "reference":
                reference = exported
                manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
            else:
                candidate = exported
            with self.subTest(arm=arm):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                self.assertIn("duplicate_load", self.codes(result))
                self.assertIn("missing_load", self.codes(result))
                coverage = result["coverage"]["arms"][arm]
                self.assertEqual(coverage["observed_loads"], 1)
                self.assertEqual(coverage["valid_case_passes"], len(manifest["required_cases"]))
                records = coverage["loads"][load["load_id"]]
                self.assertEqual(len(records), len(run_ids))
                self.assertEqual(sum(record["observed_case_records"] for record in records),
                                 len(run_ids) * len(manifest["required_cases"]))

    def test_omitted_hard_load_reference_swap_and_payload_hash_change_are_blocked(self):
        for mutation in ("omit", "reference_swap", "payload", "payload_hash", "unknown_load"):
            manifest, reference, candidate = experiment()
            if mutation == "omit":
                candidate["loads"].pop()
            elif mutation == "reference_swap":
                set_tail(reference, 1, 2000)
            elif mutation == "payload":
                candidate["loads"][1]["payload"]["duration_s"] += 60
            elif mutation == "payload_hash":
                candidate["loads"][1]["payload_sha256"] = digest("another load")
            else:
                candidate["loads"][1]["load_id"] = "easy-renamed-load"
            with self.subTest(mutation=mutation):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                expected = {"omit": "missing_load", "reference_swap": "reference_receipt_mismatch",
                            "payload": "load_payload_mismatch", "payload_hash": "load_payload_mismatch",
                            "unknown_load": "unknown_load"}[mutation]
                self.assertIn(expected, self.codes(result))

    def test_worst_load_regression_cannot_be_averaged_away_or_rebased_to_candidate_idle(self):
        manifest, reference, candidate = experiment()
        set_tail(candidate, 0, 5)  # 20x improvement on the easy load.
        set_tail(candidate, 1, 1100)  # Still a 10% regression on the hard load.
        candidate["own_idle_c0_ms"] = 1000000  # Not part of this objective.
        result = self.evaluate(manifest, reference, candidate)
        self.assertEqual(result["status"], "PASS", result["reasons"])
        self.assertAlmostEqual(result["metric"], 1.1)
        self.assertAlmostEqual(result["ratios_by_load"]["api-read-pressure"], 0.05)
        self.assertAlmostEqual(result["ratios_by_load"]["file-io-pressure"], 1.1)
        self.assertFalse(result["statistical_performance_win"])

    def test_nonfinite_sparse_unverified_or_mixed_journey_samples_are_ineligible(self):
        mutations = {
            "nan": lambda load: load["samples"][0].update(wall_ms=float("nan")),
            "infinity": lambda load: load["samples"][0].update(wall_ms=float("inf")),
            "zero": lambda load: load["samples"][0].update(wall_ms=0),
            "overflow_integer": lambda load: load["samples"][0].update(wall_ms=10 ** 400),
            "negative": lambda load: load["samples"][0].update(wall_ms=-1),
            "boolean": lambda load: load["samples"][0].update(wall_ms=True),
            "sparse": lambda load: load["samples"].pop(),
            "unverified": lambda load: load["samples"][0].update(oracle_verified=False),
            "not_actual": lambda load: load["samples"][0].update(executed=False),
            "wrong_oracle": lambda load: load["samples"][0].update(oracle_id="http-2xx-only"),
            "mixed_operation": lambda load: load["samples"][0].update(journey_id="other-operation"),
            "attempt_only": lambda load: load["samples"][0].update(scope="last_attempt"),
            "waits_excluded": lambda load: load["samples"][0].update(includes_retries_and_waits=False),
            "outside_load": lambda load: load["samples"][0].update(t=[1, 1.1]),
            "duration_mismatch": lambda load: load["samples"][0].update(wall_ms=1),
            "duplicate": lambda load: load["samples"].append(copy.deepcopy(load["samples"][0])),
            "renamed_duplicate": lambda load: load["samples"].append(
                {**copy.deepcopy(load["samples"][0]), "sample_id": "renamed-same-measurement"}),
            "definition_mismatch": lambda load: load["samples"][0].update(definition_sha256=digest("other journey")),
            "missing_evidence": lambda load: load["samples"][0].pop("evidence_sha256"),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            mutation(candidate["loads"][1])
            with self.subTest(name=name):
                self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_nonpositive_nonfinite_or_missing_reference_tail_is_never_a_denominator(self):
        for value in (0, -1, float("nan"), float("inf"), None):
            manifest, reference, candidate = experiment()
            reference["loads"][1]["samples"][0]["wall_ms"] = value
            # Deliberately pin even a bad supplied reference: measurement gates must independently reject it.
            if value not in (float("inf"),) and not (isinstance(value, float) and value != value):
                manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
            with self.subTest(value=value):
                self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_source_arm_stability_and_case_oracle_identity_must_match_pins(self):
        mutations = {
            "source": lambda receipt: receipt["source"].update(source_sha256=digest("other source")),
            "receipt_error": lambda receipt: receipt.update(status="error"),
            "load_skip": lambda receipt: receipt["loads"][0].update(status="skip"),
            "load_execution_error": lambda receipt: receipt["loads"][0]["load_evidence"].update(status="error"),
            "catalog": lambda receipt: receipt["source"].update(catalog_sha256=digest("other catalog")),
            "instrument": lambda receipt: receipt["source"].update(instrument_sha256=digest("other clock")),
            "case_bank": lambda receipt: receipt["source"].update(case_set_sha256=digest("subset500")),
            "case_set": lambda receipt: receipt["source"].update(case_set_id="unregistered-case-set"),
            "arm_swap": lambda receipt: receipt.update(arm="reference"),
            "build_before": lambda receipt: receipt["loads"][0]["product_identity_proof"]["before"].update(
                control_plane_version="git:" + "a" * 40),
            "build_after": lambda receipt: receipt["loads"][0]["product_identity_proof"]["after"].update(
                control_plane_version="git:" + "c" * 40),
            "build_unknown": lambda receipt: receipt["loads"][0]["product_identity_proof"].pop("before"),
            "case_oracle": lambda receipt: receipt["loads"][0]["cases"][0].update(oracle_id="bare-http-status"),
            "case_definition": lambda receipt: receipt["loads"][0]["cases"][0].update(definition_sha256=digest("changed payload")),
            "case_identity": lambda receipt: receipt["loads"][0]["cases"][0].update(case_id="unregistered-case"),
            "rep_identity": lambda receipt: receipt["loads"][0]["cases"][0].update(rep=2),
            "not_actual": lambda receipt: receipt["loads"][0]["cases"][0].update(executed=False),
            "not_oracled": lambda receipt: receipt["loads"][0]["cases"][0].update(oracle_verified=False),
            "load_unobserved": lambda receipt: receipt["loads"][0]["load_evidence"].update(executed=False),
            "short_load": lambda receipt: receipt["loads"][0].update(window=[1000, 1001]),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            mutation(candidate)
            with self.subTest(name=name):
                self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_bare_http_success_and_malformed_or_absent_receipts_do_not_certify_correctness(self):
        for malformed in (None, [], {}, {"status": "pass", "http_status": 200}):
            manifest, reference, _ = experiment()
            with self.subTest(malformed=malformed):
                self.assert_no_metric(self.evaluate(manifest, reference, malformed))
        manifest, reference, candidate = experiment()
        candidate["loads"][0]["cases"][0] = {"case_id": manifest["required_cases"][0]["case_id"], "rep": 0,
                                            "status": "pass", "http_status": 200}
        self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_manifest_cannot_drop_loads_cases_samples_or_swap_reference_under_existing_pin(self):
        mutations = (
            lambda manifest: manifest["loads"].pop(),
            lambda manifest: manifest["required_cases"].pop(),
            lambda manifest: manifest.update(minimum_samples_per_load=1),
            lambda manifest: manifest["arms"]["reference"].update(receipt_sha256=digest("other reference")),
            lambda manifest: manifest.update(repeats=0),
        )
        for mutation in mutations:
            manifest, reference, candidate = experiment()
            pin = digest(manifest)
            mutation(manifest)
            result = self.evaluate(manifest, reference, candidate, pin)
            self.assert_no_metric(result)
            self.assertIn("manifest_pin_mismatch", self.codes(result))

    def test_malformed_pinned_manifest_is_not_rescored_as_a_smaller_easier_cohort(self):
        mutations = {
            "cases499": lambda manifest: manifest.update(required_cases=manifest["required_cases"][:499]),
            "empty_loads": lambda manifest: manifest.update(loads=[]),
            "duplicate_load": lambda manifest: manifest["loads"].append(copy.deepcopy(manifest["loads"][0])),
            "duplicate_case": lambda manifest: manifest["required_cases"].append(copy.deepcopy(manifest["required_cases"][0])),
            "aliased_case": lambda manifest: manifest["required_cases"][1].update(
                definition_sha256=manifest["required_cases"][0]["definition_sha256"]),
            "aliased_load": lambda manifest: manifest["loads"].append(
                {**copy.deepcopy(manifest["loads"][0]), "load_id": "renamed-identical-load"}),
            "samples19": lambda manifest: manifest.update(minimum_samples_per_load=19),
            "unknown_source": lambda manifest: manifest["source"].pop("instrument_sha256"),
            "unknown_build": lambda manifest: manifest["arms"]["candidate"].update(product_identity="unknown"),
            "no_reference_pin": lambda manifest: manifest["arms"]["reference"].pop("receipt_sha256"),
            "bad_payload_hash": lambda manifest: manifest["loads"][0].update(payload_sha256=digest("wrong")),
            "boolean_repeats": lambda manifest: manifest.update(repeats=True),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            mutation(manifest)
            with self.subTest(name=name):
                self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_tail_is_recomputed_nearest_rank_not_candidate_supplied_scalar(self):
        manifest, reference, candidate = experiment()
        samples = candidate["loads"][0]["samples"]
        for index, sample in enumerate(samples):
            wall = index + 1
            sample["wall_ms"] = wall
            sample["t"][1] = sample["t"][0] + wall / 1000
        candidate["loads"][0]["p95_ms"] = 0.0001
        candidate["metric"] = 0.0001
        result = self.evaluate(manifest, reference, candidate)
        self.assertEqual(result["status"], "PASS", result["reasons"])
        self.assertEqual(result["p95_ms_by_arm"]["candidate"]["api-read-pressure"], 19)
        self.assertEqual(result["metric"], 1)

    def test_native_product_failure_cannot_be_hidden_by_passing_dynamic_cases(self):
        for arm in ("reference", "candidate"):
            for verdict in ("FAIL", "INVALID", "UNPROVEN", None):
                manifest, reference, candidate = experiment()
                receipt = reference if arm == "reference" else candidate
                if verdict is None:
                    receipt["loads"][1].pop("product_verdict")
                else:
                    receipt["loads"][1]["product_verdict"] = verdict
                set_tail(candidate, 0, 1)
                set_tail(candidate, 1, 1)
                with self.subTest(arm=arm, verdict=verdict):
                    result = self.evaluate(manifest, reference, candidate)
                    self.assert_no_metric(result, "FAIL" if verdict == "FAIL" else "INVALID")
                    self.assertIn("product_verdict_unproven", self.codes(result))
                    if verdict == "FAIL":
                        self.assertIn("product_correctness_failure", self.codes(result))

    def test_cleanup_must_be_verified_and_free_of_leaks_or_unknown_orgs(self):
        mutations = {
            "absent": lambda load: load.pop("cleanup"),
            "not_verified": lambda load: load["cleanup"].update(verified=False),
            "missing_verification": lambda load: load["cleanup"].pop("verified"),
            "leaked": lambda load: load["cleanup"].update(leaked=1),
            "unknown_leaked": lambda load: load["cleanup"].update(leaked=None),
            "boolean_not_zero": lambda load: load["cleanup"].update(leaked=False),
            "unverified_org": lambda load: load["cleanup"].update(unverified=["org-a"]),
            "missing_org_proof": lambda load: load["cleanup"].pop("unverified"),
            "left_resource": lambda load: load["cleanup"].update(left=["sandbox-a"]),
            "error": lambda load: load["cleanup"].update(error="inventory unavailable"),
            "declared_error": lambda load: load["cleanup"].update(status="error"),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            mutation(candidate["loads"][0])
            with self.subTest(name=name):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                self.assertIn("cleanup_unproven", self.codes(result))

    def test_identity_is_recomputed_from_complete_bracketing_endpoint_snapshots(self):
        mutations = {
            "missing_proof": lambda load: load.pop("product_identity_proof"),
            "missing_snapshot": lambda load: load["product_identity_proof"].pop("after"),
            "empty_hosts": lambda load: load["product_identity_proof"]["after"].update(hosts={}),
            "missing_agent_hash": lambda load: load["product_identity_proof"]["before"]["hosts"]["host-a"].pop(
                "agent_executable_sha256"),
            "changed_binary": lambda load: load["product_identity_proof"]["after"]["hosts"]["host-a"].update(
                agent_executable_sha256=digest("other binary").removeprefix("sha256:")),
            "changed_invocation": lambda load: load["product_identity_proof"]["after"]["hosts"]["host-a"].update(
                agent_invocation_id="2" * 32),
            "collector_error": lambda load: load["product_identity_proof"]["after"].update(errors=["unreachable"]),
            "not_a_build_id": lambda load: load["product_identity_proof"]["before"].update(
                control_plane_version="an arbitrary CP version"),
            "before_inside_window": lambda load: load["product_identity_proof"]["before"].update(
                observed_at=load["window"][0], completed_at=load["window"][0] + 1),
            "after_inside_window": lambda load: load["product_identity_proof"]["after"].update(
                observed_at=load["window"][1] - 2, completed_at=load["window"][1] - 1),
            "missing_collection_time": lambda load: load["product_identity_proof"]["before"].pop("completed_at"),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            load = candidate["loads"][0]
            mutation(load)
            # Claims copied from a known pin must not override the raw observations.
            load.setdefault("product_identity_proof", {}).update(
                stable=True, signature=manifest["arms"]["candidate"]["product_identity"])
            with self.subTest(name=name):
                self.assert_no_metric(self.evaluate(manifest, reference, candidate))
        manifest, reference, candidate = experiment()
        candidate["loads"][0]["product_identity_proof"] = copy.deepcopy(reference["loads"][0]["product_identity_proof"])
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result)
        self.assertIn("product_identity_mismatch", self.codes(result))

    def test_product_fail_still_dominates_missing_identity_and_uncertain_cleanup(self):
        manifest, reference, candidate = experiment()
        load = candidate["loads"][0]
        load.update(product_verdict="FAIL")
        load.pop("product_identity_proof")
        load.pop("cleanup")
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result, "FAIL")
        self.assertIn("product_correctness_failure", self.codes(result))
        self.assertIn("product_identity_mismatch", self.codes(result))
        self.assertIn("cleanup_unproven", self.codes(result))


    def test_repinning_an_easy_subset_still_cannot_replace_the_authoritative_eight_loads(self):
        manifest, reference, candidate = experiment()
        manifest["loads"] = manifest["loads"][:1]
        reference["loads"] = reference["loads"][:1]
        candidate["loads"] = candidate["loads"][:1]
        manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result)
        self.assertIn("load_cohort_authority_mismatch", self.codes(result))

    def test_self_consistent_easier_payloads_cannot_replace_the_compiled_fixed_profile(self):
        mutations = {
            "lower_level": lambda payload: payload["load"][0].update(intensity=0.2, level="small"),
            "short_duration": lambda payload: payload.update(duration_s=60),
            "no_warmup": lambda payload: payload.update(warmup_s=0),
            "no_recovery": lambda payload: payload.update(recovery_s=0),
            "drop_generator": lambda payload: payload.update(load=[]),
            "drop_checks": lambda payload: payload.update(checks=[]),
            "drop_workflows": lambda payload: payload.update(workflows=[]),
            "drop_case_policy": lambda payload: payload.pop("dynamic_cases"),
            "explicit_smaller_bank": lambda payload: payload["dynamic_cases"].update(
                selection="explicit", case_ids=[dynamic_cases.catalog()[0]["case_id"]]),
            "lower_budget": lambda payload: payload.update(case_sandbox_budget=1),
            "fewer_journeys": lambda payload: payload["journey_reps"].update(W1=19),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            fixed = manifest["loads"][0]
            mutation(fixed["payload"])
            fixed["payload_sha256"] = variations.payload_sha256(fixed["payload"])
            # Neither a matching hash nor matching arm receipts makes this the policy.
            for receipt in (reference, candidate):
                receipt["loads"][0]["payload"] = copy.deepcopy(fixed["payload"])
                receipt["loads"][0]["payload_sha256"] = fixed["payload_sha256"]
            manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
            with self.subTest(name=name):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                self.assertIn("fixed_payload_policy_mismatch", self.codes(result))

    def test_all_real_case_tuples_and_actual_catalog_hash_are_required_even_after_repinning(self):
        mutations = {
            "only_minimum_cases": lambda manifest: manifest.update(required_cases=manifest["required_cases"][:500]),
            "invented_case": lambda manifest: manifest["required_cases"][0].update(case_id="invented-but-pinned"),
            "different_oracle": lambda manifest: manifest["required_cases"][0].update(oracle_id="trivial-http-oracle"),
            "different_definition": lambda manifest: manifest["required_cases"][0].update(definition_sha256=digest("easier input")),
            "other_bank_hash": lambda manifest: manifest["source"].update(case_set_sha256=digest("other bank")),
            "other_catalog_hash": lambda manifest: manifest["source"].update(catalog_sha256=digest("other catalog")),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            mutation(manifest)
            with self.subTest(name=name):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                expected = ("catalog_authority_mismatch" if name == "other_catalog_hash" else
                            "case_bank_authority_mismatch" if name == "other_bank_hash" else
                            "case_cohort_authority_mismatch")
                self.assertIn(expected, self.codes(result))

    def test_window_cannot_expand_beyond_native_observation_or_fixed_duration(self):
        mutations = {
            "missing_native_window": lambda load: load["load_evidence"].pop("running_window"),
            "shifted_native_window": lambda load: load["load_evidence"].update(
                running_window=[load["window"][0] + 1, load["window"][1] + 1]),
            "claimed_longer_window": lambda load: load.update(
                window=[load["window"][0], load["window"][1] + 7200]),
            "matching_but_too_long": lambda load: (
                load["window"].__setitem__(1, load["window"][1] + 7200),
                load["load_evidence"]["running_window"].__setitem__(1, load["window"][1])),
            "matching_but_too_short": lambda load: (
                load["window"].__setitem__(1, load["window"][1] - 10),
                load["load_evidence"]["running_window"].__setitem__(1, load["window"][1])),
        }
        for name, mutation in mutations.items():
            manifest, reference, candidate = experiment()
            load = candidate["loads"][0]
            mutation(load)
            with self.subTest(name=name):
                result = self.evaluate(manifest, reference, candidate)
                self.assert_no_metric(result)
                self.assertIn("load_window_unproven", self.codes(result))
        manifest, reference, candidate = experiment()
        load = candidate["loads"][0]
        native_end = load["load_evidence"]["running_window"][1]
        load["window"][1] += 7200
        load["cases"][0]["t"] = [native_end + 1, native_end + 2]
        sample = load["samples"][0]
        sample["t"] = [native_end + 1, native_end + 1 + sample["wall_ms"] / 1000]
        self.assert_no_metric(self.evaluate(manifest, reference, candidate))

    def test_native_duration_tolerance_is_bounded_to_one_second(self):
        for delta, eligible in ((-0.5, True), (0.5, True), (-1.01, False), (1.01, False)):
            manifest, reference, candidate = experiment()
            load = candidate["loads"][0]
            load["window"][1] += delta
            load["load_evidence"]["running_window"][1] += delta
            with self.subTest(delta=delta):
                result = self.evaluate(manifest, reference, candidate)
                if eligible:
                    self.assertEqual(result["status"], "PASS", result["reasons"])
                else:
                    self.assert_no_metric(result)
                    self.assertIn("load_window_unproven", self.codes(result))

    def test_feature_profile_is_canonical_and_bound_in_both_arms(self):
        manifest, reference, candidate = experiment(["files"])
        result = self.evaluate(manifest, reference, candidate)
        self.assertEqual(result["status"], "PASS", result["reasons"])
        self.assertEqual(result["metric"], 1)
        for features in (["not-a-feature"], ["files", "files"], ["snapshots", "files"], ["baseline"]):
            manifest, reference, candidate = experiment()
            manifest["feature_ids"] = features
            result = self.evaluate(manifest, reference, candidate)
            self.assert_no_metric(result)
            self.assertIn("manifest_feature_profile", self.codes(result))
        manifest, reference, candidate = experiment()
        candidate["feature_ids"] = ["files"]
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result)
        self.assertIn("feature_profile_mismatch", self.codes(result))


    def test_native_journey_definition_cannot_be_replaced_by_a_self_pinned_oracle(self):
        for changes in ({"journey_id": "invented-cheaper-journey"}, {"oracle_id": "http-2xx-only"},
                        {"definition_sha256": digest("changed native workflow")}):
            manifest, reference, candidate = experiment()
            manifest["journey"].update(changes)
            result = self.evaluate(manifest, reference, candidate)
            self.assert_no_metric(result)
            self.assertIn("journey_authority_mismatch", self.codes(result))

    def test_repinning_fake_instrument_identity_cannot_certify_matching_receipt_claims(self):
        manifest, reference, candidate = experiment()
        changed = digest("invented-instrument")
        manifest["source"]["instrument_sha256"] = changed
        for receipt in (reference, candidate):
            receipt["source"]["instrument_sha256"] = changed
        manifest["arms"]["reference"]["receipt_sha256"] = digest(reference)
        result = self.evaluate(manifest, reference, candidate)
        self.assert_no_metric(result)
        self.assertIn("instrument_authority_mismatch", self.codes(result))


if __name__ == "__main__":
    unittest.main()
