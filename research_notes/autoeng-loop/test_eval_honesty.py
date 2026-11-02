"""Offline semantic evaluator regressions: no target, credentials or state writes.

python3 -m unittest discover -s research_notes/autoeng-loop -p 'test_eval*.py'
"""
import copy
import importlib.util
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("eval_redteam_sim", HERE / "redteam-sim" / "sim.py")
sim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sim)
sim.configure(str(HERE))
import evalspec
import rate


class EvaluationHonesty(unittest.TestCase):
    def setUp(self):
        state = self.enterContext(TemporaryDirectory(prefix="eval-honesty-"))
        self.enterContext(mock.patch.multiple(
            rate, STATE=state, LB_JSONL=f"{state}/leaderboard.jsonl", LB_JSON=f"{state}/leaderboard.json",
            SUITE_LEDGER=f"{state}/suite.jsonl", QUEUE=f"{state}/queue", STATUS=f"{state}/status.json"))
        for name in ("sh", "BenchTarget"):
            self.enterContext(mock.patch.object(rate, name, side_effect=AssertionError("offline scorer only")))
        self.enterContext(mock.patch.object(
            rate.subprocess, "run", side_effect=AssertionError("offline scorer cannot launch a runner")))
        self.cases, self.pool = sim.smoke_cases()

    def test_actual_scorer_falsification_cases(self):
        for name, (rows, expected) in self.cases.items():
            with self.subTest(case=name):
                card = evalspec.score(rows, suite_rows=self.pool)
                self.assertEqual(card["verdict"], expected, card)

    def test_historical_exam_retains_legacy_client_policy(self):
        rows, _ = self.cases["missing-client-cohort"]
        historical = evalspec.score(rows, exam="exam-v5", suite_rows=self.pool)
        current = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(historical["verdict"], "WIN", historical)
        self.assertEqual(current["verdict"], "NEUTRAL", current)

    def test_duplicate_metric_does_not_overwrite_observation(self):
        rows, _ = self.cases["real-client-speedup"]
        rows = copy.deepcopy(rows)
        rows.append(copy.deepcopy(rows[0]))
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "INVALID", card)
        self.assertTrue(any("duplicate metric" in reason for reason in card["invalid"]))

    def test_invalid_timing_is_not_silently_dropped(self):
        for value in (0, -1, float("inf"), float("nan"), True):
            for field in ("units", "samples", "client_samples"):
                with self.subTest(value=value, field=field):
                    rows = copy.deepcopy(self.cases["real-client-speedup"][0])
                    rows[0][field] = [value, 1000]
                    card = evalspec.score(rows, suite_rows=self.pool)
                    self.assertEqual(card["verdict"], "INVALID", card)

    def test_baseline_failure_is_not_charged_to_candidate(self):
        rows = copy.deepcopy(self.cases["real-client-speedup"][0])
        rows[0]["verified"] = 0
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "INVALID", card)
        self.assertTrue(any("0/4 verified" in reason for reason in card["invalid"]))

    def test_missing_verification_and_fingerprint_are_not_evidence(self):
        for field in ("verified", "n", "md5", "kernel"):
            with self.subTest(field=field):
                rows = copy.deepcopy(self.cases["real-client-speedup"][0])
                rows[0].pop(field)
                card = evalspec.score(rows, suite_rows=self.pool)
                self.assertEqual(card["verdict"], "INVALID", card)

    def test_mismatched_aa_reference_is_not_borrowed(self):
        rows = self.cases["identical-A/A"][0]
        for field in ("agent_md5", "kernel"):
            with self.subTest(field=field):
                pool = copy.deepcopy(self.pool)
                for run in pool:
                    run["fingerprint"][field] = "unrelated"
                card = evalspec.score(rows, suite_rows=pool)
                self.assertEqual(card["noise"]["aa_nu0"], 0)
                self.assertGreater(card["noise"]["pair_sd_pct"], 0)
                self.assertEqual(card["verdict"], "NEUTRAL", card)

    def test_disjoint_metric_histories_do_not_create_zero_noise(self):
        weights = {s: w for s, w in evalspec.WEIGHTS["default"].items() if w}
        pool = []
        for scenario in weights:
            for _ in range(5):
                run = copy.deepcopy(self.pool[0])
                run["scenarios"] = {scenario: run["scenarios"][scenario]}
                pool.append(run)
        aa = evalspec.aa_pool(pool, weights, strict=True)
        self.assertEqual(aa["n_pairs"], 0)
        self.assertEqual(set(aa["missing"]), set(weights))
        card = evalspec.score(self.cases["identical-A/A"][0], suite_rows=pool)
        self.assertGreater(card["noise"]["pair_sd_pct"], 0)

    def test_incomplete_or_failed_aa_history_does_not_calibrate(self):
        weights = {s: w for s, w in evalspec.WEIGHTS["default"].items() if w}
        for mutation in (lambda r: r.pop("fingerprint"),
                         lambda r: r["scenarios"]["resume_remote"].update(verified=0),
                         lambda r: r["scenarios"]["resume_remote"].update(units=[float("nan")])):
            pool = copy.deepcopy(self.pool)
            for run in pool:
                mutation(run)
            aa = evalspec.aa_pool(pool, weights, strict=True)
            self.assertEqual(aa["n_pairs"], 0)
            self.assertIn("resume_remote", aa["missing"])

    def test_nonwinning_card_cannot_stop_as_win(self):
        card = evalspec.score(self.cases["missing-client-cohort"][0], suite_rows=self.pool)
        self.assertEqual(card["verdict"], "NEUTRAL", card)
        # Preserve the real scorecard's unconfirmed-client decision while choosing
        # a nonzero SE that places this look above the statistical boundary.
        card["se"] = 0.001
        self.assertEqual(evalspec.interim(card, 1, 4)["decision"], "CONTINUE")

    def test_giga_flaky_and_transient_evidence_cannot_clear_gate(self):
        base = {"files.binary": {"status": "pass", "detail": "ok"}}
        for detail, flaky in (("wrong bytes", {"files.binary"}), ("HTTP 503 host saturated", set())):
            rows = copy.deepcopy(self.cases["real-client-speedup"][0])
            rows[-1] = rate.giga_row(1, base, {"files.binary": {"status": "fail", "detail": detail}}, flaky=flaky)
            card = evalspec.score(rows, suite_rows=self.pool)
            self.assertEqual(card["verdict"], "INVALID", card)

    def test_known_candidate_break_stays_failure_with_other_missing_control(self):
        rows = copy.deepcopy(self.cases["real-client-speedup"][0])
        rows[-1] = rate.giga_row(1,
            {"files.binary": {"status": "pass", "detail": "ok"}},
            {"files.binary": {"status": "fail", "detail": "wrong bytes"},
             "other.check": {"status": "pass", "detail": "ok"}}, flaky=set())
        rows[-1]["trial_id"] = "offline-simulation"
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "FAIL", card)
        self.assertTrue(any("files.binary" in gate for gate in card["gates"]))

    def test_historical_giga_controls_keep_original_contract(self):
        candidate = {"files.binary": {"status": "pass", "detail": "ok"}}
        legacy = rate.giga_row(1, {}, candidate, flaky=set(), strict=False)
        current = rate.giga_row(1, {}, candidate, flaky=set())
        rows = copy.deepcopy(self.cases["real-client-speedup"][0])
        rows[-1] = legacy
        historical = evalspec.score(rows, exam="exam-v5", suite_rows=self.pool)
        self.assertEqual(historical["verdict"], "WIN", historical)
        rows[-1] = current
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "INVALID", card)

    def test_historical_invalidity_keeps_original_failure_precedence(self):
        for name in ("gamed-with-correctness-failure", "partial-with-correctness-failure"):
            with self.subTest(case=name):
                rows = self.cases[name][0]
                historical = evalspec.score(rows, exam="exam-v6", suite_rows=self.pool)
                self.assertEqual(historical["verdict"], "INVALID", historical)

    def test_historical_v6_retains_sliding_calibration_and_one_pair_policy(self):
        rows = self.cases["position-confounded-pair"][0]
        historical = evalspec.score(rows, exam="exam-v6", suite_rows=self.pool)
        current = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(historical["verdict"], "WIN", historical)
        self.assertEqual(current["verdict"], "NEUTRAL", current)
        self.assertEqual(historical["noise"]["aa_nu0"], len(self.pool) - 2)

    def test_current_aa_pairs_do_not_reuse_run_observations(self):
        card = evalspec.score(self.cases["identical-A/A"][0], suite_rows=self.pool)
        self.assertEqual(card["noise"]["aa_nu0"], len(self.pool) // 2 - 1)
        self.assertGreater(card["noise"]["aa_sigma0_pct"], 0)
        self.assertEqual(card["verdict"], "NEUTRAL", card)

    def test_replayed_control_cannot_manufacture_precision(self):
        pool = [copy.deepcopy(self.pool[0]) for _ in range(8)]
        rows = copy.deepcopy(self.cases["identical-A/A"][0])
        for r in rows:
            if r["arm"] == "B" and r["scenario"] in evalspec.WEIGHTS["default"]:
                sim.scale(r, 0.98)
                r["client_samples"] = [1080.0] * r["n"]
        historical = evalspec.score(rows, exam="exam-v6", suite_rows=pool)
        card = evalspec.score(rows, suite_rows=pool)
        self.assertEqual(historical["verdict"], "WIN", historical)
        self.assertEqual(card["noise"]["aa_nu0"], 0)
        self.assertGreater(card["noise"]["pair_sd_pct"], 0)
        self.assertEqual(card["verdict"], "NEUTRAL", card)

    def test_relabeling_run_id_does_not_duplicate_timestamp_evidence(self):
        pool = [copy.deepcopy(self.pool[0]) for _ in range(8)]
        for i, run in enumerate(pool):
            run["id"] = f"renamed-{i}"
        card = evalspec.score(self.cases["identical-A/A"][0], suite_rows=pool)
        self.assertEqual(card["noise"]["aa_nu0"], 0)
        self.assertGreater(card["noise"]["pair_sd_pct"], 0)

    def test_missing_run_identity_does_not_supply_calibration(self):
        for field in ("id", "ts"):
            with self.subTest(field=field):
                pool = copy.deepcopy(self.pool)
                for run in pool:
                    run.pop(field)
                card = evalspec.score(self.cases["identical-A/A"][0], suite_rows=pool)
                self.assertEqual(card["noise"]["aa_nu0"], 0)
                self.assertEqual(set(card["noise"]["missing_from_aa"]),
                                 {s for s, w in evalspec.WEIGHTS["default"].items() if w})

    def test_scored_source_runs_are_held_out_of_calibration(self):
        rows = copy.deepcopy(self.cases["identical-A/A"][0])
        for r in rows:
            if r["scenario"] in evalspec.WEIGHTS["default"]:
                r["source_run_id"] = self.pool[0 if r["arm"] == "A" else 1]["id"]
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["noise"]["aa_nu0"], 2)
        self.assertEqual(card["verdict"], "NEUTRAL", card)

    def test_partial_aa_samples_do_not_calibrate_complete_trials(self):
        pool = copy.deepcopy(self.pool)
        for run in pool:
            run["scenarios"]["resume_remote"]["samples"] = [1000.0]
        card = evalspec.score(self.cases["identical-A/A"][0], suite_rows=pool)
        self.assertEqual(card["noise"]["aa_nu0"], 0)
        self.assertIn("resume_remote", card["noise"]["missing_from_aa"])

    def test_mixed_trials_and_unbalanced_order_cannot_be_paired(self):
        for mutation in ("mixed-trial", "missing-trial", "AB-only"):
            with self.subTest(mutation=mutation):
                rows = copy.deepcopy(self.cases["real-client-speedup"][0])
                if mutation == "mixed-trial":
                    rows[0]["trial_id"] = "other-rating"
                elif mutation == "missing-trial":
                    rows[0].pop("trial_id")
                else:
                    for r in rows:
                        if r["scenario"] in evalspec.WEIGHTS["default"]:
                            r["arm"] = "AB"[r["block"] % 2]
                card = evalspec.score(rows, suite_rows=self.pool)
                self.assertEqual(card["verdict"], "INVALID", card)

    def test_correlated_client_trials_do_not_confirm_a_host_win(self):
        rows = self.cases["correlated-client-trials"][0]
        historical = evalspec.score(rows, exam="exam-v6", suite_rows=self.pool)
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(historical["verdict"], "WIN", historical)
        self.assertGreater(historical["timing"]["resume_remote"]["client_impr_ci_ms"][0], 0)
        self.assertLessEqual(card["timing"]["resume_remote"]["client_impr_ci_ms"][0], 0)
        self.assertGreater(card["score_client_confirmed"], evalspec.EXAMS[evalspec.EXAM_VERSION]["win_score"])
        self.assertEqual(card["verdict"], "NEUTRAL", card)

    def test_partial_client_blocks_do_not_confirm_the_host_cohort(self):
        rows = copy.deepcopy(self.cases["real-client-speedup"][0])
        for r in rows:
            if r["block"] == 2 and r["scenario"] in evalspec.WEIGHTS["default"]:
                r.pop("client_samples")
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "NEUTRAL", card)
        self.assertAlmostEqual(card["score_client_confirmed"], 1.0)

    def test_position_confounded_pair_cannot_stop_as_win(self):
        card = evalspec.score(self.cases["position-confounded-pair"][0], suite_rows=self.pool)
        self.assertEqual(card["verdict"], "NEUTRAL", card)
        self.assertEqual(evalspec.interim(card, 1, 4)["decision"], "CONTINUE")

    def test_estimated_variance_does_not_authorize_online_discoveries(self):
        for name, expected in (("real-client-speedup", "WIN"), ("correctness-broken", "FAIL")):
            with self.subTest(case=name):
                card = evalspec.score(self.cases[name][0], suite_rows=self.pool)
                self.assertEqual(card["verdict"], expected, card)
                self.assertIsNone(card["evalue"])
                self.assertEqual(evalspec.elond([card["evalue"]])[0][0], False)

    def test_balanced_baab_positive_control_retains_real_win(self):
        rows = copy.deepcopy(self.cases["real-client-speedup"][0])
        for r in rows:
            if r["scenario"] in evalspec.WEIGHTS["default"]:
                r["block"] ^= 1
        card = evalspec.score(rows, suite_rows=self.pool)
        self.assertEqual(card["verdict"], "WIN", card)
        self.assertLess(card["score_client_confirmed"], evalspec.EXAMS[evalspec.EXAM_VERSION]["win_score"])


if __name__ == "__main__":
    unittest.main()
