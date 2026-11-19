"""Offline rater authority regressions; every result/state file is temporary."""
import copy
from contextlib import ExitStack, redirect_stdout
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
import urllib.request
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
with tempfile.TemporaryDirectory(prefix="rate-import-") as directory:
    with patch.dict(os.environ, {"RATE_STATE": directory, "SUITE_LEDGER": directory + "/suite.jsonl"}):
        import rate
        import evalspec


class RatingAuthority(unittest.TestCase):
    def setUp(self):
        self.infrastructure_calls = 0
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.state = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix="rate-authority-")))
        for key, value in {
            "STATE": str(self.state), "LB_JSONL": str(self.state / "leaderboard.jsonl"),
            "LB_JSON": str(self.state / "leaderboard.json"), "QUEUE": str(self.state / "queue"),
            "STATUS": str(self.state / "status.json"), "SUITE_LEDGER": str(self.state / "suite.jsonl"),
            "GIGA": str(self.state / "offline-runner.py"), "GIGA_FLAKY": str(self.state / "flaky.json"),
            "GIGA_CONT": False,
        }.items():
            self.stack.enter_context(patch.object(rate, key, value))
        Path(rate.GIGA).write_text("# never executed\n")
        self.stack.enter_context(redirect_stdout(io.StringIO()))
        for obj, name in ((rate, "sh"), (rate.twin, "ssh"), (rate, "BenchTarget"),
                          (subprocess, "run"), (socket, "create_connection"),
                          (urllib.request, "urlopen")):
            self.stack.enter_context(patch.object(obj, name, self.forbidden))

    def tearDown(self):
        self.assertEqual(self.infrastructure_calls, 0, "a guarded infrastructure callback was attempted")

    def forbidden(self, *args, **kwargs):
        self.infrastructure_calls += 1
        raise AssertionError("offline regression attempted infrastructure access")

    def rows(self, failure=False, trial_id="offline-trial"):
        rows = []
        for block, arm in enumerate("ABBAABBA"):
            host, client = (1000.0, 1100.0) if arm == "A" else (400.0, 500.0)
            for scenario in evalspec.PROFILES["default"]:
                rows.append({"block": block, "arm": arm, "scenario": scenario,
                             "trial_id": trial_id, "md5": "offline-" + arm, "kernel": "offline-kernel",
                             "n": 4, "verified": 4, "units": [host] * 4,
                             "samples": [host] * 4, "client_samples": [client] * 4, "stat": host})
        passed = {"files.binary": {"status": "pass", "detail": "bytes match"}}
        candidate = {"files.binary": {"status": "fail", "detail": "wrong bytes"}} if failure else passed
        gate = rate.giga_row(1, passed, candidate, flaky=set())
        gate["trial_id"] = trial_id
        rows.append(gate)
        return rows

    def card(self, rows=None, exam=None):
        return evalspec.score(rows if rows is not None else self.rows(), exam=exam or evalspec.EXAM_VERSION,
                              suite_rows=[])

    def write_jsonl(self, path, rows):
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))

    def records(self, result, checks=None):
        return [{"header": True, "run": "offline-run", "target": "bench",
                 "checks": checks or ["files.binary"]},
                {"run": "offline-run", "check": "files.binary", "status": result, "detail": "wrong bytes"}]

    def runner(self, records, returncode=0, timeout=False):
        def run(argv, **kwargs):
            self.assertEqual(argv[:2], ["python3", rate.GIGA])
            output = Path(argv[argv.index("--out") + 1])
            self.assertEqual(output.parent, self.state)
            with output.open("a") as destination:
                for record in records:
                    destination.write(json.dumps(record) + "\n")
            if timeout:
                raise subprocess.TimeoutExpired(argv, 1)
            return subprocess.CompletedProcess(argv, returncode, "", "")
        return patch.object(subprocess, "run", run)

    def stored_card(self, rows=None, verdict=None):
        rows = rows if rows is not None else self.rows()
        card = self.card(rows)
        ledger = self.state / (rows[0]["trial_id"] + ".jsonl")
        self.write_jsonl(ledger, rows)
        calibration = self.state / (rows[0]["trial_id"] + ".calibration.json")
        calibration_sha256 = rate._store_calibration(str(calibration), [])
        card["authority"] = {"trial_id": rows[0]["trial_id"], "id": "offline-candidate",
                             "exam": card["exam"], "profile": "default",
                             "verdict": verdict or card["verdict"], "ledger": str(ledger),
                             "ledger_sha256": rate._digest(ledger), "calibration": str(calibration),
                             "calibration_sha256": calibration_sha256, "planned_blocks": 8,
                             "continuity_required": False,
                             "md5": {row["arm"]: row["md5"] for row in rows if row.get("md5")}}
        return card

    def publish(self, card, md5s=None, spec=None):
        return rate.publish(spec or {"id": "offline-candidate", "binary": rate.GIGA}, card,
                            md5s or {"A": "offline-A", "B": "offline-B"}, 8, 0)

    def rescore(self, candidate="offline-candidate"):
        with patch.object(sys, "argv", ["rate.py", "rescore", "--id", candidate, "--why", "offline replay"]):
            return rate.main()

    def test_existing_arm_evidence_is_not_reused_or_overwritten(self):
        path = self.state / "giga-retry-B.jsonl"
        self.write_jsonl(path, self.records("pass"))
        before = path.read_bytes()
        result = rate.giga_correctness("retry-B")
        self.assertIn("already exists", result["_error"])
        self.assertEqual(path.read_bytes(), before)
        rows = self.rows()
        rows[-1] = {**rate.giga_row(1, {"files.binary": {"status": "pass", "detail": "ok"}}, result, flaky=set()),
                    "trial_id": "offline-trial"}
        self.assertEqual(self.card(rows)["verdict"], "INVALID")

    def test_partial_declared_check_set_cannot_clear_correctness(self):
        with self.runner(self.records("pass", ["files.binary", "files.metadata"])):
            result = rate.giga_correctness("partial-B")
        self.assertIn("missing declared checks: files.metadata", result["_error"])
        rows = self.rows()
        passed = {"files.binary": {"status": "pass", "detail": "ok"}}
        rows[-1] = {**rate.giga_row(1, passed, result, flaky=set()), "trial_id": "offline-trial"}
        self.assertEqual(self.card(rows)["verdict"], "INVALID")

    def test_duplicate_or_timed_out_output_keeps_observed_failure(self):
        for timed_out in (False, True):
            with self.subTest(timed_out=timed_out):
                records = self.records("fail")
                if not timed_out:
                    records.append({**records[-1], "status": "pass", "detail": "later success"})
                with self.runner(records, timeout=timed_out):
                    result = rate.giga_correctness("observed-" + str(timed_out))
                self.assertEqual(result["files.binary"]["status"], "fail")
                rows = self.rows()
                rows[-1] = {**rate.giga_row(1, {"files.binary": {"status": "pass", "detail": "ok"}},
                                             result, flaky=set()), "trial_id": "offline-trial"}
                card = self.card(rows)
                self.assertEqual(card["verdict"], "FAIL", card)
                self.assertTrue(any("files.binary" in gate for gate in card["gates"]))

    def test_nonzero_runner_exit_without_failures_is_unqualified(self):
        with self.runner(self.records("pass"), returncode=2):
            result = rate.giga_correctness("refused-B")
        self.assertIn("exited 2", result["_error"])
        rows = self.rows()
        rows[-1] = {**rate.giga_row(1, result, result, flaky=set()), "trial_id": "offline-trial"}
        self.assertEqual(self.card(rows)["verdict"], "INVALID")

    def test_continuity_duplicate_success_cannot_erase_state_loss(self):
        cells = {cell: {"grade": "✓"} for cell in rate._continuity_cells()}
        lost = {"run": "offline-run", "check": "continuity.matrix", "status": "fail",
                "metrics": {"continuity": {"cells": cells, "severity1": ["durable file lost"]}}}
        later = copy.deepcopy(lost)
        later["status"] = "pass"
        later["metrics"]["continuity"]["severity1"] = []
        records = [{"header": True, "run": "offline-run", "target": "bench", "checks": ["continuity.matrix"]},
                   lost, later]
        with self.runner(records):
            result = rate.giga_continuity("continuity-B")
        self.assertEqual(result["_severity1"], ["durable file lost"])
        rows = self.rows()
        baseline = {cell: "✓" for cell in cells}
        rows.append({**rate.continuity_row(1, baseline, result), "trial_id": "offline-trial"})
        self.assertEqual(self.card(rows)["verdict"], "FAIL")

    def test_historical_rescore_retains_every_failure_and_ignores_later_arm_files(self):
        rows = self.rows(failure=True)
        rows.append({**self.rows()[-1], "block": 3})
        old = self.card(rows, exam="exam-v6")
        self.assertEqual(old["verdict"], "FAIL")
        entry = {"id": "offline-candidate", "blocks": 8, "md5": {"A": "offline-A", "B": "offline-B"}, **old}
        self.write_jsonl(Path(rate.LB_JSONL), [entry])
        ledger = self.state / "rate-offline-candidate.jsonl"
        self.write_jsonl(ledger, rows)
        for arm in "AB":
            self.write_jsonl(self.state / f"giga-offline-candidate-{arm}.jsonl", self.records("pass"))
        before = ledger.read_bytes()
        published_prefix = Path(rate.LB_JSONL).read_bytes()
        with patch.object(rate, "GIGA_QUARANTINE", {"files.binary": "later quarantine"}):
            result = self.rescore()
        self.assertEqual(result["verdict"], "FAIL", result)
        self.assertEqual(result["exam"], "exam-v6")
        self.assertTrue(any("files.binary" in gate for gate in result["gates"]))
        self.assertEqual(ledger.read_bytes(), before)
        self.assertTrue(Path(rate.LB_JSONL).read_bytes().startswith(published_prefix))

    def test_publication_requires_pinned_evidence_and_matching_fingerprints(self):
        for mutation in ("missing", "digest", "fingerprint"):
            with self.subTest(mutation=mutation):
                card = self.stored_card(rows=self.rows(trial_id="publication-" + mutation))
                self.assertEqual(card["verdict"], "WIN", card)
                if mutation == "missing":
                    card.pop("authority")
                elif mutation == "digest":
                    Path(card["authority"]["ledger"]).write_text("[]\n")
                result = self.publish(card, md5s={"A": "wrong", "B": "offline-B"} if mutation == "fingerprint" else None)
                self.assertEqual(result["verdict"], "INVALID", result)
        self.assertFalse(Path(rate.QUEUE).exists(), "unqualified cards queued a confirmation")

    def test_nonwinning_stopping_or_stored_verdict_cannot_publish_win(self):
        card = self.stored_card(verdict="NEUTRAL")
        self.assertEqual(card["verdict"], "WIN", card)
        self.assertEqual(self.publish(card)["verdict"], "NEUTRAL")
        card["authority"] = {**card["authority"], "verdict": "WIN"}
        card["sequential"] = {"stopped": "STOP_FUTILE", "looks": [{"decision": "STOP_FUTILE", "verdict": "NEUTRAL"}]}
        self.assertEqual(self.publish(card)["verdict"], "INVALID")
        self.assertFalse(Path(rate.QUEUE).exists())

    def test_frozen_rescore_cannot_borrow_current_controls_or_latest_arm_files(self):
        card = self.stored_card(rows=self.rows(failure=True))
        entry = self.publish(card, spec={"id": "offline-candidate"})
        before = Path(card["authority"]["ledger"]).read_bytes()
        for arm in "AB":
            self.write_jsonl(self.state / f"giga-offline-candidate-{arm}.jsonl", self.records("pass"))
        with patch.object(rate, "suite_rows", lambda: [{"invalid": ["unrelated current control"]}]):
            rescored = self.rescore()
        self.assertEqual(rescored["verdict"], "FAIL", rescored)
        self.assertEqual(rescored["gates"], entry["gates"])
        self.assertEqual(rescored["authority"], entry["authority"])
        self.assertEqual(Path(card["authority"]["ledger"]).read_bytes(), before)

    def offline_rate(self, candidate_failure=False, fast=True, blocks=4, ledger=None, early=False):
        current = {"arm": None}
        def arm_on(target, arm, spec, config):
            current["arm"] = arm
            return "offline-" + arm
        def scenario(target, name):
            host = 400.0 if fast and current["arm"] == "B" else 1000.0
            return {"n": 4, "verified": 4, "units": [host] * 4, "samples": [host] * 4,
                    "client_samples": [host + 100] * 4, "phases": {"total": {"p50": host}}}
        def run(argv, **kwargs):
            self.assertEqual(argv[:2], ["python3", rate.GIGA])
            path = Path(argv[argv.index("--out") + 1])
            self.assertEqual(path.parent, self.state)
            result = "fail" if candidate_failure and current["arm"] == "B" else "pass"
            with path.open("a") as output:
                for record in self.records(result):
                    output.write(json.dumps(record) + "\n")
            return subprocess.CompletedProcess(argv, int(result == "fail"), "", "")
        def cleanup(command, timeout=180):
            self.assertEqual(command, f"sudo -n rm -f {rate.CAND_BIN} {rate.BASE_BIN}")
            return ""
        with patch.object(rate, "arm_on", arm_on), patch.object(rate, "fresh_template", lambda *args: ["verified"]), \
             patch.object(rate.suite, "preflight", lambda target: {"invalid": [], "probe": {"kernel": "offline-kernel"}}), \
             patch.object(rate, "run_scenario", scenario), patch.object(subprocess, "run", run), \
             patch.object(rate, "sh", cleanup), patch.object(rate, "status", lambda **kwargs: None):
            return rate.rate(object(), {"id": "offline-candidate", "no_early_stop": not early}, blocks=blocks, ledger=ledger)

    def test_complete_runner_records_fresh_trial_and_failure_authority(self):
        failed = self.offline_rate(candidate_failure=True)
        self.assertEqual(failed["verdict"], "FAIL", failed)
        initial = Path(failed["authority"]["ledger"]).read_bytes()
        successful = self.offline_rate()
        self.assertEqual(successful["verdict"], "FAIL", successful)
        self.assertEqual(successful["authority"]["verdict"], "WIN")
        self.assertEqual(successful["correctness_authority"]["trial_id"], failed["authority"]["trial_id"])
        self.assertNotEqual(failed["authority"]["trial_id"], successful["authority"]["trial_id"])
        self.assertEqual(Path(failed["authority"]["ledger"]).read_bytes(), initial)
        rows, calibration = rate._stored_evidence(failed["authority"])
        self.assertEqual(calibration, [])
        self.assertEqual(self.card(rows)["verdict"], "FAIL")
        gate = next(row for row in rows if row["scenario"] == "giga")
        self.assertEqual(gate["controls"]["A"]["files.binary"]["status"], "pass")
        self.assertEqual(gate["controls"]["B"]["files.binary"]["status"], "fail")

    def test_complete_clean_trial_can_publish_qualified_win(self):
        successful = self.offline_rate()
        self.assertEqual(successful["verdict"], "WIN", successful)
        rows, calibration = rate._stored_evidence(successful["authority"])
        self.assertEqual(evalspec.score(rows, suite_rows=calibration)["verdict"], "WIN")

    def test_renaming_or_repointing_same_candidate_cannot_clear_failure(self):
        failed = self.publish(self.stored_card(rows=self.rows(failure=True, trial_id="first")))
        later = self.stored_card(rows=self.rows(trial_id="renamed"))
        later["authority"]["id"] = "different-display-id"
        result = self.publish(later, spec={"id": "different-display-id", "binary": "/different/mutable/path",
                                         "sha": "different-proposer-label", "ref": "other-ref"})
        self.assertEqual(result["verdict"], "FAIL", result)
        self.assertEqual(result["correctness_authority"]["trial_id"], failed["authority"]["trial_id"])
        self.assertFalse(Path(rate.QUEUE).exists())

    def test_captured_code_or_config_change_can_progress(self):
        self.publish(self.stored_card(rows=self.rows(failure=True, trial_id="broken")))
        fixed = self.rows(trial_id="changed-code")
        for row in fixed:
            if row.get("arm") == "B" and row.get("md5"):
                row["md5"] = "offline-fixed"
        code = self.publish(self.stored_card(rows=fixed), md5s={"A": "offline-A", "B": "offline-fixed"})
        self.assertEqual(code["verdict"], "WIN", code)
        changed_config = self.publish(self.stored_card(rows=self.rows(trial_id="changed-config")),
                                      spec={"id": "offline-candidate", "env": {"PT_FIX": "1"}})
        self.assertEqual(changed_config["verdict"], "WIN", changed_config)

    def test_overlay_content_not_mutable_source_path_distinguishes_candidates(self):
        source = self.state / "overlay-source"
        source.write_bytes(b"broken guest executable")
        original_spec = {"id": "offline-candidate", "template_overlay": {"/sbin/pt-init": str(source)}}
        original = self.stored_card(rows=self.rows(failure=True, trial_id="broken-overlay"))
        original["authority"]["candidate_config"] = rate._candidate_config(original_spec)
        failure = self.publish(original, spec=original_spec)
        moved = self.state / "different-path"
        moved.write_bytes(source.read_bytes())
        moved_spec = {"id": "offline-candidate", "template_overlay": {"/sbin/pt-init": str(moved)}}
        same = self.stored_card(rows=self.rows(trial_id="same-overlay-new-path"))
        same["authority"]["candidate_config"] = rate._candidate_config(moved_spec)
        self.assertEqual(self.publish(same, spec=moved_spec)["verdict"], "FAIL")
        source.write_bytes(b"fixed guest executable")
        fixed = self.stored_card(rows=self.rows(trial_id="fixed-overlay"))
        fixed["authority"]["candidate_config"] = rate._candidate_config(original_spec)
        result = self.publish(fixed, spec=original_spec)
        self.assertEqual(result["verdict"], "WIN", result)
        self.assertNotEqual(result["candidate_fingerprint"]["template_overlay_sha256"],
                            failure["candidate_fingerprint"]["template_overlay_sha256"])

    def test_performance_only_failure_does_not_stick_to_candidate(self):
        slow = self.rows(trial_id="slow")
        for row in slow:
            if row.get("arm") == "B" and row.get("md5"):
                row.update(units=[2000.0] * 4, samples=[2000.0] * 4, client_samples=[2100.0] * 4, stat=2000.0)
        failed = self.publish(self.stored_card(rows=slow))
        self.assertEqual(failed["verdict"], "FAIL", failed)
        self.assertFalse(rate._correctness_gates(failed))
        recovered = self.publish(self.stored_card(rows=self.rows(trial_id="performance-recovery")))
        self.assertEqual(recovered["verdict"], "WIN", recovered)

    def test_unavailable_candidate_identity_cannot_prove_distinct_code(self):
        unknown = self.stored_card(rows=self.rows(failure=True, trial_id="unknown-code"))
        unknown["authority"]["md5"].pop("B")
        self.publish(unknown, md5s={"A": "offline-A"})
        later = self.publish(self.stored_card(rows=self.rows(trial_id="claimed-new-code")))
        self.assertEqual(later["verdict"], "FAIL", later)
        self.assertNotIn("agent_md5", later["correctness_authority"]["fingerprint"])

    def test_rebuild_cannot_hide_prior_failure_behind_saved_later_win(self):
        failed = self.publish(self.stored_card(rows=self.rows(failure=True, trial_id="observed")))
        later = self.stored_card(rows=self.rows(trial_id="historically-published-win"))
        raw = {"id": "offline-candidate", "md5": {"A": "offline-A", "B": "offline-B"},
               "env": {}, "app_config": {}, **later}
        with open(rate.LB_JSONL, "a") as destination:
            destination.write(json.dumps(raw) + "\n")
        before = Path(rate.LB_JSONL).read_bytes()
        rate.rebuild()
        board = json.loads(Path(rate.LB_JSON).read_text())
        shown = next(row for row in board["entries"] if row["id"] == "offline-candidate")
        self.assertEqual(shown["verdict"], "FAIL", shown)
        self.assertEqual(shown["correctness_authority"]["trial_id"], failed["authority"]["trial_id"])
        self.assertEqual(Path(rate.LB_JSONL).read_bytes(), before)

    def test_futility_stop_publishes_exact_nonwinning_intermediate(self):
        entry = self.offline_rate(fast=False, blocks=8, early=True)
        self.assertEqual(entry["verdict"], "NEUTRAL", entry)
        self.assertEqual(entry["blocks"], 2)
        self.assertEqual(entry["sequential"]["stopped"], "STOP_FUTILE")
        self.assertEqual(entry["sequential"]["looks"][-1]["verdict"], "NEUTRAL")
        self.assertEqual(entry["authority"]["verdict"], "NEUTRAL")

    def test_existing_requested_ledger_is_refused_before_any_runner_callback(self):
        ledger = self.state / "already-observed.jsonl"
        ledger.write_text("observed failure\n")
        with self.assertRaises(FileExistsError):
            rate.rate(object(), {"id": "offline-candidate"}, ledger=str(ledger))
        self.assertEqual(ledger.read_text(), "observed failure\n")


if __name__ == "__main__":
    unittest.main()
