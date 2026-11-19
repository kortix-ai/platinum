"""Offline scenario identity/interpretation invariants; never starts a load generator."""
import copy
import unittest

import loadlab_scenarios as scenarios
import loadlab_identity
from test_loadlab_identity import product_fixture


def normalized_spec(**changes):
    return {"scenario_id": "api-read-pressure", "label": "same displayed scenario", "target": "lane",
            "template": "pt-base", "duration_s": 300, "warmup_s": 30, "recovery_s": 120,
            "reps": 3, "dangerous": False, "load": [{"gen": "C8", "intensity": .6, "level": "knee"}],
            "workflows": ["W1"], "checks": ["exec.rtt", "wf.files.atomic_visibility"], **changes}


def passing_receipt(rid="a", **spec_changes):
    """A complete saved receipt fixture, not a mocked gate or running-platform claim."""
    spec = normalized_spec(**spec_changes)
    checks = {cid: {"pass": 2, "fail": 0, "skip": 0, "error": 0,
                    "observations": [{"status": "pass"}, {"status": "pass"}]} for cid in spec["checks"]}
    file_checks = {cid: {"observations": 2, "outcomes": {"pass": 2},
                         "totals": {"verified_checkpoints": 8, "verified_logical_bytes": 4096,
                                    "verification_failures": 0, "state_loss": 0}}
                   for cid in spec["checks"] if cid.startswith("wf.files.")}
    workflows = {wid: {"observed_repetitions": 3, "missing_repetitions": 0,
                       "outcomes": {"pass": 3, "fail": 0, "error": 0, "skip": 0, "unknown": 0},
                       "repetitions": [{"status": "pass", "grade": "✓"} for _ in range(3)]}
                 for wid in spec["workflows"]}
    recovery = {"requested_s": spec["recovery_s"], "availability": "observed", "verdict": "PASS",
                "verdict_reasons": [], "window": [500, 500 + spec["recovery_s"]], "shutdown_verified": True,
                "worker_errors": [], "checks": copy.deepcopy(checks), "workflows": copy.deepcopy(workflows),
                "grades": {w: "✓" for w in spec["workflows"]},
                "rep_grades": {w: ["✓"] * 3 for w in spec["workflows"]},
                "file_verification": {"by_check": copy.deepcopy(file_checks)}}
    before = product_fixture()
    after = product_fixture(at=max(650, 101 + spec["duration_s"], 501 + spec["recovery_s"]))
    summary = {"verdict": "PASS", "verdict_reasons": [], "running_s": spec["duration_s"],
               "cleanup": {"leaked": 0}, "leaked": 0, "state_loss": 0,
               "grades": {w: "✓" for w in spec["workflows"]},
               "rep_grades": {w: ["✓"] * 3 for w in spec["workflows"]},
               "baselines": {w: {"_reps": 3} for w in spec["workflows"]}, "checks": checks,
               "load": {"generators": {e["gen"]: {"status": "started", "ops": 500, "rounds": 2} for e in spec["load"]}},
               "recovery": copy.deepcopy(recovery),
               "evidence": {"version": 1, "source": {"instrument_sha256": "instrument-a", "baseline_identity": "baseline-a",
                           "product_identity": before["control_plane_version"],
                           "product_observation": loadlab_identity.stability(before, after),
                           "configuration_signature": scenarios.configuration_signature(spec)},
                            "window": {"start": 100, "end": 100 + spec["duration_s"], "duration_s": spec["duration_s"]}, "requests": {"n": 500},
                            "workflows": workflows, "file_verification": {"by_check": file_checks}, "recovery": recovery,
                            "generators": {"recorded": {e["gen"]: {"availability": "observed"} for e in spec["load"]}}}}
    return {"id": rid, "state": "done", "spec": spec, "summary": summary}


