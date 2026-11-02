"""Offline consumer semantics; synthetic observations do not certify a live run."""
import copy
import unittest

import loadlab_decision
import pr_benchmark_report as adapter
import report
from test_loadlab_decision import digest, experiment, set_tail


SHA = "b" * 40


def inputs():
    manifest, reference, candidate = experiment()
    result = loadlab_decision.evaluate(manifest, reference, candidate, manifest_sha256=digest(manifest))
    record = {"id": "bd-fixture", "manifest_sha256": digest(manifest),
              "pin_id": digest(manifest).removeprefix("sha256:"),
              "candidate_run_ids": ["ll-candidate-" + str(i) for i in range(len(candidate["loads"]))],
              "result": result}
    header = {"checks": ["baseline", "dynamic"], "sha": "metadata-is-not-runtime", "target": "dev", "ts": 1000}
    rows = {cid: {"check": cid, "status": "pass", "category": "correctness", "target": "dev",
                  "ts": 1001, "wall_ms": 1, "timings": {}} for cid in header["checks"]}
    card = report.scorecard("live-fixture", {"header": header, "rows": rows, "retry": {}})
    proof = {"before": copy.deepcopy(candidate["loads"][0]["product_identity_proof"]["before"]),
             "after": copy.deepcopy(candidate["loads"][-1]["product_identity_proof"]["after"])}
    observed = {"source": {"product_identity": "git:" + SHA, "product_observation": proof},
                "running_window": [candidate["loads"][0]["window"][0], candidate["loads"][-1]["window"][1]]}
    evidence = {"live": {**copy.deepcopy(observed), "run_id": card["run"]},
                "benchmark": {**copy.deepcopy(observed), "decision_id": record["id"],
                              "candidate_run_ids": record["candidate_run_ids"]}}
    return {"repository": "kortix-ai/platinum", "pr_number": 7, "expected_candidate_sha": SHA,
            "live_report": {"scorecard": card, "diff": {}}, "benchmark_decision": record,
            "runtime_evidence": evidence, "evidence_links": ["https://github.com/kortix-ai/platinum/actions/runs/123"]}


def differing_capture_inputs():
    """A separately committed, same-source capture is not the paired decision."""
    kwargs = inputs()
    lid = next(iter(kwargs["benchmark_decision"]["result"]["p95_ms_by_arm"]["candidate"]))
    rid = "ll-separate-synthetic-capture"
    observed = copy.deepcopy(kwargs["runtime_evidence"]["live"])
    observed.pop("run_id")
    source = observed["source"]
    source.update(source_sha256="1" * 64, catalog_sha256="2" * 64, instrument_sha256="3" * 64)
    runtime = adapter._source_binding(
        {**observed, "run_ids": [rid]}, SHA, run_ids=[rid])["runtime_identity"]
    timings = {"unit": "ms", "journey_id": "W1", "loads": [
        {"load_id": lid, "candidate": {"n": 7, "p50_ms": 12, "p95_ms": 777, "qualified": False}}],
        "operations": []}
    provenance = {**observed, "run_ids": [rid], "load_id": lid, "runtime_identity": runtime,
                  "capture_sha256": "4" * 64, "spec_sha256": "5" * 64,
                  "timings_sha256": loadlab_decision.content_sha256(timings)}
    kwargs["live_report"]["runs"] = [
        {"id": rid, "preset": lid, "scenario_id": lid, "timings": timings,
         "timing_provenance": provenance}]
    kwargs["runtime_evidence"]["timings"] = {
        **{key: source[key] for key in ("source_sha256", "catalog_sha256", "instrument_sha256")},
        "runtime_identity": runtime, "runs": [
            {"run_id": rid, "load_id": lid, "capture_sha256": "4" * 64, "spec_sha256": "5" * 64}]}
    return kwargs


