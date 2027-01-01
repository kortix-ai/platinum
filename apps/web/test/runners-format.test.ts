// node:test like the other web tests: the web tsconfig has no bun types.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  binRuns, canShell, change, convertWorkflow, dur, labelShort, lastPeriods, liveLine, niceCount, notSynced, parseJobLog, tabShown,
} from '../app/dashboard/RunnersTab';

test('the run chart counts what started in each bucket by state, queued left out, and scales sampled successes back up', () => {
  const from = Date.UTC(2026, 10, 22, 10), to = from + 3_600_000;
  const pts = [[from + 60_000, 1, 'ok'], [from + 90_000, 1, 'fail'], [from + 30 * 60_000, 1, 'ok'], [from + 31 * 60_000, 1, 'queued'], [from + 59 * 60_000, 1, 'running']];
  const { step, bins } = binRuns(pts, from, to, 600);
  // An hour at 600 px: the smallest step giving at most 60 bars is 1 minute.
  assert.equal(step, 60_000);
  const total = bins.reduce((s: number, b: any) => s + b.ok + b.fail + b.cancelled + b.running, 0);
  assert.equal(total, 4);
  assert.equal(bins.reduce((s: number, b: any) => s + b.ok, 0), 2);
  assert.equal(binRuns(pts, from, to, 600, 3).bins.reduce((s: number, b: any) => s + b.ok, 0), 6);
  assert.deepEqual([niceCount(1), niceCount(5), niceCount(11), niceCount(70)], [2, 6, 20, 80]);
});

test('the rail footer counts jobs, not machines; hidden tabs stay hidden; months count back from now', () => {
  assert.deepEqual([liveLine(0, 0), liveLine(1, 0), liveLine(3, 1), liveLine(0, 2)],
    ['Nothing running', '1 job running', '3 jobs running · 1 queued', '2 jobs queued']);
  assert.deepEqual(['tests', 'cache', 'sticky', 'live'].map((k) => tabShown(k, { sticky: false })), [false, false, false, true]);
  assert.equal(tabShown('sticky', { sticky: true }), true);
  // Tests once collection is on with a result recorded (fetchSetup's setup.tests); the cache only when reported.
  assert.equal(tabShown('tests', { tests: true }), true);
  assert.equal(tabShown('cache', { tests: true, sticky: true }), false);
  assert.deepEqual(lastPeriods(3, Date.UTC(2026, 0, 15)), ['2026-01', '2025-12', '2025-11']);
});

test('a job log reads as steps of numbered lines, timestamps and colours off, a step with an error marked failed', () => {
  const log = [
    '﻿2026-11-22T10:00:00.0000000Z Current runner version: 2.330.0',
    '2026-11-22T10:00:00.1000000Z ##[group]Runner Image',
    '2026-11-22T10:00:00.2000000Z ##[endgroup]',
    '2026-11-22T10:00:01.0000000Z ##[group]Run npm test',
    '2026-11-22T10:00:01.1000000Z \x1b[36;1mnpm test\x1b[0m',
    '2026-11-22T10:00:01.2000000Z ##[endgroup]',
    '2026-11-22T10:00:05.0000000Z ##[error]Process completed with exit code 1.',
    '2026-11-22T10:00:06.0000000Z Post job cleanup.',
    '2026-11-22T10:00:07.0000000Z [command]/usr/bin/git version',
    '2026-11-22T10:00:08.0000000Z Cleaning up orphan processes',
    '',
  ].join('\n');
  const steps = parseJobLog(log);
  assert.deepEqual(steps.map((s: any) => [s.name, s.failed, s.lines.map((l: any) => l.n)]), [
    ['Set up job', false, [1, 2]],
    ['Run npm test', true, [4, 5, 7]],
    ['Post job cleanup', false, [8, 9]],
    ['Complete job', false, [10]],
  ]);
  assert.deepEqual(steps[0].lines[1], { n: 2, text: 'Runner Image', kind: 'group' });
  assert.deepEqual(steps[1].lines.map((l: any) => [l.text, l.kind]), [
    ['Run npm test', 'group'], ['npm test', ''], ['Process completed with exit code 1.', 'error'],
  ]);
  assert.equal(steps[2].lines[1].kind, 'command');
  assert.deepEqual(parseJobLog(''), []);
});

test('a debug shell is offered only on a live runner VM that has its sandbox', () => {
  for (const st of ['booting', 'idle', 'busy']) assert.equal(canShell(st, 'sbx_1'), true, st);
  for (const st of ['creating', 'reaping', 'done', 'failed', null]) assert.equal(canShell(st, 'sbx_1'), false, String(st));
  assert.equal(canShell('busy', null), false);
});

test('durations, labels and changes read the way the Runners pages show them', () => {
  assert.deepEqual([dur(null), dur(42_000), dur(125_000), dur(3_725_000)], ['—', '42s', '2m 05s', '1h 02m']);
  assert.equal(labelShort('platinum-4vcpu-ubuntu-2404'), '4 vCPU · 24.04');
  assert.equal(labelShort('platinum-8vcpu-ubuntu-2204-arm'), '8 vCPU · 22.04 · arm');
  // Nothing to compare against is no change at all, not +∞ or 0%.
  assert.deepEqual([change(120, 100), change(80, 100), change(5, 0), change(null, 3)], ['+20%', '−20%', null, null]);
});

test('a workflow moves to Platinum one runs-on line at a time, and macOS stays', () => {
  const yaml = [
    'jobs:', '  a:', '    runs-on: ubuntu-latest', '  b:', "    runs-on: 'ubuntu-22.04'  # pinned", '  c:', '    runs-on: ubuntu-latest-8-cores',
    '  d:', '    runs-on: ubuntu-24.04-arm', '  e:', '    runs-on: macos-latest', '  f:', '    runs-on: vulcan-2vcpu-ubuntu-2404',
  ].join('\n');
  const r = convertWorkflow(yaml, 4);
  const out = r.yaml.split('\n');
  assert.equal(out[2], '    runs-on: platinum-4vcpu-ubuntu-2404');
  assert.equal(out[4], "    runs-on: 'platinum-4vcpu-ubuntu-2204'  # pinned");
  assert.equal(out[6], '    runs-on: platinum-8vcpu-ubuntu-2404');
  assert.equal(out[8], '    runs-on: platinum-4vcpu-ubuntu-2404-arm');
  assert.equal(out[10], '    runs-on: macos-latest');
  assert.equal(out[12], '    runs-on: platinum-2vcpu-ubuntu-2404');
  assert.deepEqual([r.changes.length, r.skipped.map((s) => s.value)], [5, ['macos-latest']]);
});

test('a sync that left installations out says how many and why, each reason once', () => {
  const saved = 'its repositories could not be saved (22021)';
  assert.equal(notSynced([{ installation_id: 1, error: saved }]), `1 installation not synced: ${saved}`);
  assert.equal(notSynced([{ installation_id: 1, error: saved }, { installation_id: 2, error: saved }, { installation_id: 3, error: 'GitHub could not be reached (TimeoutError)' }]),
    `3 installations not synced: ${saved}; GitHub could not be reached (TimeoutError)`);
});