class ConfigurationIdentityTests(unittest.TestCase):
    def test_same_label_different_actual_intensity_target_or_checks_never_collide(self):
        base = normalized_spec()
        signature = scenarios.configuration_signature(base)
        for changes in ({"target": "twin"}, {"load": [{"gen": "C8", "intensity": .2, "level": "small"}]},
                        {"checks": ["exec.rtt"]}, {"template": "other-template"}, {"duration_s": 600},
                        {"warmup_s": 60}, {"recovery_s": 0}, {"reps": 4}, {"workflows": ["W5"]}):
            with self.subTest(changes=changes):
                self.assertNotEqual(signature, scenarios.configuration_signature({**base, **changes}))


    def test_edited_preset_is_explicitly_customized_not_nominal_by_name(self):
        nominal = scenarios.get_scenario("api-read-pressure")["spec"]
        self.assertFalse(scenarios.scenario_identity(nominal)["customized"])
        edited = copy.deepcopy(nominal)
        edited["load"][0]["intensity"] = .2
        edited["load"][0]["level"] = "small"
        identity = scenarios.scenario_identity(edited)
        self.assertEqual(identity["scenario_id"], nominal["scenario_id"])
        self.assertTrue(identity["customized"])
        self.assertNotEqual(identity["configuration_signature"], identity["nominal_configuration_signature"])

    def test_legacy_or_nonfinite_configuration_never_gets_invented_defaults(self):
        for missing in ("target", "duration_s", "warmup_s", "recovery_s", "reps", "load", "workflows", "checks"):
            spec = normalized_spec()
            del spec[missing]
            with self.subTest(missing=missing):
                with self.assertRaises(ValueError):
                    scenarios.configuration_signature(spec)
                identity = scenarios.scenario_identity(spec)
                self.assertIsNone(identity["configuration_signature"])
                self.assertIsNone(identity["customized"])
        for value in (float("nan"), float("inf"), True):
            with self.subTest(value=value), self.assertRaises(ValueError):
                scenarios.configuration_signature(normalized_spec(recovery_s=value))



