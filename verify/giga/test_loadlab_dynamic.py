"""Loopback native-bank admission regressions, not live load certification."""
import tempfile
import threading
import time
import unittest
from collections import deque
from pathlib import Path
from unittest.mock import patch

import dynamic_cases as dynamic
import loadlab_engine as eng
import loadlab_metrics as metrics
import test_dynamic_cases as support


class MutationBudgetPlatform(support.LocalPlatform):
    """Apply one rolling write budget to the real loopback HTTP consumers."""

    def __init__(self):
        self.mutation_lock = threading.Lock()
        self.mutation_window = deque()
        self.mutation_requests = 0
        self.refusals = 0
        super().__init__()

    def dispatch(self, method, url, data):
        if method in ("POST", "PUT", "PATCH", "DELETE"):
            with self.mutation_lock:
                now = time.monotonic()
                while self.mutation_window and self.mutation_window[0] <= now - 1:
                    self.mutation_window.popleft()
                self.mutation_requests += 1
                if len(self.mutation_window) >= 10:
                    self.refusals += 1
                    return 429, {"code": "rate_limited"}, {}
                self.mutation_window.append(now)
        return super().dispatch(method, url, data)


class DynamicBankAdmissionTests(unittest.TestCase):
    case = support.DynamicCasesTests.case

    def setUp(self):
        with patch.object(support, "LocalPlatform", MutationBudgetPlatform):
            support.DynamicCasesTests.setUp(self)

    def test_concurrent_families_complete_under_one_server_write_budget_and_keep_foreign_state(self):
        ids = [self.case(family)["case_id"] for family in ("ranges", "mutations", "metadata", "execution")]
        ids.append(self.case("snapshots", journey="stop_start")["case_id"])
        protected = self.platform.new_box(name="independent-consumer")
        self.ctx.sandboxes.append(protected)
        sentinel = Path(self.platform.disks[protected], "sentinel")
        sentinel.write_bytes(b"unrelated caller state")
        original = dynamic.OwnedFixture

        def local_fixture(*args, **kwargs):
            fixture = original(*args, **kwargs)
            fixture.root = self.platform.root
            return fixture

        with tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root), \
                patch.object(dynamic, "OwnedFixture", side_effect=local_fixture):
            request = {"target": "lane", "duration_s": 60, "warmup_s": 0, "reps": 3,
                       "load": [], "workflows": [], "checks": [], "case_sandbox_budget": 5,
                       "dynamic_cases": {"selection": "explicit", "case_ids": ids,
                           "case_set_id": dynamic.CASE_SET_ID, "case_set_sha256": dynamic.bank_sha256(),
                           "family_concurrency": 5, "per_case_s": 30, "cleanup_s": 5, "request_timeout_s": 2}}
            run = eng.Run(request, "dynamic-shared-mutation-domain")
            run.t_run0 = time.time()
            run.run_clock0 = time.perf_counter()
            try:
                run._dynamic_loop(self.ctx, run.t_run0 + 60)
                raw = run.dynamic_cases
                rows = raw["results"]
                evidence = metrics.dynamic_case_evidence(request, raw, run.t_run0, time.time())
                self.assertFalse(run.worker_errors)
                self.assertEqual({row["case_id"] for row in rows}, set(ids))
                self.assertTrue(all(row["status"] == "pass" and row["oracle_verified"] for row in rows), rows)
                self.assertGreater(self.platform.mutation_requests, 10, "exercise more than one server write window")
                self.assertEqual(self.platform.refusals, 0, "family-local admission still overloads the shared consumer")
                self.assertTrue(any(row["metrics"].get("mutation_admission_wait_ms", 0) > 0 for row in rows))
                self.assertEqual(raw["coverage"]["creates_reserved"], 5)
                self.assertEqual(raw["coverage"]["completed"], len(ids))
                self.assertEqual(evidence["passed"], len(ids))
                self.assertTrue(evidence["cleanup_verified"])
                self.assertEqual(raw["cleanup"]["status"], "pass")
                self.assertEqual((raw["cleanup"]["remaining_sandboxes"], raw["cleanup"]["remaining_snapshots"]), (0, 0))
                self.assertFalse(raw["cleanup"]["pending_operations"])
                self.assertEqual(self.ctx.t.run_created, 0)
                self.assertEqual(self.ctx.sandboxes, [protected])
                self.assertEqual(set(self.platform.disks), {protected})
                self.assertNotIn(protected, self.platform.deleted)
                self.assertEqual(sentinel.read_bytes(), b"unrelated caller state")
            finally:
                run.rd.close()


if __name__ == "__main__":
    unittest.main()
