"""Native hardgate regressions using the real bank and bounded recorded evidence."""
import copy
import hashlib
import unittest

import dynamic_cases
import loadlab_metrics as metrics


START, END = 100.0, 110.0


def bank_fixture():
    definitions = dynamic_cases.catalog()
    digest = dynamic_cases.bank_sha256()
    spec = {"dynamic_cases": {"case_set_sha256": digest}}
    rows = []
    for definition in definitions:
        cid = definition["case_id"]
        rows.append({"case_id": cid, "feature_id": definition["feature_id"], "oracle_id": definition["oracle_id"],
                     "definition_sha256": definition["definition_sha256"],
                     "status": "pass", "oracle_outcome": "pass", "executed": True, "oracle_verified": True,
                     "rep": 0, "t": [101.0, 109.0],
                     "evidence_sha256": "sha256:" + hashlib.sha256(cid.encode()).hexdigest(),
                     "cleanup": {"status": "pass", "pending_operations": [], "quarantined": []}})
    recorded = {"case_set_id": dynamic_cases.CASE_SET_ID, "case_set_sha256": digest,
                "results": rows, "cleanup": {"status": "pass", "remaining_sandboxes": 0,
                "remaining_snapshots": 0, "failure_categories": [],
                "pending_operations": [], "quarantined": []}}
    return spec, recorded


def load_fixture():
    spec = {"load": [{"gen": "mix"}, {"gen": "C11"}]}
    generators = {gid: {"ready_at": 99.0, "status": "started"} for gid in ("mix", "C11")}
    points = []
    for i, timestamp in enumerate((100.0, 102.0, 104.0, 106.0, 108.0, 109.5)):
        points.append({"generator_progress": {"observed_at": timestamp, "generators": {
            "mix": {"active": True, "primary_counter": "response_2xx",
                   "counters": {"response_2xx": 1000 + i}},
            "C11": {"active": True, "primary_counter": "verified_file_roundtrips",
                    "counters": {"verified_file_roundtrips": 50 + i, "ops": 10000 + 10 * i}}}}})
    return spec, points, generators