class PRBenchmarkReportTests(unittest.TestCase):
    def assert_unscored(self, result, status="INVALID"):
        self.assertEqual(result["status"], status)
        self.assertIsNone(result["performance"]["metric"])
        self.assertFalse(result["performance"]["eligible"])
        self.assertFalse(result["performance"]["statistical_performance_win"])
        self.assertFalse(result["performance"]["causal_performance_win"])

    def test_complete_authorities_preserve_existing_metric_and_render_evidence(self):
        kwargs = inputs()
        result = adapter.build_report(**kwargs)
        self.assertEqual(result["status"], "PASS", result["blockers"])
        self.assertEqual(result["correctness"]["passed"], result["correctness"]["required"])
        self.assertTrue(result["source"]["live"]["exact"])
        self.assertTrue(result["source"]["benchmark"]["exact"])
        self.assertEqual(result["performance"]["metric"], kwargs["benchmark_decision"]["result"]["metric"])
        self.assertEqual(result["blockers"], [])
        for arm in ("reference", "candidate"):
            coverage = result["performance"]["loads"][arm]
            self.assertEqual(coverage["observed"], coverage["required"])
            self.assertEqual(coverage["passed_cases"], coverage["required_cases"])
        self.assertIn(SHA, result["markdown"])
        self.assertIn(result["source"]["benchmark"]["runtime_identity"], result["markdown"])
        self.assertIn(kwargs["evidence_links"][0], result["markdown"])
        self.assertEqual(adapter.render_report(**kwargs), result["markdown"])
        self.assertEqual(adapter.build_report(**kwargs), result)

    def test_missing_artifacts_are_unavailable_not_zero_or_pass(self):
        result = adapter.build_report(repository="kortix-ai/platinum", pr_number=7, expected_candidate_sha=SHA)
        self.assert_unscored(result)
        self.assertIsNone(result["correctness"]["required"])
        self.assertIsNone(result["performance"]["loads"]["candidate"]["required"])
        self.assertIn("live_report_missing", result["blockers"])
        self.assertIn("benchmark_decision_missing", result["blockers"])

    def test_live_missing_skip_error_and_partial_all_block_fast_metric(self):
        for mutation in ("missing", "skip", "error", "partial", "timeout"):
            kwargs = inputs()
            card = kwargs["live_report"]["scorecard"]
            if mutation == "missing":
                card["planned"] += 1
            elif mutation in ("skip", "error"):
                card["counts"]["pass"] -= 1
                card["counts"][mutation] += 1
            elif mutation == "partial":
                card["incomplete"] = True
            else:
                card["timed_out"] = True
            kwargs["benchmark_decision"]["result"]["metric"] = 0.001
            with self.subTest(mutation=mutation):
                self.assert_unscored(adapter.build_report(**kwargs))

    def test_fast_failed_candidate_dominates_missing_source_and_invalid_reference(self):
        kwargs = inputs()
        manifest, reference, candidate = experiment()
        set_tail(candidate, 0, 1)
        candidate["loads"][0]["cases"][0]["status"] = "fail"
        reference["loads"].pop()
        kwargs["benchmark_decision"]["result"] = loadlab_decision.evaluate(
            manifest, reference, candidate, manifest_sha256=digest(manifest))
        kwargs["runtime_evidence"] = None
        self.assert_unscored(adapter.build_report(**kwargs), "FAIL")

    def test_recorded_live_failure_survives_flaky_retry_and_missing_evidence(self):
        kwargs = inputs()
        card = kwargs["live_report"]["scorecard"]
        card["counts"].update({"pass": 1, "fail": 1})
        kwargs["live_report"]["diff"] = {"flaky": [{"check": "baseline", "retry": "pass"}]}
        kwargs["runtime_evidence"] = None
        result = adapter.build_report(**kwargs)
        self.assert_unscored(result, "FAIL")
        self.assertEqual(result["correctness"]["failed"], 1)
        self.assertEqual(result["correctness"]["regressions"][0]["kind"], "flaky")

    def test_native_benchmark_missing_skipped_or_error_case_cannot_score(self):
        for mutation in ("missing", "skip", "error"):
            kwargs = inputs()
            manifest, reference, candidate = experiment()
            set_tail(candidate, 0, 1)
            if mutation == "missing":
                candidate["loads"][0]["cases"].pop()
            else:
                candidate["loads"][0]["cases"][0]["status"] = mutation
            kwargs["benchmark_decision"]["result"] = loadlab_decision.evaluate(
                manifest, reference, candidate, manifest_sha256=digest(manifest))
            with self.subTest(mutation=mutation):
                self.assert_unscored(adapter.build_report(**kwargs))

    def test_old_source_is_not_relabelled_by_expected_or_scorecard_metadata(self):
        kwargs = inputs()
        old = "a" * 40
        kwargs["live_report"]["scorecard"]["sha"] = SHA
        for section in kwargs["runtime_evidence"].values():
            section["source"]["product_identity"] = "git:" + old
            for snapshot in section["source"]["product_observation"].values():
                snapshot["control_plane_version"] = "git:" + old
        result = adapter.build_report(**kwargs)
        self.assert_unscored(result)
        self.assertEqual(result["correctness"]["status"], "INVALID")
        self.assertEqual(result["correctness"]["native_status"], "PASS")
        self.assertEqual(result["source"]["live"]["before"], "git:" + old)
        self.assertIn(old, result["markdown"])
        self.assertIn("live:source_mismatch", result["blockers"])

    def test_wrong_run_decision_stale_window_or_short_source_prevents_association(self):
        for mutation in ("run", "decision", "window", "short", "changed"):
            kwargs = inputs()
            evidence = kwargs["runtime_evidence"]
            if mutation == "run":
                evidence["live"]["run_id"] = "different-live-run"
            elif mutation == "decision":
                evidence["benchmark"]["decision_id"] = "different-decision"
            elif mutation == "window":
                evidence["live"]["running_window"] = [0, 1]
            elif mutation == "changed":
                evidence["benchmark"]["source"]["product_observation"]["after"]["control_plane_version"] = "git:" + "c" * 40
            else:
                # Another commit's short form; the candidate's own git:<12 hex> names it (names_source).
                source = evidence["live"]["source"]
                source["product_identity"] = "git:" + "a" * 12
                for snapshot in source["product_observation"].values():
                    snapshot["control_plane_version"] = source["product_identity"]
            with self.subTest(mutation=mutation):
                self.assert_unscored(adapter.build_report(**kwargs))

    def test_incomplete_stored_authority_never_creates_performance_credit(self):
        for mutation in ("coverage", "tails", "ratios", "pin", "attempt"):
            kwargs = inputs()
            record = kwargs["benchmark_decision"]
            if mutation == "coverage":
                record["result"]["coverage"]["arms"]["candidate"]["observed_loads"] -= 1
            elif mutation == "tails":
                record["result"]["p95_ms_by_arm"]["reference"] = {}
            elif mutation == "ratios":
                record["result"]["ratios_by_load"] = {}
            elif mutation == "pin":
                record["manifest_sha256"] = "sha256:" + "0" * 64
            else:
                record["result"]["reasons"].append({"code": "decision_incomplete"})
            with self.subTest(mutation=mutation):
                self.assert_unscored(adapter.build_report(**kwargs))

    def test_nightly_native_authority_completion_and_failure_precedence(self):
        kwargs = inputs()
        nightly = {"correctness_battery": True, "selection": {"selected": ["baseline"]},
                   "runs": [{"id": "ll-nightly", "preset": "safe", "state": "done", "verdict": "PASS",
                             "requested_checks": ["baseline"], "checks": {"baseline": {"pass": 1, "fail": 0, "skip": 0, "error": 0}},
                             "verdict_reasons": [], "regressions": []}]}
        kwargs["live_report"] = nightly
        kwargs["runtime_evidence"]["live"].pop("run_id")
        kwargs["runtime_evidence"]["live"]["run_ids"] = ["ll-nightly"]
        self.assertEqual(adapter.build_report(**kwargs)["status"], "PASS")
        nightly["unfinished"] = ["ll-nightly"]
        self.assert_unscored(adapter.build_report(**kwargs))
        nightly["runs"][0]["verdict"] = "FAIL"
        self.assert_unscored(adapter.build_report(**kwargs), "FAIL")

    def test_live_only_qualifies_without_fabricating_a_performance_result(self):
        kwargs = inputs()
        kwargs.update(require_benchmark=False, benchmark_decision=None)
        result = adapter.build_report(**kwargs)
        self.assertEqual(result["status"], "PASS")
        self.assertEqual(result["correctness"]["status"], "PASS")
        self.assertEqual(result["performance"]["status"], "NOT_REQUESTED")
        self.assertFalse(result["performance"]["eligible"])
        self.assertIsNone(result["performance"]["metric"])

    def test_eligible_but_slower_candidate_fails_nonregression_gate(self):
        kwargs = inputs()
        manifest, reference, candidate = experiment()
        for index, load in enumerate(reference["loads"]):
            set_tail(candidate, index, load["samples"][0]["wall_ms"] * 2)
        kwargs["benchmark_decision"]["result"] = loadlab_decision.evaluate(
            manifest, reference, candidate, manifest_sha256=digest(manifest))
        self.assertGreater(kwargs["benchmark_decision"]["result"]["metric"], 1)
        result = adapter.build_report(**kwargs)
        self.assertEqual(result["status"], "FAIL")
        self.assertTrue(result["performance"]["eligible"])
        self.assertEqual(result["performance"]["metric"], kwargs["benchmark_decision"]["result"]["metric"])
        self.assertEqual(result["correctness"]["status"], "PASS")
        self.assertIn("benchmark_metric_regression", result["blockers"])

    def test_native_full_default_and_partial_bank_do_not_share_a_passing_verdict(self):
        kwargs = inputs()
        loads = ["load-" + str(index) for index in range(8)]
        case_digest = "sha256:" + "a" * 64
        bank = {"case_set_id": "underload-500-v1", "case_set_sha256": case_digest,
                "defined": 549, "observed": 549, "executed": 549, "passed": 549, "failed": 0, "unproven": 0,
                "complete": True, "identity_matches": True, "cleanup_verified": True}
        nightly = {"correctness_battery": True, "selection": {"selected": ["baseline"]},
                   "native_plan": {"load_ids": loads, "case_set_id": bank["case_set_id"],
                                   "case_set_sha256": case_digest, "case_count": 549},
                   "runs": [{"id": "ll-" + lid, "preset": lid, "state": "done", "verdict": "PASS",
                             "requested_checks": ["baseline"],
                             "checks": {"baseline": {"pass": 1, "fail": 0, "skip": 0, "error": 0}},
                             "dynamic_cases": copy.deepcopy(bank), "verdict_reasons": [], "regressions": []}
                            for lid in loads]}
        kwargs.update(live_report=nightly, require_benchmark=False, benchmark_decision=None)
        kwargs["runtime_evidence"]["live"].pop("run_id")
        kwargs["runtime_evidence"]["live"]["run_ids"] = [run["id"] for run in nightly["runs"]]
        self.assertEqual(adapter.build_report(**kwargs)["status"], "PASS")
        self.assertEqual(adapter.build_report(**kwargs)["correctness"]["dynamic"]["passed_case_loads"], 549 * 8)
        for mutation in ("missing", "partial", "bank_identity", "skip", "missing_counter"):
            changed = copy.deepcopy(kwargs)
            row = changed["live_report"]["runs"][0]
            if mutation == "missing":
                changed["live_report"]["runs"].pop()
            elif mutation == "partial":
                row["dynamic_cases"].update(complete=False, passed=548, unproven=1)
            elif mutation == "bank_identity":
                row["dynamic_cases"]["case_set_sha256"] = "sha256:" + "c" * 64
            elif mutation == "skip":
                row["checks"]["baseline"]["skip"] = 1
            else:
                del row["checks"]["baseline"]["error"]
            with self.subTest(mutation=mutation):
                self.assert_unscored(adapter.build_report(**changed))

    def test_untrusted_markdown_and_secret_bodies_are_not_published(self):
        kwargs = inputs()
        kwargs["repository"] = "<script>|[click](https://evil.invalid)"
        kwargs["live_report"]["diff"] = {"regression": [{"check": "x|<img>", "detail": "Bearer SUPERSECRET"}]}
        kwargs["benchmark_decision"]["result"]["reasons"] = [{"code": "blocked", "detail": "password=SUPERSECRET"}]
        kwargs["evidence_links"] += ["https://user:SUPERSECRET@example.com/x", "https://example.com/x?token=SUPERSECRET",
                                     "javascript:alert(1)"]
        markdown = adapter.render_report(**kwargs)
        self.assertNotIn("SUPERSECRET", markdown)
        self.assertNotIn("<script>", markdown)
        self.assertNotIn("<img>", markdown)
        self.assertNotIn("javascript:", markdown)
        self.assertIn("\\|", markdown)

    def test_saved_failure_cannot_be_erased_by_incomplete_auxiliary_artifacts(self):
        kwargs = inputs()
        kwargs["live_report"] = {"verdict": "FAIL"}
        result = adapter.build_report(**kwargs)
        self.assert_unscored(result, "FAIL")
        self.assertEqual(result["correctness"]["native_status"], "FAIL")

    def test_qualified_pair_uses_both_decision_arms_not_separate_live_capture(self):
        kwargs = differing_capture_inputs()
        result = adapter.build_report(**kwargs)
        self.assertTrue(result["performance"]["eligible"])
        self.assertTrue(result["timings"]["comparison_eligible"])
        decision = kwargs["benchmark_decision"]["result"]
        for row in result["timings"]["loads"]:
            for arm in ("candidate", "reference"):
                bank = decision["coverage"]["arms"][arm]["loads"][row["load_id"]][0]
                self.assertEqual(row[arm], {
                    "n": bank["verified_journey_samples"], "p50_ms": None,
                    "p95_ms": decision["p95_ms_by_arm"][arm][row["load_id"]], "qualified": True})

    def test_ineligible_pair_retains_bound_capture_only_as_diagnostic(self):
        kwargs = differing_capture_inputs()
        kwargs["live_report"]["scorecard"]["counts"].update({"pass": 1, "fail": 1})
        result = adapter.build_report(**kwargs)
        self.assert_unscored(result, "FAIL")
        self.assertFalse(result["timings"]["comparison_eligible"])
        self.assertEqual(result["timings"]["loads"][0]["candidate"],
                         {"n": 7, "p50_ms": 12, "p95_ms": 777, "qualified": False})
        self.assertFalse(result["timings"]["loads"][0]["reference"]["qualified"])
        kwargs["runtime_evidence"]["timings"]["runs"][0]["capture_sha256"] = "0" * 64
        kwargs["benchmark_decision"] = None
        unbound = adapter.build_report(**kwargs)["timings"]
        self.assertTrue(all(row["candidate"] is None and row["reference"] is None
                            for row in unbound["loads"]))

    def test_decision_timings_preserve_real_sample_counts_without_invented_medians(self):
        kwargs = inputs()
        manifest, reference, candidate = experiment()
        extra = copy.deepcopy(candidate["loads"][0]["samples"][0])
        extra.update(sample_id="actual-extra-sample", t=[1100, 1100.1])
        candidate["loads"][0]["samples"].append(extra)
        kwargs["benchmark_decision"]["result"] = loadlab_decision.evaluate(
            manifest, reference, candidate, manifest_sha256=digest(manifest))
        result = adapter.build_report(**kwargs)
        self.assertEqual(result["status"], "PASS")
        timings = result["timings"]
        self.assertTrue(timings["comparison_eligible"])
        first = timings["loads"][0]
        self.assertEqual(first["candidate"], {"n": 21, "p50_ms": None, "p95_ms": 100, "qualified": True})
        self.assertEqual(first["reference"], {"n": 20, "p50_ms": None, "p95_ms": 100, "qualified": True})
        self.assertEqual(timings["operations"], [])
        self.assertEqual(result["performance"]["metric"], kwargs["benchmark_decision"]["result"]["metric"])

    def test_decision_timing_diagnostics_never_restore_failed_or_sparse_metric_credit(self):
        kwargs = inputs()
        manifest, reference, candidate = experiment()
        candidate["loads"][0]["cases"][0]["status"] = "fail"
        candidate["loads"][1]["samples"] = candidate["loads"][1]["samples"][:3]
        kwargs["benchmark_decision"]["result"] = loadlab_decision.evaluate(
            manifest, reference, candidate, manifest_sha256=digest(manifest))
        result = adapter.build_report(**kwargs)
        self.assert_unscored(result, "FAIL")
        self.assertFalse(result["timings"]["comparison_eligible"])
        # These are actual surviving immutable-decision tails, never a baseline
        # inferred from candidate/C0 or a fake sample count for absent tails.
        self.assertIsNotNone(result["timings"]["loads"][0]["candidate"])
        self.assertFalse(result["timings"]["loads"][0]["candidate"]["qualified"])
        self.assertIsNone(result["timings"]["loads"][1]["candidate"])
        self.assertTrue(all(row["reference"] is not None for row in result["timings"]["loads"]))
        kwargs["benchmark_decision"] = None
        unavailable = adapter.build_report(**kwargs)["timings"]
        self.assertTrue(all(row["candidate"] is None and row["reference"] is None for row in unavailable["loads"]))

    def test_unbound_or_duplicate_decision_coverage_cannot_supply_timing_counts(self):
        for mutation in ("pin", "binding", "duplicate", "missing", "bool", "nonfinite"):
            with self.subTest(mutation=mutation):
                kwargs = inputs()
                record = kwargs["benchmark_decision"]
                lid = next(iter(record["result"]["p95_ms_by_arm"]["candidate"]))
                banks = record["result"]["coverage"]["arms"]["candidate"]["loads"][lid]
                if mutation == "pin":
                    record["pin_id"] = "0" * 64
                elif mutation == "binding":
                    kwargs["runtime_evidence"]["benchmark"]["decision_id"] = "wrong"
                elif mutation == "duplicate":
                    banks.append(copy.deepcopy(banks[0]))
                elif mutation == "missing":
                    banks[0].pop("verified_journey_samples")
                elif mutation == "bool":
                    banks[0]["verified_journey_samples"] = True
                else:
                    record["result"]["p95_ms_by_arm"]["candidate"][lid] = float("inf")
                result = adapter.build_report(**kwargs)
                row = next(row for row in result["timings"]["loads"] if row["load_id"] == lid)
                self.assertIsNone(row["candidate"])


if __name__ == "__main__":
    unittest.main()
