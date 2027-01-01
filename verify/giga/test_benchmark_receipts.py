"""Filesystem admission boundaries; these fixtures assert no native test passes."""
import concurrent.futures
import copy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import benchmark_plan
import benchmark_receipts as receipts
import dynamic_cases
import loadlab_decision as decision
import loadlab_variations as variations
from test_loadlab_decision import experiment, set_tail


class ImmutableCandidateAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.archive = 'sha256:' + hashlib.sha256(b'explicit offline admission fixture').hexdigest()
        self.environment = patch.dict(os.environ, {'GIGA_SOURCE_SHA256': self.archive})
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.payloads = benchmark_plan.fixed_load_payloads()
        self.runtime = 'sha256:' + hashlib.sha256(b'offline runtime fixture, not native evidence').hexdigest()
        manifest = {'feature_ids': [], 'arms': {'candidate': {'product_identity': self.runtime}},
                    'source': {'source_sha256': self.archive, 'instrument_sha256': benchmark_plan.instrument_sha256()},
                    'loads': [{'load_id': lid, 'payload_sha256': variations.payload_sha256(spec)} for lid, spec in self.payloads.items()]}
        digest = decision.content_sha256(manifest)
        self.pin_id = digest.removeprefix('sha256:')
        self.pin = {'pin_id': self.pin_id, 'manifest_sha256': digest, 'manifest': manifest,
                    'reference_run_ids': [], 'reference': {}}
        self.spec = copy.deepcopy(next(iter(self.payloads.values())))
        self.spec.update(benchmark_pin_id=self.pin_id, expected_runtime_identity=self.runtime)

    def persist_pin(self):
        receipts._store(self.root, 'pins', self.pin_id, self.pin)

    def test_absent_commitment_cannot_claim_a_candidate_slot(self):
        with self.assertRaises(ValueError):
            receipts.claim_submission(self.root, self.spec, 'll-uncommitted')
        self.assertFalse((self.root / 'benchmarks' / 'submissions').exists())

    def test_concurrent_attempts_cannot_replace_the_first_committed_candidate(self):
        self.persist_pin()
        def attempt(run_id):
            try:
                receipts.claim_submission(self.root, self.spec, run_id)
                return run_id
            except FileExistsError:
                return None
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(attempt, ['ll-first-contender', 'll-second-contender']))
        accepted = [value for value in results if value is not None]
        self.assertEqual(len(accepted), 1)
        stored = receipts.submissions(self.root, self.pin)[self.spec['scenario_id']]
        self.assertEqual(stored['run_id'], accepted[0])
        with self.assertRaises(FileExistsError):
            receipts.claim_submission(self.root, self.spec, 'll-later-green-retry')
        self.assertEqual(receipts.submissions(self.root, self.pin)[self.spec['scenario_id']], stored)

    def test_changed_runtime_payload_or_source_cannot_reserve_a_load(self):
        self.persist_pin()
        for boundary in ('runtime', 'payload', 'source', 'features'):
            with self.subTest(boundary=boundary):
                spec = copy.deepcopy(self.spec)
                if boundary == 'runtime':
                    spec['expected_runtime_identity'] = 'sha256:' + '0' * 64
                elif boundary == 'payload':
                    spec['duration_s'] -= 1
                elif boundary == 'features':
                    spec['benchmark_profile']['feature_ids'] = ['files']
                environment = {'GIGA_SOURCE_SHA256': 'sha256:' + '0' * 64} if boundary == 'source' else {}
                with patch.dict(os.environ, environment), self.assertRaises(ValueError):
                    receipts.claim_submission(self.root, spec, 'll-invalid-context')
                self.assertFalse((self.root / 'benchmarks' / 'submissions').exists())

    def test_invalid_candidate_attempt_is_persisted_instead_of_leaving_old_green(self):
        self.persist_pin()
        first = receipts.decide(self.root, self.pin_id, self.pin['manifest_sha256'], ['ll-duplicate'] * 8)
        self.assertEqual(first['result']['status'], 'INVALID')
        self.assertIsNone(first['result']['metric'])
        self.assertEqual(receipts.latest_decision(self.root)['id'], first['id'])
        second = receipts.decide(self.root, self.pin_id, 'sha256:' + '0' * 64, [])
        self.assertNotEqual(first['id'], second['id'])
        self.assertEqual(receipts.latest_decision(self.root)['id'], second['id'])
        self.assertFalse(second['result']['eligible'])
        self.assertEqual(len(list((self.root / 'benchmarks' / 'decisions').iterdir())), 2)

    def test_missing_auxiliary_metadata_cannot_erase_observed_failure(self):
        run_ids = ['ll-missing-' + str(i) for i in range(8)]
        folder = self.root / run_ids[0]
        folder.mkdir()
        (folder / 'dynamic-cases.json').write_text('{"results":[{"status":"fail","case_id":"observed-owned-failure"}]}')
        receipt, context = receipts.export_runs(self.root, run_ids, 'candidate')
        self.assertEqual(receipt['status'], 'fail')
        self.assertEqual(context['native_verdict'], 'FAIL')
        verdict = decision.evaluate(None, {}, receipt, manifest_sha256=None)
        self.assertEqual(verdict['status'], 'FAIL')
        self.assertIsNone(verdict['metric'])

    def test_missing_summary_cannot_erase_measured_final_native_residue(self):
        self.persist_pin()
        for resource in ("remaining_sandboxes", "remaining_snapshots"):
            with self.subTest(resource=resource):
                run_ids = ['ll-' + resource + '-' + str(i) for i in range(8)]
                folder = self.root / run_ids[0]
                folder.mkdir()
                (folder / 'spec.json').write_text(json.dumps(self.spec))
                (folder / 'status.json').write_text(json.dumps({"state": "failed", "created": 1}))
                # The family aggregator persists the bank before the run summary.
                # Failed final deletion converts passing cases to error, not fail.
                case = copy.deepcopy(dynamic_cases.catalog()[0])
                case.update(status="error", oracle_outcome="pass", executed=True, oracle_verified=False,
                            failure_category="cleanup")
                cleanup = {"status": "error", "failure_categories": ["family_cleanup_unproven"],
                           "remaining_sandboxes": 0, "remaining_snapshots": 0,
                           "pending_operations": [], "quarantined": False}
                cleanup[resource] = 1
                bank = {"case_set_id": self.spec["dynamic_cases"]["case_set_id"],
                        "case_set_sha256": self.spec["dynamic_cases"]["case_set_sha256"],
                        "results": [case], "cleanup": cleanup}
                (folder / 'dynamic-cases.json').write_text(json.dumps(bank))
                receipt, context = receipts.export_runs(self.root, run_ids, 'candidate')
                self.assertEqual(receipt['status'], 'fail')
                self.assertEqual(context['native_verdict'], 'FAIL')
                result = decision.evaluate(None, {}, receipt, manifest_sha256=None)
                self.assertEqual(result['status'], 'FAIL')
                self.assertFalse(result['eligible'])
                self.assertIsNone(result['metric'])
                # Invalid commitment acquisition must preserve the same saved failure.
                record = receipts.decide(self.root, self.pin_id, 'sha256:' + '0' * 64, run_ids)
                self.assertEqual(record['result']['status'], 'FAIL')
                self.assertFalse(record['result']['eligible'])
                self.assertIsNone(record['result']['metric'])

    def test_reusable_family_guests_are_not_final_native_residue(self):
        case = {"status": "pass", "cleanup": {"status": "pass", "remaining_sandboxes": 1,
                                             "remaining_snapshots": 0}}
        bank = {"case_set_id": dynamic_cases.CASE_SET_ID, "results": [case],
                "cleanup": {"status": "pass", "remaining_sandboxes": 0, "remaining_snapshots": 0}}
        self.assertFalse(receipts.demonstrated_failure(bank))
        # An unfinished final sweep alone is uncertainty, not a measured failure.
        bank["cleanup"] = {"status": "error", "failure_categories": ["unfinished_worker"]}
        self.assertFalse(receipts.demonstrated_failure(bank))

    def test_unfinished_new_attempt_blocks_older_eligible_record(self):
        old_id = 'bd-00000000000000000001-aaaaaaaa'
        pending_id = 'bd-00000000000000000002-bbbbbbbb'
        receipts._store(self.root, 'decisions', old_id, {'id': old_id, 'result': {'status': 'PASS', 'eligible': True, 'metric': .9}})
        receipts._store(self.root, 'decision-attempts', pending_id, {'id': pending_id, 'result': {'status': 'INVALID', 'eligible': False, 'metric': None}})
        latest = receipts.latest_decision(self.root)
        self.assertEqual(latest['id'], pending_id)
        self.assertFalse(latest['result']['eligible'])
        self.assertIsNone(latest['result']['metric'])