class NativeBankEvidenceTests(unittest.TestCase):
    def test_real_whole_bank_can_complete_but_subset_request_cannot_shrink_authority(self):
        spec, recorded = bank_fixture()
        complete = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertTrue(complete["complete"])
        self.assertEqual(complete["passed"], len(dynamic_cases.catalog()))
        self.assertEqual(complete["unproven"], 0)
        spec["dynamic_cases"]["case_ids"] = [recorded["results"][0]["case_id"]]
        recorded["results"] = recorded["results"][:1]
        subset = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertFalse(subset["complete"])
        self.assertEqual(subset["passed"], 1)
        self.assertEqual(subset["unproven"], complete["defined"] - 1)

    def test_failure_dominates_duplicate_pass_regardless_of_order(self):
        for failure_first in (False, True):
            with self.subTest(failure_first=failure_first):
                spec, recorded = bank_fixture()
                failure = copy.deepcopy(recorded["results"][0])
                failure["status"] = "fail"
                recorded["results"].insert(0 if failure_first else len(recorded["results"]), failure)
                result = metrics.dynamic_case_evidence(spec, recorded, START, END)
                self.assertFalse(result["complete"])
                self.assertEqual(result["failed"], 1)
                self.assertEqual(result["passed"], result["defined"] - 1)
                self.assertEqual(result["duplicate_case_ids"], [failure["case_id"]])

    def test_unqualified_case_never_gets_passing_credit(self):
        changes = {
            "wrong definition": {"definition_sha256": "sha256:" + "0" * 64},
            "wrong feature": {"feature_id": "not-the-pinned-feature"},
            "missing feature": {"feature_id": None},
            "incomplete oracle": {"oracle_outcome": "error"},
            "missing oracle outcome": {"oracle_outcome": None},
            "unknown case": {"case_id": "not-in-the-bank"},
            "skip": {"status": "skip", "executed": False},
            "unknown outcome": {"status": "unrecognized"},
            "crosses start": {"t": [99.0, 101.0]},
            "crosses end": {"t": [109.0, 111.0]},
            "not oracle verified": {"oracle_verified": False},
            "pending operation": {"cleanup": {"status": "pass", "pending_operations": ["exec-1"]}},
        }
        for label, change in changes.items():
            with self.subTest(label=label):
                spec, recorded = bank_fixture()
                recorded["results"][0].update(change)
                result = metrics.dynamic_case_evidence(spec, recorded, START, END)
                self.assertFalse(result["complete"])
                self.assertEqual(result["passed"], result["defined"] - 1)
                self.assertGreaterEqual(result["unproven"], 1)

    def test_final_owned_cleanup_and_bank_pin_are_independent_gates(self):
        for label, change in (
            ("remaining sandbox", {"remaining_sandboxes": 1}),
            ("remaining snapshot", {"remaining_snapshots": 1}),
            ("quarantine", {"quarantined": ["sandbox-1"]}),
            ("cleanup failure", {"failure_categories": ["delete_failed"]}),
        ):
            with self.subTest(label=label):
                spec, recorded = bank_fixture()
                recorded["cleanup"].update(change)
                result = metrics.dynamic_case_evidence(spec, recorded, START, END)
                self.assertFalse(result["complete"])
                self.assertFalse(result["cleanup_verified"])
        spec, recorded = bank_fixture()
        spec["dynamic_cases"]["case_set_sha256"] = "sha256:" + "0" * 64
        result = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertFalse(result["identity_matches"])
        self.assertFalse(result["complete"])

    def test_explicit_oracle_failure_survives_a_contradictory_passing_status(self):
        spec, recorded = bank_fixture()
        recorded["results"][0]["oracle_outcome"] = "fail"
        result = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertFalse(result["complete"])
        self.assertEqual(result["failed"], 1)
        self.assertEqual(result["observed_failures"], 1)
        self.assertEqual(result["passed"], result["defined"] - 1)
        self.assertEqual(result["unproven"], 0)
        self.assertEqual(result["outcomes"]["pass"], result["defined"])

    def test_cleanup_counts_require_measured_integer_zero_before_inventory_credit(self):
        import benchmark_inventory
        for key in ("remaining_sandboxes", "remaining_snapshots"):
            for value in (False, True, 0.0, .5, -1, None, "0", [], {}, float("nan"), float("inf")):
                with self.subTest(counter=key, value=value):
                    spec, recorded = bank_fixture()
                    recorded["cleanup"][key] = value
                    result = metrics.dynamic_case_evidence(spec, recorded, START, END)
                    self.assertFalse(result["cleanup_verified"])
                    self.assertFalse(result["complete"])
                    self.assertEqual(result["passed"], result["defined"])
                    _, passed, _, _ = benchmark_inventory._sets(
                        spec, recorded, {"running_window": [START, END]})
                    self.assertEqual(passed, set())
            spec, recorded = bank_fixture()
            del recorded["cleanup"][key]
            self.assertFalse(metrics.dynamic_case_evidence(spec, recorded, START, END)["cleanup_verified"])
        spec, recorded = bank_fixture()
        result = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertTrue(result["cleanup_verified"])
        self.assertTrue(result["complete"])
        _, passed, _, _ = benchmark_inventory._sets(spec, recorded, {"running_window": [START, END]})
        self.assertEqual(len(passed), result["defined"])

    def test_invalid_cleanup_does_not_erase_an_observed_oracle_failure(self):
        spec, recorded = bank_fixture()
        recorded["cleanup"]["remaining_sandboxes"] = False
        recorded["results"][0]["oracle_outcome"] = "fail"
        result = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertFalse(result["complete"])
        self.assertFalse(result["cleanup_verified"])
        self.assertEqual(result["failed"], 1)
        self.assertEqual(result["observed_failures"], 1)
        self.assertEqual(result["passed"], result["defined"] - 1)

    def test_clean_final_sweep_cannot_erase_an_explicit_per_case_cleanup_failure(self):
        import benchmark_inventory
        spec, recorded = bank_fixture()
        recorded["results"][0]["cleanup"]["failure_categories"] = ["delete_failed"]
        result = metrics.dynamic_case_evidence(spec, recorded, START, END)
        self.assertFalse(result["complete"])
        self.assertTrue(result["cleanup_verified"])
        self.assertEqual(result["passed"], result["defined"] - 1)
        self.assertEqual(result["unproven"], 1)
        self.assertEqual(result["failed"], 0)
        _, passed, _, _ = benchmark_inventory._sets(spec, recorded, {"running_window": [START, END]})
        self.assertEqual(passed, set())


