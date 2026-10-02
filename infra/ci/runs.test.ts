import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLedger, dispatchCovering, dispatchEnvironment, dispatchInputs, honoursTestsReceipt, joinableRun, runSize, testsReceiptFor, type RunReceipt } from './runs.ts';

test('dispatch cannot borrow another release lane’s credentials', () => {
  expect(dispatchEnvironment('main', 'development')).toBe('Development');
  expect(dispatchEnvironment('staging', 'Staging')).toBe('Staging');
  expect(dispatchEnvironment('prod', 'production')).toBe('Production');
  expect(() => dispatchEnvironment('feature', 'Production')).toThrow();
  expect(() => dispatchEnvironment('main', 'Production')).toThrow();
});

test('manual boolean defaults are typed; string false must never enable a production override', () => {
  const on = { workflow_dispatch: { inputs: { allow_sweep_interrupt: { type: 'boolean', default: false }, sha: { type: 'string' } } } };
  expect(dispatchInputs(on, {})).toEqual({ allow_sweep_interrupt: false });
  expect(dispatchInputs(on, { allow_sweep_interrupt: 'false' })).toEqual({ allow_sweep_interrupt: false });
  expect(dispatchInputs(on, { allow_sweep_interrupt: 'true' })).toEqual({ allow_sweep_interrupt: true });
  expect(() => dispatchInputs(on, { allow_sweep_interrupt: 'yes' })).toThrow();
  expect(() => dispatchInputs(on, { environment: 'Production' })).toThrow();
  expect(() => dispatchInputs({ pull_request: {} }, {})).toThrow();
});

