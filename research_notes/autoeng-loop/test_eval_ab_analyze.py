"""Offline burst-level analysis authority; no live target or independence claim."""
import copy
import unittest

import ab_analyze as analyzer


def experiment(runs_per_arm=2, tasks=32):
    runs, ledger = [], []
    for arm, origin in (("A", 1000), ("B", 100)):
        for number in range(runs_per_arm):
            index = len(runs)
            rid = f"ab-{arm}-burst-{number}"
            latency = origin + 100 * number
            records = [{"run": rid, "id": f"sbx_{arm}_{number}_{task}", "outcome": "verified",
                        "ready_ms": latency, "srv_ms": latency, "leaked": False}
                       for task in range(tasks)]
            summary = {"run": rid, "arm": arm, "ab_index": index, "host": "offline-fixture",
                       "template": "pt-base", "shape": {"cpu": 1, "ram_mb": 512, "disk_gb": 2},
                       "concurrency": tasks, "retries": 8, "n": tasks, "verified": tasks,
                       "outcomes": {"verified": tasks}, "cp_ok": True, "leaks": [],
                       "ready_p50": latency, "ready_p95": latency,
                       "srv_p50": latency, "srv_p95": latency, "wall_s": 1}
            runs.append({"run": rid, "arm": arm, "i": index, "ready_after_install": True,
                         "summary": copy.deepcopy(summary),
                         "perf": {record["id"]: {"total": latency} for record in records}})
            ledger.append({"kind": "run", "summary": summary, "records": records})
    return runs, ledger


class BurstAuthorityTests(unittest.TestCase):
    def assert_unqualified(self, result):
        for metric in result["metrics"].values():
            self.assertFalse(metric["inference_available"])
            self.assertIsNone(metric["ci95"])
            self.assertIsNone(metric["mwu_p"])
            self.assertIsNone(metric["delta_ms"])

    def test_one_burst_is_not_thirty_two_independent_trials(self):
        runs, ledger = experiment(runs_per_arm=1)
        result = analyzer.analyze(runs, ledger)
        metric = result["metrics"]["client ready"]
        self.assertEqual(result["run_counts"], {"A": 1, "B": 1})
        self.assertEqual(len(metric["samples"]["A"]), 32)
        self.assertEqual(len(metric["samples"]["B"]), 32)
        self.assert_unqualified(result)
        self.assertFalse(result["causal_performance_win"])
        self.assertFalse(result["live_calibration"])

    def test_more_tasks_in_the_same_bursts_cannot_narrow_inference(self):
        small = analyzer.analyze(*experiment(tasks=1))["metrics"]["client ready"]
        large = analyzer.analyze(*experiment(tasks=32))["metrics"]["client ready"]
        self.assertTrue(large["inference_available"])
        self.assertEqual(large["delta_ms"], -900)
        self.assertEqual(large["ci95"], small["ci95"])
        self.assertEqual(large["mwu_p"], small["mwu_p"])
        self.assertGreater(large["mwu_p"], .05)
        self.assertEqual(len(large["units"]["A"]), 2)
        self.assertEqual(len(large["units"]["B"]), 2)

    def test_foreign_host_rows_cannot_reverse_the_owned_run_effect(self):
        runs, ledger = experiment()
        for run in runs:
            if run["arm"] == "B":
                run["perf"].update({f"sbx_foreign_{n}": {"total": 9000} for n in range(40)})
        result = analyzer.analyze(runs, ledger)
        metric = result["metrics"]["host total"]
        self.assertEqual(result["excluded_foreign_perf_rows"], 80)
        self.assertTrue(metric["inference_available"])
        self.assertEqual(metric["delta_ms"], -900)
        self.assertEqual(metric["units"]["B"], [100, 200])

    def test_replayed_sources_or_sandbox_observations_cannot_add_trials(self):
        for replay in ("result", "ledger", "sandbox"):
            runs, ledger = experiment()
            if replay == "result":
                runs.append(copy.deepcopy(runs[0]))
            elif replay == "ledger":
                ledger.append(copy.deepcopy(ledger[0]))
            else:
                ledger[-1]["records"][0]["id"] = ledger[0]["records"][0]["id"]
            with self.subTest(replay=replay):
                self.assert_unqualified(analyzer.analyze(runs, ledger))

    def test_missing_or_contradictory_run_authority_cannot_earn_confidence(self):
        for defect in ("legacy_identity", "install", "verified_count", "outcome", "record_run", "leak", "health", "arm", "conditions"):
            runs, ledger = experiment()
            if defect == "legacy_identity":
                runs[0].pop("run")
            elif defect == "install":
                runs[0]["ready_after_install"] = False
            elif defect == "verified_count":
                runs[0]["summary"]["verified"] = 31
            elif defect == "outcome":
                ledger[0]["records"][0]["outcome"] = "rejected"
            elif defect == "record_run":
                ledger[0]["records"][0]["run"] = "another-run"
            elif defect == "leak":
                ledger[0]["summary"]["leaks"] = ["sbx_leaked"]
            elif defect == "health":
                runs[0]["summary"]["cp_ok"] = False
            elif defect == "arm":
                ledger[0]["summary"]["arm"] = "B"
            else:
                ledger[-1]["summary"]["host"] = "different-machine"
            with self.subTest(defect=defect):
                self.assert_unqualified(analyzer.analyze(runs, ledger))

    def test_missing_phase_and_invalid_timing_are_unknown_not_zero(self):
        runs, ledger = experiment()
        runs[0]["perf"].pop(ledger[0]["records"][0]["id"])
        result = analyzer.analyze(runs, ledger)
        self.assertTrue(result["metrics"]["client ready"]["inference_available"])
        self.assertFalse(result["metrics"]["host total"]["inference_available"])
        self.assertIsNone(result["metrics"]["host total"]["ci95"])
        for value in (float("nan"), float("inf"), True, -1):
            runs, ledger = experiment()
            ledger[0]["records"][0]["ready_ms"] = value
            with self.subTest(value=value):
                metric = analyzer.analyze(runs, ledger)["metrics"]["client ready"]
                self.assertFalse(metric["inference_available"])
                self.assertIsNone(metric["ci95"])
        runs, ledger = experiment()
        for run in runs:
            for phases in run["perf"].values():
                phases["total"] = 0
        zero = analyzer.analyze(runs, ledger)["metrics"]["host total"]
        self.assertTrue(zero["inference_available"])
        self.assertEqual(zero["ci95"], (0, 0))
        self.assertEqual(zero["mwu_p"], 1)


if __name__ == "__main__":
    unittest.main()