class NativeLoadEvidenceTests(unittest.TestCase):
    def evidence(self, spec, points, generators):
        return metrics.load_window_evidence(spec, points, START, END, generators)

    def test_all_independent_workers_have_positive_in_window_progress(self):
        spec, points, generators = load_fixture()
        result = self.evidence(spec, points, generators)
        self.assertTrue(result["verified"], result["reasons"])
        self.assertEqual(set(result["generators"]), {"mix", "C11"})
        self.assertEqual(result["generators"]["C11"]["counter_delta"], 5)
        for point in points:
            del point["generator_progress"]["generators"]["C11"]
        missing = self.evidence(spec, points, generators)
        self.assertFalse(missing["verified"])
        self.assertIsNone(missing["generators"]["C11"]["counter_delta"])

    def test_lifetime_traffic_outside_window_cannot_supply_progress(self):
        spec, points, generators = load_fixture()
        before, after = copy.deepcopy(points[0]), copy.deepcopy(points[-1])
        before["generator_progress"]["observed_at"] = 99.9
        after["generator_progress"]["observed_at"] = END
        for point in points:
            point["generator_progress"]["generators"]["C11"]["counters"]["verified_file_roundtrips"] = 50
        result = self.evidence(spec, [before, *points, after], generators)
        self.assertFalse(result["verified"])
        self.assertEqual(result["generators"]["C11"]["counter_delta"], 0)

    def test_verified_roundtrips_not_ops_are_c11_progress_authority(self):
        spec, points, generators = load_fixture()
        for point in points:
            row = point["generator_progress"]["generators"]["C11"]
            row["primary_counter"] = "ops"
            row["counters"]["verified_file_roundtrips"] = 50
        self.assertFalse(self.evidence(spec, points, generators)["verified"])

    def test_readiness_liveness_and_counter_continuity_are_required(self):
        for mode in ("late ready", "not started", "dead worker", "counter reset", "counter changed"):
            with self.subTest(mode=mode):
                spec, points, generators = load_fixture()
                if mode == "late ready":
                    generators["C11"]["ready_at"] = 100.1
                elif mode == "not started":
                    generators["C11"]["status"] = "failed"
                else:
                    row = points[2]["generator_progress"]["generators"]["C11"]
                    if mode == "dead worker":
                        row["active"] = False
                    elif mode == "counter reset":
                        row["counters"]["verified_file_roundtrips"] = 0
                    else:
                        row["primary_counter"] = "ops"
                self.assertFalse(self.evidence(spec, points, generators)["verified"])

    def test_sparse_or_boundary_gapped_checkpoints_cannot_attest_window(self):
        for indexes in ((0,), (0, 1, 4, 5), (2, 3, 4, 5), (0, 1, 2, 3)):
            with self.subTest(indexes=indexes):
                spec, points, generators = load_fixture()
                selected = [points[i] for i in indexes]
                self.assertFalse(self.evidence(spec, selected, generators)["verified"])

    def test_conflicting_same_timestamp_counters_are_not_independent_progress(self):
        spec, points, generators = load_fixture()
        for point in points:
            point["generator_progress"]["generators"]["C11"]["counters"]["verified_file_roundtrips"] = 50
        conflicting = copy.deepcopy(points[-1])
        conflicting["generator_progress"]["generators"]["C11"]["counters"]["verified_file_roundtrips"] = 51
        result = self.evidence(spec, [*points, conflicting], generators)
        self.assertFalse(result["verified"])
        self.assertEqual(result["generators"]["C11"]["counter_delta"], 1)

    def test_slow_workers_can_plateau_without_fabricating_a_duty_cycle_requirement(self):
        spec, points, generators = load_fixture()
        for i, point in enumerate(points):
            point["generator_progress"]["generators"]["C11"]["counters"]["verified_file_roundtrips"] = 50 + (i == len(points) - 1)
        result = self.evidence(spec, points, generators)
        self.assertTrue(result["verified"], result["reasons"])
        self.assertEqual(result["generators"]["C11"]["counter_delta"], 1)

    def test_discrete_progress_rejects_fractional_boolean_and_malformed_observations(self):
        for gid, primary in (("mix", "response_2xx"), ("C11", "verified_file_roundtrips"),
                             ("C1", "ops"), ("scenario:local", "completed")):
            for value in (.1, 0.0, False, True, -1, None, "1", [], {}, float("nan"), float("inf")):
                with self.subTest(generator=gid, value=value):
                    spec, points, _ = load_fixture()
                    spec["load"] = [{"gen": gid}]
                    generators = {gid: {"ready_at": 99.0, "status": "started"}}
                    for i, point in enumerate(points):
                        point["generator_progress"]["generators"] = {
                            gid: {"active": True, "primary_counter": primary, "counters": {primary: i}}}
                    # An interior bad reading cannot be hidden by valid endpoints.
                    points[2]["generator_progress"]["generators"][gid]["counters"][primary] = value
                    result = self.evidence(spec, points, generators)
                    self.assertFalse(result["verified"])
                    self.assertEqual(result["generators"][gid]["availability"], "unavailable")
                    self.assertIsNone(result["generators"][gid]["counter_delta"])
            spec, points, _ = load_fixture()
            spec["load"] = [{"gen": gid}]
            for i, point in enumerate(points):
                point["generator_progress"]["generators"] = {
                    gid: {"active": True, "primary_counter": primary, "counters": {primary: i / 10}}}
            self.assertFalse(self.evidence(spec, points, generators)["verified"])
            del points[2]["generator_progress"]["generators"][gid]["counters"][primary]
            missing = self.evidence(spec, points, generators)
            self.assertFalse(missing["verified"])
            self.assertIsNone(missing["generators"][gid]["counter_delta"])

    def test_discrete_progress_has_no_arbitrary_count_cap_or_fractional_time_restriction(self):
        for base in (0, 2 ** 53, 10 ** 400):
            with self.subTest(base=base):
                spec, points, generators = load_fixture()
                for i, point in enumerate(points):
                    snapshot = point["generator_progress"]
                    snapshot["observed_at"] += .125
                    for row in snapshot["generators"].values():
                        row["counters"][row["primary_counter"]] = base + (i == len(points) - 1)
                result = self.evidence(spec, points, generators)
                self.assertTrue(result["verified"], result["reasons"])
                for row in result["generators"].values():
                    self.assertEqual(row["counter_delta"], 1)
        self.assertEqual(metrics.distribution([.125, .375])["p50_ms"], .25)


