"""Known live failures and malformed cohorts cannot become healthy zero counts."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

import benchmark_catalog
import benchmark_inventory
import benchmark_plan
import benchmark_receipts
import loadlab_decision
import loadlab_engine
import dynamic_cases


class ProjectionBoundaryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.catalog = benchmark_catalog.describe()
        self.definitions = dynamic_cases.catalog()
        jobs = []
        for index, (lid, spec) in enumerate(benchmark_plan.fixed_load_payloads().items()):
            rid = 'll-projection-' + str(index)
            jobs.append({'preset': lid, 'id': rid, 'state': 'submitted'})
            folder = self.root / rid
            folder.mkdir()
            (folder / 'spec.json').write_text(json.dumps(spec))
            (folder / 'status.json').write_text(json.dumps({'state': 'running' if index == 0 else 'queued'}))
        self.active = self.root / jobs[0]['id']
        self.manifest = {'cohort_kind': self.catalog['decision']['id'], 'benchmark_profile': {'feature_ids': []}, 'jobs': jobs}
        (self.root / 'nightly').mkdir()
        self.manifest_path = self.root / 'nightly/2026-10-19-manifest.json'
        self.save_manifest()

    def save_manifest(self):
        self.manifest_path.write_text(json.dumps(self.manifest))

    def project(self):
        return benchmark_inventory._coverage(self.root, self.catalog, self.definitions)

    def failed_bank(self):
        definition = self.definitions[0]
        return {'case_set_id': dynamic_cases.CASE_SET_ID, 'case_set_sha256': dynamic_cases.bank_sha256(),
                'results': [{key: definition[key] for key in ('case_id', 'oracle_id', 'definition_sha256')} |
                            {'status': 'fail', 'executed': True, 'oracle_verified': False, 'rep': 0, 'detail': 'recorded failure'}]}

    def test_status_only_failures_leave_unique_counts_unknown_and_local_outcomes_visible(self):
        status = {'state': 'running', 'dynamic_progress': {'executed': 2, 'failed': 1, 'oracle_pass': 1, 'unproven': 526}}
        (self.active / 'status.json').write_text(json.dumps(status))
        coverage, measured, details = self.project()
        self.assertFalse(coverage['available'])
        self.assertIsNone(measured)
        for key in ('executed_cases', 'passed_cases', 'failed_cases', 'unproven_cases'):
            self.assertIsNone(coverage[key])
        local = next(row for row in details['loads'] if row['run_id'] == self.active.name)
        self.assertEqual((local['executed_cases'], local['passed_cases'], local['failed_cases'], local['unproven_cases']), (2, 1, 1, 526))
        self.assertTrue(local['provisional'])
        self.assertFalse(local['qualified'])
        self.assertTrue(details['failures'])

    def test_malformed_case_rows_clear_the_assigned_load_measurements(self):
        bank = self.failed_bank()
        bank['results'] = {'not': 'an array'}
        (self.active / 'dynamic-cases.json').write_text(json.dumps(bank))
        coverage, measured, details = self.project()
        self.assertFalse(coverage['available'])
        self.assertIsNone(measured)
        local = next(row for row in details['loads'] if row['run_id'] == self.active.name)
        for key in ('executed_cases', 'passed_cases', 'failed_cases', 'unproven_cases'):
            self.assertIsNone(local[key])
        self.assertFalse(local['qualified'])

    def test_duplicate_load_intent_is_unavailable_but_cannot_erase_a_known_failure(self):
        bank = self.failed_bank()
        (self.active / 'dynamic-cases.json').write_text(json.dumps(bank))
        self.manifest['jobs'].append(copy.deepcopy(self.manifest['jobs'][0]))
        self.save_manifest()
        coverage, measured, details = self.project()
        self.assertFalse(coverage['available'])
        self.assertIsNone(measured)
        self.assertIsNone(coverage['failed_cases'])
        self.assertIn(bank['results'][0]['case_id'], {row['case_id'] for row in details['failures']})
        local = next(row for row in details['loads'] if row['id'] == self.manifest['jobs'][0]['preset'])
        self.assertFalse(local['qualified'])
        self.assertIsNone(local['failed_cases'])

    def test_older_eligible_score_cannot_clear_a_new_failed_cohort(self):
        # Storage-projection fixture only; it asserts no native PASS measurements.
        (self.active / 'dynamic-cases.json').write_text(json.dumps(self.failed_bank()))
        manifest = {'source': {'catalog_sha256': self.catalog['catalog_sha256'],
                               'instrument_sha256': benchmark_plan.instrument_sha256(),
                               'case_set_sha256': dynamic_cases.bank_sha256()}}
        digest = loadlab_decision.content_sha256(manifest)
        pin_id = digest.removeprefix('sha256:')
        benchmark_receipts._store(self.root, 'pins', pin_id,
                                 {'pin_id': pin_id, 'manifest_sha256': digest, 'manifest': manifest})
        identifier = 'bd-00000000000000000001-aaaaaaaa'
        record = {'id': identifier, 'pin_id': pin_id, 'candidate_run_ids': ['ll-older-' + str(i) for i in range(8)],
                  'result': {'status': 'PASS', 'eligible': True, 'metric': .8}}
        benchmark_receipts._store(self.root, 'decisions', identifier, record)
        projected = benchmark_inventory.inventory(self.root, loadlab_engine._load_all())
        self.assertEqual(projected['coverage']['failed_cases'], 1)
        self.assertFalse(projected['optimization']['eligible'])
        self.assertIsNone(projected['optimization']['metric'])
        self.assertEqual(benchmark_receipts.latest_decision(self.root)['result'], record['result'])


if __name__ == '__main__':
    unittest.main()
