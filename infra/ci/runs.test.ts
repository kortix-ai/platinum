import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunLedger, dispatchEnvironment, dispatchInputs } from './runs.ts';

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