test('run receipts survive restart and unfinished deployments become explicitly abandoned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-runs-'));
  try {
    const run = { id: 'a'.repeat(32), sha: 'b'.repeat(40), ref: 'refs/heads/prod', workflows: ['.github/workflows/deploy-cp.yml'], status: 'running' as const, createdAt: new Date().toISOString() };
    new RunLedger(dir).save(run);
    const restarted = new RunLedger(dir); restarted.abandon();
    expect(restarted.get(run.id)).toMatchObject({ sha: run.sha, status: 'completed', conclusion: 'abandoned' });
    expect(restarted.get('../state')).toBeUndefined();
    expect(() => restarted.save({ ...run, id: '../state' })).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('promotion leaves room for its downstream deploy without shrinking the test bundle', () => {
  const configured = { cpu: 4, ramMb: 8192, diskGb: 20 };
  const promotion = runSize(['.github/workflows/promote-prod.yml'], configured);
  const deployment = runSize(['.github/workflows/deploy-cp.yml'], configured);
  expect(promotion.ramMb! + deployment.ramMb!).toBeLessThanOrEqual(12 * 1024);
  expect(deployment).toEqual(configured);
  expect(runSize(['.github/workflows/smoke.yml', '.github/workflows/tests.yml'], configured)).toEqual(configured);
  expect(runSize(['.github/workflows/promote-staging.yml'], { ...configured, cpu: 1 }).cpu).toBe(1);
});

test('a receipt is a completed, successful run that proved the suite on exactly this SHA', () => {
  const sha = 'c'.repeat(40);
  const base: RunReceipt = { id: '1'.repeat(32), sha, ref: 'refs/heads/main', workflows: ['.github/workflows/deploy-cp.yml'], status: 'completed', conclusion: 'success', createdAt: '2026-10-02T15:00:00Z', completedAt: '2026-10-02T15:20:00Z', testsPassed: true };
  expect(testsReceiptFor([base], sha)?.id).toBe(base.id);
  // Newest proof wins.
  const later = { ...base, id: '2'.repeat(32), completedAt: '2026-10-02T16:00:00Z' };
  expect(testsReceiptFor([base, later], sha)?.id).toBe(later.id);
  // Never: another commit (prefix included), a red/cancelled/abandoned/unfinished run,
  // a run that did not prove the suite, a run that itself deployed on a receipt,
  // or a row written before proof was recorded.
  expect(testsReceiptFor([base], 'd'.repeat(40))).toBeUndefined();
  expect(testsReceiptFor([base], sha.slice(0, 8))).toBeUndefined();
  for (const conclusion of ['failure', 'cancelled', 'abandoned'] as const) expect(testsReceiptFor([{ ...base, conclusion }], sha)).toBeUndefined();
  expect(testsReceiptFor([{ ...base, status: 'running', conclusion: undefined }], sha)).toBeUndefined();
  expect(testsReceiptFor([{ ...base, testsPassed: false }], sha)).toBeUndefined();
  expect(testsReceiptFor([{ ...base, testsReceipt: '3'.repeat(32) }], sha)).toBeUndefined();
  const { testsPassed: _legacy, ...legacy } = base;
  expect(testsReceiptFor([legacy], sha)).toBeUndefined();
});

test('only the two suite-gated deployments honour a receipt; every other workflow runs its own jobs', () => {
  expect(honoursTestsReceipt(['.github/workflows/deploy-cp.yml'])).toBe(true);
  expect(honoursTestsReceipt(['.github/workflows/quality.yml', '.github/workflows/deploy-cp.yml'])).toBe(true);
  expect(honoursTestsReceipt(['.github/workflows/deploy-hosts.yml'])).toBe(true);
  expect(honoursTestsReceipt(['.github/workflows/tests.yml'])).toBe(false);
  expect(honoursTestsReceipt(['.github/workflows/nightly.yml', '.github/workflows/deploy-cache-nodes.yml'])).toBe(false);
});

// ─── one deployment per promotion ──────────────────────────────────────────

const PROMOTED = 'd'.repeat(40);
const run = (over: Partial<RunReceipt>): RunReceipt => ({ id: 'e'.repeat(32), sha: PROMOTED, ref: 'refs/heads/staging', event: 'push',
  inputs: {}, workflows: ['.github/workflows/deploy-cp.yml', '.github/workflows/secret-scan.yml'], status: 'queued', createdAt: '2026-10-02T16:33:00Z', ...over });
const ask = { sha: PROMOTED, ref: 'refs/heads/staging', workflow: '.github/workflows/deploy-cp.yml', inputs: { allow_sweep_interrupt: false }, defaults: { allow_sweep_interrupt: false } };

test('a promotion dispatch joins the queued or running push deploy of its SHA', () => {
  expect(joinableRun([run({})], ask)?.id).toBe('e'.repeat(32));
  expect(joinableRun([run({ status: 'running' })], ask)?.id).toBe('e'.repeat(32));
  // An identical dispatch is joined too, whatever its key order.
  expect(joinableRun([run({ event: 'workflow_dispatch', inputs: { allow_sweep_interrupt: false } })], { ...ask, inputs: { allow_sweep_interrupt: false } })).toBeDefined();
});

test('a dispatch never joins a finished run, another SHA or lane, or a push when it asked for non-defaults', () => {
  expect(joinableRun([run({ status: 'completed', conclusion: 'failure' })], ask)).toBeUndefined();
  expect(joinableRun([run({ status: 'completed', conclusion: 'success' })], ask)).toBeUndefined(); // a redeploy must run
  expect(joinableRun([run({ sha: 'f'.repeat(40) })], ask)).toBeUndefined();
  expect(joinableRun([run({ ref: 'refs/heads/prod' })], ask)).toBeUndefined();
  expect(joinableRun([run({ workflows: ['.github/workflows/secret-scan.yml'] })], ask)).toBeUndefined();
  expect(joinableRun([run({})], { ...ask, inputs: { allow_sweep_interrupt: true } })).toBeUndefined();
  expect(joinableRun([run({})], { ...ask, defaults: undefined })).toBeUndefined();
});

test('a push leaves a workflow to the dispatch that runs or deployed it, never to a failed one', () => {
  const dispatched = (over: Partial<RunReceipt>) => run({ event: 'workflow_dispatch', workflows: ['.github/workflows/deploy-cp.yml'], ...over });
  const q = { sha: PROMOTED, ref: 'refs/heads/staging', workflow: '.github/workflows/deploy-cp.yml' };
  expect(dispatchCovering([dispatched({})], q)).toBeDefined();
  expect(dispatchCovering([dispatched({ status: 'completed', conclusion: 'success' })], q)).toBeDefined();
  for (const conclusion of ['failure', 'cancelled', 'abandoned'] as const) {
    expect(dispatchCovering([dispatched({ status: 'completed', conclusion })], q)).toBeUndefined();
  }
  expect(dispatchCovering([dispatched({})], { ...q, workflow: '.github/workflows/secret-scan.yml' })).toBeUndefined();
  expect(dispatchCovering([run({})], q)).toBeUndefined(); // another push is not a dispatch
});
