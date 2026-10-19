"""Filesystem admission boundaries; these fixtures assert no native test passes."""
import concurrent.futures
import copy
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import benchmark_plan
import benchmark_receipts as receipts
import loadlab_decision as decision
import loadlab_variations as variations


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

    def test_unfinished_new_attempt_blocks_older_eligible_record(self):
        old_id = 'bd-00000000000000000001-aaaaaaaa'
        pending_id = 'bd-00000000000000000002-bbbbbbbb'
        receipts._store(self.root, 'decisions', old_id, {'id': old_id, 'result': {'status': 'PASS', 'eligible': True, 'metric': .9}})
        receipts._store(self.root, 'decision-attempts', pending_id, {'id': pending_id, 'result': {'status': 'INVALID', 'eligible': False, 'metric': None}})
        latest = receipts.latest_decision(self.root)
        self.assertEqual(latest['id'], pending_id)
        self.assertFalse(latest['result']['eligible'])
        self.assertIsNone(latest['result']['metric'])


if __name__ == '__main__':
    unittest.main()