class QualifiedJourneyTests(unittest.TestCase):
    def fixture(self):
        import benchmark_plan
        import loadlab_decision
        definition = benchmark_plan.journey_definition()
        spec = {"journey_reps": {"W1": 20}, "reps": 3}
        rows = [{**definition, "sample_id": f"journey-{i}", "status": "pass", "grade": "~",
                 "executed": True, "oracle_verified": True, "timing_verified": True,
                 "scope": loadlab_decision.JOURNEY_SCOPE, "includes_retries_and_waits": True,
                 "wall_ms": 100, "t": [START + i * .4, START + i * .4 + .1],
                 "actual_completed_at": START + i * .4 + .1} for i in range(20)]
        evidence = {"workflows": {"W1": {"repetitions": rows}}}
        return spec, evidence, definition, loadlab_decision.JOURNEY_SCOPE

    def test_passing_warning_grade_does_not_excuse_missing_timing_or_window_proof(self):
        for change in ({}, {"timing_verified": False}, {"scope": None},
                       {"includes_retries_and_waits": False}, {"t": [END - .05, END + .05]},
                       {"sample_id": "journey-0"}, {"definition_sha256": "sha256:" + "0" * 64}):
            with self.subTest(change=change):
                spec, evidence, definition, scope = self.fixture()
                evidence["workflows"]["W1"]["repetitions"][-1].update(change)
                qualified = metrics.qualified_journeys(spec, evidence, [START, END], definition, scope)
                self.assertEqual(qualified, not change)

    def test_sparse_verified_journeys_cannot_satisfy_declared_repetitions(self):
        spec, evidence, definition, scope = self.fixture()
        evidence["workflows"]["W1"]["repetitions"].pop()
        self.assertFalse(metrics.qualified_journeys(spec, evidence, [START, END], definition, scope))

    def test_actual_completion_must_be_known_consistent_and_enclosed_even_with_verified_mapping(self):
        for label, change in (
            ("missing", {"actual_completed_at": None}),
            ("nonfinite", {"actual_completed_at": float("nan")}),
            ("inconsistent", {"actual_completed_at": 109.5}),
            ("late within mapping tolerance", {
                "t": [109.899, 109.999], "actual_completed_at": 110.005}),
            ("wrong journey", {"journey_id": "W2"}),
        ):
            with self.subTest(label=label):
                spec, evidence, definition, scope = self.fixture()
                evidence["workflows"]["W1"]["repetitions"][-1].update(change)
                self.assertFalse(metrics.qualified_journeys(spec, evidence, [START, END], definition, scope))

    def test_complete_actual_observation_can_end_exactly_at_window_boundary(self):
        spec, evidence, definition, scope = self.fixture()
        evidence["workflows"]["W1"]["repetitions"][-1].update(
            t=[109.9, 110.0], actual_completed_at=110.0)
        self.assertTrue(metrics.qualified_journeys(spec, evidence, [START, END], definition, scope))


if __name__ == "__main__":
    unittest.main()
