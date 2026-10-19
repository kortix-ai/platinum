"""Offline semantic evaluator regressions: no target, credentials or state writes.

python3 -m unittest discover -s research_notes/autoeng-loop -p 'test_eval*.py'
"""
import copy
import importlib.util
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("eval_redteam_sim", HERE / "redteam-sim" / "sim.py")
sim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sim)
sim.configure(str(HERE))
import evalspec
import rate


class EvaluationHonesty(unittest.TestCase):
    def setUp(self):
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


if __name__ == "__main__":
    unittest.main()