class CleanupAuthorityTests(unittest.TestCase):
    """Offline projection-to-decision checks; no fixture is a native platform pass."""

    def artifacts(self):
        return ({"cleanup": {"leaked": 0, "left": [], "unverified": []}},
                {"cleanup": {"status": "pass", "remaining_sandboxes": 0, "remaining_snapshots": 0,
                             "failure_categories": [], "pending_operations": [], "quarantined": False}})

    def score_cleanup(self, summary, bank, arm="candidate"):
        manifest, reference, candidate = experiment()
        for index in range(len(candidate["loads"])):
            set_tail(candidate, index, 1)
        projected = receipts._cleanup(summary, bank)
        receipt = reference if arm == "reference" else candidate
        # The final load must not disappear behind faster, complete earlier loads.
        receipt["loads"][-1]["cleanup"] = projected
        if arm == "reference":
            # A trusted commitment to incomplete evidence still cannot qualify it.
            manifest["arms"]["reference"]["receipt_sha256"] = decision.content_sha256(reference)
        result = decision.evaluate(manifest, reference, candidate,
                                   manifest_sha256=decision.content_sha256(manifest))
        return projected, result

    def assert_unscored(self, projected, result):
        self.assertFalse(projected["verified"])
        self.assertEqual(result["status"], "INVALID", result["reasons"])
        self.assertFalse(result["eligible"])
        self.assertIsNone(result["metric"])
        self.assertEqual(result["ratios_by_load"], {})
        self.assertIn("cleanup_unproven", {row["code"] for row in result["reasons"]})

    def test_complete_sweep_and_final_ownership_keep_the_descriptive_score(self):
        summary, bank = self.artifacts()
        summary["after_exit"] = copy.deepcopy(summary["cleanup"])
        projected, result = self.score_cleanup(summary, bank)
        self.assertTrue(projected["verified"])
        self.assertEqual(projected["leaked"], 0)
        self.assertEqual(result["status"], "PASS", result["reasons"])
        self.assertEqual(result["metric"], .01)
        self.assertFalse(result["statistical_performance_win"])
        self.assertFalse(result["causal_performance_win"])

    def test_absent_or_falsey_malformed_cleanup_authority_is_not_an_empty_inventory(self):
        # Each field answers a different cleanup obligation: reachable-org scope,
        # listed residue, final failures, outstanding mutations, or quarantine.
        boundaries = (("sweep", "unverified", None), ("sweep", "left", False),
                      ("owned", "failure_categories", ""), ("owned", "pending_operations", {}),
                      ("owned", "quarantined", 0))
        for owner, field, malformed in boundaries:
            for missing in (True, False):
                summary, bank = self.artifacts()
                report = summary["cleanup"] if owner == "sweep" else bank["cleanup"]
                if missing:
                    report.pop(field)
                else:
                    report[field] = malformed
                with self.subTest(owner=owner, field=field, missing=missing):
                    self.assert_unscored(*self.score_cleanup(summary, bank))

    def test_a_later_clean_sweep_cannot_erase_an_unqualified_recorded_sweep(self):
        for earlier in (None, [], {"leaked": 0, "left": []}):
            summary, bank = self.artifacts()
            summary["after_exit"] = summary["cleanup"]
            summary["cleanup"] = earlier
            with self.subTest(earlier=earlier):
                projected, result = self.score_cleanup(summary, bank)
                self.assert_unscored(projected, result)

    def test_pinned_reference_requires_the_same_final_mutation_authority_as_candidate(self):
        summary, bank = self.artifacts()
        bank["cleanup"].pop("pending_operations")
        projected, result = self.score_cleanup(summary, bank, arm="reference")
        self.assert_unscored(projected, result)
        self.assertNotIn("reference_receipt_mismatch", {row["code"] for row in result["reasons"]})

    def test_known_leaks_and_unresolved_mutations_survive_cleanup_projection(self):
        summary, bank = self.artifacts()
        summary["cleanup"].update(leaked=2, left=["org-a:sandbox-a", "org-a:sandbox-b"])
        summary["after_exit"] = {"leaked": 0, "left": [], "unverified": ["org-b"]}
        bank["cleanup"].update(remaining_snapshots=1, quarantined=True,
                               pending_operations=[{"kind": "snapshot", "response_code": 0}])
        projected, result = self.score_cleanup(summary, bank)
        self.assert_unscored(projected, result)
        self.assertEqual(projected["leaked"], 2)  # A lower bound, not double-counted inventories.
        self.assertEqual(projected["left"], ["org-a:sandbox-a", "org-a:sandbox-b"])
        self.assertIn("org-b", projected["unverified"])
        self.assertIn({"kind": "snapshot", "response_code": 0}, projected["unverified"])


if __name__ == '__main__':
    unittest.main()
