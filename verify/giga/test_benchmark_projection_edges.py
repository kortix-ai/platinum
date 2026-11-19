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

    def case_row(self, definition, status, **changes):
        return ({key: definition[key] for key in ('case_id', 'oracle_id', 'definition_sha256')} |
                {'status': status, 'executed': status != 'skip', 'oracle_verified': status == 'pass',
                 'rep': 0, 'cleanup': {'status': 'pass', 'pending_operations': [], 'quarantined': False}} |
                changes)

    def save_bank(self, folder, rows, *, state='done'):
        bank = {'case_set_id': dynamic_cases.CASE_SET_ID, 'case_set_sha256': dynamic_cases.bank_sha256(),
                'results': rows, 'coverage': {'selected': len(self.definitions), 'completed': len(rows)},
                'cleanup': {'status': 'error', 'failure_categories': ['family_cleanup_unproven']}}
        (folder / 'dynamic-cases.json').write_text(json.dumps(bank))
        (folder / 'status.json').write_text(json.dumps({'state': state}))
        return bank

    def test_retained_91_errors_expose_cleanup_blockers_not_91_correctness_passes(self):
        ranges = [definition for definition in self.definitions if definition['family'] == 'ranges']
        mutations = [definition for definition in self.definitions if definition['family'] == 'mutations']
        rows = [self.case_row(definition, 'error', failure_category='cleanup' if i < 89 else 'transport')
                for i, definition in enumerate(ranges[:91])]
        rows += [self.case_row(definition, 'fail') for definition in mutations[:6]]
        snapshots = [definition for definition in self.definitions if definition['family'] == 'snapshots'][:6]
        rows += [self.case_row(definition, 'pass') for definition in snapshots]
        self.save_bank(self.active, rows)

        projected = benchmark_inventory.inventory(self.root, loadlab_engine._load_all())
        local = next(row for row in projected['loads'] if row['run_id'] == self.active.name)
        self.assertEqual((local['executed_cases'], local['passed_cases'], local['failed_cases']), (103, 6, 6))
        self.assertFalse(local['qualified'])
        blockers = local['case_blockers']
        self.assertEqual(blockers['availability'], 'available')
        self.assertEqual(blockers['error_cases'], 91)
        self.assertEqual(blockers['cleanup_blocked_cases'], 89)
        self.assertEqual(blockers['unexecuted_cases'], len(self.definitions) - len(rows))
        self.assertEqual(blockers['skipped_cases'], 0)
        self.assertEqual(blockers['prior_oracle_availability'], 'unavailable')
        self.assertIsNone(blockers['oracle_passed_cleanup_blocked_cases'])
        self.assertEqual(projected['coverage']['passed_cases'], 0)
        self.assertEqual(projected['coverage']['failed_cases'], 6)
        self.assertFalse(projected['optimization']['eligible'])
        self.assertEqual(projected['case_blockers']['availability'], 'partial')
        self.assertEqual(projected['case_blockers']['error_cases'], 91)
        self.assertIsNone(projected['case_blockers']['unexecuted_cases'])
        family = next(row for row in projected['case_families'] if row['id'] == 'snapshots')
        self.assertEqual(family['case_blockers']['cleanup_blocked_cases'], 0)
        self.assertEqual(family['case_blockers']['error_cases'], 0)

    def test_explicit_prior_passes_and_historical_unknowns_remain_distinct_across_loads(self):
        a, b, c, d = self.definitions[:4]
        first = [
            self.case_row(a, 'error', failure_category='transport', oracle_outcome='pass',
                          cleanup={'status': 'error', 'failure_categories': ['root']}),
            self.case_row(b, 'error', failure_category='cleanup'),
            self.case_row(c, 'error', failure_category='transport', oracle_outcome='error'),
            self.case_row(d, 'skip', failure_category='prerequisite', oracle_outcome='skip')]
        self.save_bank(self.active, first)
        second = self.root / self.manifest['jobs'][1]['id']
        self.save_bank(second, [
            self.case_row(a, 'error', failure_category='cleanup', oracle_outcome='pass'),
            self.case_row(c, 'skip', failure_category='prerequisite', oracle_outcome='skip')])
        for job in self.manifest['jobs'][2:]:
            self.save_bank(self.root / job['id'], [])

        coverage, measured, details = self.project()
        self.assertEqual(coverage['passed_cases'], 0)
        self.assertEqual(tuple(map(len, measured)), (3, 0, 0))
        blockers = details['case_blockers']
        self.assertEqual(blockers['availability'], 'available')
        self.assertEqual(blockers['error_cases'], 3)
        self.assertEqual(blockers['skipped_cases'], 2)
        self.assertEqual(blockers['cleanup_blocked_cases'], 2)
        self.assertEqual(blockers['unexecuted_cases'], len(self.definitions) - 3)
        self.assertEqual(blockers['oracle_passed_cleanup_blocked_cases'], 1)
        self.assertEqual(blockers['prior_oracle_availability'], 'partial')
        # A case skipped on one load and errored on another belongs to both
        # diagnostics, but it is only one unique attempted case.
        self.assertEqual(coverage['executed_cases'], 3)

    def test_running_case_ledger_has_lower_bounds_not_unexecuted_authority(self):
        row = self.case_row(self.definitions[0], 'error', oracle_outcome='error',
                            failure_category='transport')
        self.save_bank(self.active, [row], state='running')
        _coverage, _measured, details = self.project()
        local = next(row for row in details['loads'] if row['run_id'] == self.active.name)
        self.assertEqual(local['case_blockers']['availability'], 'partial')
        self.assertEqual(local['case_blockers']['error_cases'], 1)
        self.assertIsNone(local['case_blockers']['unexecuted_cases'])
        self.assertEqual(local['case_blockers']['prior_oracle_availability'], 'partial')

    def test_terminal_incomplete_ledger_metadata_cannot_prove_unexecuted_count(self):
        row = self.case_row(self.definitions[0], 'error', failure_category='transport', oracle_outcome='error')
        for coverage in (None, {'selected': 1, 'completed': 1}, {'selected': len(self.definitions), 'completed': 2}):
            with self.subTest(coverage=coverage):
                bank = self.save_bank(self.active, [row])
                if coverage is None:
                    bank.pop('coverage')
                else:
                    bank['coverage'] = coverage
                (self.active / 'dynamic-cases.json').write_text(json.dumps(bank))
                _coverage, _measured, details = self.project()
                local = next(row for row in details['loads'] if row['run_id'] == self.active.name)
                self.assertIsNone(local['case_blockers']['unexecuted_cases'])
                self.assertEqual(local['case_blockers']['availability'],
                                 'unavailable' if coverage and coverage['completed'] == 2 else 'partial')

    def test_all_explicit_prior_outcomes_can_prove_only_cleanup_diagnostics(self):
        row = self.case_row(self.definitions[0], 'error', failure_category='cleanup', oracle_outcome='pass')
        self.save_bank(self.active, [row])
        for job in self.manifest['jobs'][1:]:
            self.save_bank(self.root / job['id'], [])
        coverage, _measured, details = self.project()
        blockers = details['case_blockers']
        self.assertEqual(blockers['availability'], 'available')
        self.assertEqual(blockers['prior_oracle_availability'], 'available')
        self.assertEqual(blockers['oracle_passed_cleanup_blocked_cases'], 1)
        self.assertEqual(blockers['cleanup_blocked_cases'], 1)
        self.assertEqual(blockers['error_cases'], 1)
        self.assertEqual(coverage['passed_cases'], 0)
        self.assertFalse(any(row['qualified'] for row in details['loads']))

    def test_duplicate_malformed_and_identity_contradictory_ledgers_cannot_supply_blocker_zeros(self):
        valid = self.case_row(self.definitions[0], 'error', failure_category='cleanup', oracle_outcome='pass')
        invalid_rows = [
            [valid, copy.deepcopy(valid)],
            [valid, None],
            [valid, {**valid, 'case_id': 'unregistered-case'}],
            [{key: value for key, value in valid.items() if key != 'cleanup'}],
            [{**valid, 'oracle_id': 'unrelated-oracle'}],
            [{**valid, 'status': 'fail', 'failure_category': 'ownership_response_identity'}],
            [{**valid, 'oracle_outcome': 'invented-pass'}],
            [{**valid, 'status': 'skip'}],
            [{**valid, 'executed': False}],
            [self.case_row(self.definitions[0], 'pass', oracle_verified=False)],
            [{key: value for key, value in self.case_row(self.definitions[0], 'pass').items()
              if key != 'oracle_verified'}],
            [self.case_row(self.definitions[0], 'pass', oracle_verified=1)],
            [self.case_row(self.definitions[0], 'error', oracle_verified=None)],
        ]
        for rows in invalid_rows:
            with self.subTest(rows=rows):
                self.save_bank(self.active, rows)
                coverage, _measured, details = self.project()
                self.assertEqual(coverage['passed_cases'], 0)
                self.assertEqual(details['case_blockers']['availability'], 'unavailable')
                self.assertEqual(details['case_blockers']['prior_oracle_availability'], 'unavailable')
                for key in ('error_cases', 'skipped_cases', 'cleanup_blocked_cases', 'unexecuted_cases',
                            'oracle_passed_cleanup_blocked_cases'):
                    self.assertIsNone(details['case_blockers'][key])
                if rows[0].get('status') == 'fail':
                    self.assertEqual(coverage['failed_cases'], 1)
                    self.assertTrue(details['failures'])

    def test_missing_case_ledger_never_means_no_blockers(self):
        _coverage, _measured, details = self.project()
        blockers = details['case_blockers']
        self.assertEqual(blockers['availability'], 'unavailable')
        self.assertIsNone(blockers['error_cases'])
        self.assertIsNone(blockers['cleanup_blocked_cases'])
        self.assertIsNone(blockers['unexecuted_cases'])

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
        self.assertEqual(local['case_blockers']['availability'], 'unavailable')
        self.assertIsNone(local['case_blockers']['error_cases'])
        self.assertIsNone(details['case_blockers']['cleanup_blocked_cases'])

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
        self.assertEqual(local['case_blockers']['availability'], 'unavailable')
        self.assertEqual(details['case_blockers']['availability'], 'unavailable')
        self.assertIsNone(details['case_blockers']['error_cases'])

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