class ComparisonEligibilityTests(unittest.TestCase):
    def codes(self, result):
        return {r["code"] for r in result["reasons"]}

    def test_complete_compatible_receipts_allow_descriptive_inspection_not_performance_claim(self):
        result = scenarios.comparison_eligibility([passing_receipt(), passing_receipt("b")])
        self.assertTrue(result["eligible"], result["reasons"])
        self.assertTrue(result["side_by_side"])
        self.assertFalse(result["pooled_percentiles"])
        self.assertFalse(result["statistical_performance_win"])
        self.assertFalse(result["causal_performance_win"])

    def test_same_label_does_not_bypass_different_saved_configuration(self):
        for changes in ({"target": "twin"}, {"checks": ["exec.rtt"]},
                        {"load": [{"gen": "C8", "intensity": .2, "level": "small"}]}):
            with self.subTest(changes=changes):
                result = scenarios.comparison_eligibility([passing_receipt(), passing_receipt("b", **changes)])
                self.assertFalse(result["eligible"])
                self.assertIn("different_configuration_signature", self.codes(result))
                self.assertTrue(result["side_by_side"])

    def test_reordered_execution_schedules_cannot_establish_comparison_eligibility(self):
        schedules = {
            "checks": ["exec.rtt", "wf.files.atomic_visibility"],
            "workflows": ["W1", "W5"],
            "load": [{"gen": "C8", "intensity": .6, "level": "knee"},
                     {"gen": "C11", "intensity": .2, "level": "small"}],
        }
        for field, order in schedules.items():
            with self.subTest(field=field):
                a = passing_receipt("a", **{field: order})
                b = passing_receipt("b", **{field: list(reversed(order))})
                result = scenarios.comparison_eligibility([a, b])
                self.assertFalse(result["eligible"])
                self.assertIn("different_configuration_signature", self.codes(result))
                self.assertTrue(result["side_by_side"])

    def test_missing_legacy_and_changed_product_instrument_baseline_identity_are_explicit(self):
        for key in ("product_identity", "baseline_identity", "instrument_sha256"):
            for missing in (True, False):
                a, b = passing_receipt(), passing_receipt("b")
                source = b["summary"]["evidence"]["source"]
                if missing:
                    del source[key]
                else:
                    source[key] += "-changed"
                result = scenarios.comparison_eligibility([a, b])
                with self.subTest(key=key, missing=missing):
                    self.assertFalse(result["eligible"])
                    self.assertIn(("missing_" if missing else "different_") + key, self.codes(result))
        b = passing_receipt("legacy")
        b["summary"].pop("evidence")
        result = scenarios.comparison_eligibility([passing_receipt(), b])
        self.assertFalse(result["eligible"])
        self.assertIn("configuration_unproven", self.codes(result))

    def test_saved_spec_edit_cannot_reuse_recorded_signature(self):
        b = passing_receipt("edited")
        b["spec"]["load"][0]["intensity"] = .7
        result = scenarios.comparison_eligibility([passing_receipt(), b])
        self.assertIn("configuration_unproven", self.codes(result))
        self.assertFalse(result["eligible"])

    def test_older_pass_never_neutralizes_later_failure_invalid_or_missing_recovery(self):
        for outcome in ("FAIL", "INVALID", "UNPROVEN"):
            b = passing_receipt("latest")
            b["summary"]["verdict"] = outcome
            b["ended"] = 200
            a = passing_receipt("older")
            a["ended"] = 100
            result = scenarios.comparison_eligibility([a, b])
            with self.subTest(outcome=outcome):
                self.assertFalse(result["eligible"])
                self.assertEqual(result["run_ids"], ["older", "latest"])
                self.assertTrue(any(r["run_id"] == "latest" for r in result["reasons"]))
        b = passing_receipt("latest")
        b["summary"]["evidence"].pop("recovery")
        self.assertFalse(scenarios.comparison_eligibility([passing_receipt(), b])["eligible"])

    def test_stale_pass_does_not_erase_check_workflow_generator_file_or_cleanup_failure(self):
        def mutations(b):
            summary = b["summary"]
            return [
                lambda: summary["checks"]["exec.rtt"].update(fail=1),
                lambda: summary["checks"]["exec.rtt"]["observations"].append({"status": "skip"}),
                lambda: summary["checks"]["exec.rtt"].pop("observations"),
                lambda: summary["rep_grades"]["W1"].append("✗"),
                lambda: summary["evidence"]["workflows"]["W1"]["outcomes"].update(error=1),
                lambda: summary["evidence"]["workflows"]["W1"]["repetitions"].append({"status": "error", "grade": "?"}),
                lambda: summary["load"]["generators"]["C8"].update(generator_invalid="saturated"),
                lambda: summary["evidence"]["file_verification"]["by_check"]["wf.files.atomic_visibility"]["totals"].update(byte_mismatches=1),
                lambda: summary["cleanup"].update(leaked=1),
                lambda: summary["evidence"]["recovery"]["checks"]["exec.rtt"].update(fail=1),
                lambda: summary["evidence"]["recovery"]["rep_grades"]["W1"].append("?"),
                lambda: summary["evidence"]["recovery"].update(shutdown_verified=False),
                lambda: summary["evidence"]["recovery"]["workflows"]["W1"]["outcomes"].update(fail=1),
                lambda: summary["evidence"]["recovery"]["file_verification"]["by_check"]["wf.files.atomic_visibility"]["totals"].update(state_loss=1),
                lambda: summary["recovery"].update(verdict="FAIL"),
            ]
        for i in range(len(mutations(passing_receipt()))):
            b = passing_receipt("stale-pass")
            mutations(b)[i]()
            with self.subTest(mutation=i):
                result = scenarios.comparison_eligibility([passing_receipt(), b])
                self.assertFalse(result["eligible"], result)
                self.assertTrue(result["side_by_side"])

    def test_missing_host_identity_changes_and_unbound_collection_block_comparison(self):
        for defect in ("legacy", "kernel", "restarted", "binary", "host_set", "late_before", "early_after", "interval_missing"):
            with self.subTest(defect=defect):
                run = passing_receipt("b")
                source = run["summary"]["evidence"]["source"]
                proof = source["product_observation"]
                if defect == "legacy":
                    source.pop("product_observation")
                elif defect == "late_before":
                    proof["before"]["completed_at"] = 101
                elif defect == "early_after":
                    proof["after"]["observed_at"] = 619
                elif defect == "interval_missing":
                    proof["after"].pop("observed_at")
                elif defect == "host_set":
                    proof["after"]["hosts"]["other"] = proof["after"]["hosts"].pop("host-a")
                else:
                    field, value = {"kernel": ("kernel_release", "different"),
                                    "restarted": ("agent_main_pid", 456),
                                    "binary": ("agent_executable_sha256", "f" * 64)}[defect]
                    proof["after"]["hosts"]["host-a"][field] = value
                # Retain the original claimed stable flag: raw snapshots, not flags, decide.
                result = scenarios.comparison_eligibility([passing_receipt(), run])
                self.assertFalse(result["eligible"], result)
                self.assertTrue(result["side_by_side"])

    def test_claimed_duration_cannot_hide_short_or_inconsistent_stress_timestamps(self):
        for end in (110, 450):
            with self.subTest(end=end):
                run = passing_receipt("bad-window")
                run["summary"]["evidence"]["window"]["end"] = end
                result = scenarios.comparison_eligibility([passing_receipt(), run])
                self.assertFalse(result["eligible"], result)
                self.assertIn("incomplete_evidence", self.codes(result))
                self.assertEqual(result["run_ids"], ["a", "bad-window"])

    def test_recovery_inside_stress_cannot_be_qualified_as_post_load(self):
        run = passing_receipt("overlapping")
        run["summary"]["evidence"]["recovery"]["window"] = [110, 230]
        run["summary"]["recovery"]["window"] = [110, 230]
        result = scenarios.comparison_eligibility([passing_receipt(), run])
        self.assertFalse(result["eligible"], result)
        self.assertIn("incomplete_evidence", self.codes(result))
        self.assertFalse(result["statistical_performance_win"])

    def test_nonfinite_running_or_recovery_time_does_not_bypass_completeness(self):
        for field in ("running", "recovery_end"):
            with self.subTest(field=field):
                run = passing_receipt("nonfinite")
                if field == "running":
                    run["summary"]["running_s"] = float("nan")
                else:
                    run["summary"]["evidence"]["recovery"]["window"][1] = float("nan")
                    run["summary"]["recovery"]["window"][1] = float("nan")
                result = scenarios.comparison_eligibility([passing_receipt(), run])
                self.assertFalse(result["eligible"], result)
                self.assertIn("incomplete_evidence", self.codes(result))

    def test_recovery_can_start_at_the_stress_end_without_an_invented_idle_gap(self):
        run = passing_receipt("handoff")
        start = run["summary"]["evidence"]["window"]["end"]
        window = [start, start + run["spec"]["recovery_s"]]
        run["summary"]["recovery"]["window"] = window
        run["summary"]["evidence"]["recovery"]["window"] = window
        result = scenarios.comparison_eligibility([passing_receipt(), run])
        self.assertTrue(result["eligible"], result["reasons"])
        self.assertFalse(result["statistical_performance_win"])
        self.assertFalse(result["causal_performance_win"])

    def test_missing_actual_spec_is_not_inferred_from_a_known_scenario(self):
        b = passing_receipt("b")
        b.pop("spec")
        result = scenarios.comparison_eligibility([passing_receipt(), b])
        self.assertFalse(result["eligible"])
        self.assertIn("missing_configuration", self.codes(result))


if __name__ == "__main__":
    unittest.main()
