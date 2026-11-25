import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  dur, durablePct, fmtBytes, healthTones, isAbuseReport, isCacheOrgState, isCacheOverview, isLiveReport, isOrgsReport, since, sinceMs, sortFlags, visibleVms,
  type AbuseFlag, type LiveReport, type RunnerVm,
} from '../lib/runners-admin';

const vm = (o: Partial<RunnerVm>): RunnerVm => ({
  sandbox_id: 'sbx', key: 'sbx', org_id: 'o1', org_name: 'Acme', repo: 'acme/api', label: 'platinum-4vcpu-ubuntu-2404',
  runner_name: 'r', state: 'busy', pool: 'general', job_id: null, spawn_why: null, reason: null, created_at: '2026-11-22T00:00:00Z',
  ready_at: null, busy_at: null, age_ms: 60_000, sandbox_state: 'running', host_id: null, stuck: null, ...o,
});
const NOW = Date.parse('2026-11-22T12:00:00Z');
const report = (h: Partial<LiveReport['health']> = {}, queued = 0, lastAt: string | null = new Date(NOW - 60_000).toISOString()): LiveReport => ({
  generated_at: new Date(NOW).toISOString(),
  health: {
    window_ms: 1_800_000, spawns: 10, spawn_failures: 0, refusals: 0, spawn_failure_rate: 0, queue_p90_ms: 20_000, queue_samples: 5,
    webhooks: { last_at: lastAt, last_hour: 3, last_day: 10, by_kind: [] }, ...h,
  },
  vms: { by_state: [], by_pool: [], by_org: [], live: [] },
  queue: Array.from({ length: queued }, (_, i) => ({
    org_id: 'o1', org_name: null, job_id: String(i), run_id: '1', repo: 'r', workflow: null, name: 'j', label: 'l', status: 'queued',
    created_at: '', seen_at: null, seen_via: null, age_ms: 0, html_url: null, refusal: null,
  })),
  failures: [], failure_reasons: [],
});

describe('runners admin helpers', () => {
  test('durations read in at most two units', () => {
    assert.equal(dur(null), '—');
    assert.equal(dur(45_000), '45s');
    assert.equal(dur(252_000), '4m 12s');
    assert.equal(dur(3 * 3_600_000 + 5 * 60_000), '3h 05m');
    assert.equal(dur(52 * 3_600_000), '2d 4h');
    assert.equal(since(new Date(NOW - 90_000).toISOString(), NOW), '1m 30s ago');
    assert.equal(since(null, NOW), '—');
  });

  test('health: spawns go red at a fifth failing and three failures, queue at a 5-minute p90, webhooks when quiet with jobs waiting', () => {
    assert.deepEqual(healthTones(report(), NOW), { spawns: 'ok', queue: 'ok', webhooks: 'ok' });
    assert.equal(healthTones(report({ spawn_failures: 2, spawn_failure_rate: 0.5 }), NOW).spawns, 'warn');
    assert.equal(healthTones(report({ spawn_failures: 3, spawn_failure_rate: 0.3 }), NOW).spawns, 'bad');
    assert.equal(healthTones(report({ queue_p90_ms: 6 * 60_000 }), NOW).queue, 'bad');
    assert.equal(healthTones(report({ queue_p90_ms: 6 * 60_000, queue_samples: 2 }), NOW).queue, 'ok');
    const stale = new Date(NOW - 2 * 3_600_000).toISOString();
    assert.equal(healthTones(report({}, 0, stale), NOW).webhooks, 'warn');
    assert.equal(healthTones(report({}, 2, stale), NOW).webhooks, 'bad');
    assert.equal(healthTones(report({}, 2, null), NOW).webhooks, 'bad');
  });

  test('live VMs: stuck first, then oldest; filters narrow', () => {
    const vms = [vm({ key: 'a', age_ms: 10 }), vm({ key: 'b', age_ms: 50, pool: 'ci' }), vm({ key: 'c', age_ms: 5, stuck: 'booting for 6 min', state: 'booting' })];
    assert.deepEqual(visibleVms(vms, {}).map((v) => v.key), ['c', 'b', 'a']);
    assert.deepEqual(visibleVms(vms, { pool: 'ci' }).map((v) => v.key), ['b']);
    assert.deepEqual(visibleVms(vms, { state: 'booting' }).map((v) => v.key), ['c']);
    assert.deepEqual(visibleVms(vms, { org: 'o2' }), []);
  });

  test('abuse flags: open ones first, then newest', () => {
    const f = (id: string, at: string, reviewed: string | null = null) => ({ id, flagged_at: at, reviewed_at: reviewed }) as AbuseFlag;
    const out = sortFlags([f('old', '2026-11-20T00:00:00Z'), f('done', '2026-11-22T00:00:00Z', '2026-11-22T01:00:00Z'), f('new', '2026-11-21T00:00:00Z')]);
    assert.deepEqual(out.map((x) => x.id), ['new', 'old', 'done']);
    assert.equal(isAbuseReport({ flags: [], fork_refusals: [] }), true);
    assert.equal(isAbuseReport({ flags: [] }), false);
  });

  test('response guards', () => {
    assert.equal(isLiveReport(report()), true);
    assert.equal(isLiveReport({ health: {} }), false);
    assert.equal(isOrgsReport({ orgs: [] }), true);
    assert.equal(isOrgsReport(null), false);
  });

  test('the panel routes runners → live / orgs to the view, and its actions are POSTs to the admin API', () => {
    const app = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
    assert.match(app, /id: 'runners',[\s\S]*?id: 'live'[\s\S]*?id: 'orgs'[\s\S]*?id: 'abuse'/);
    assert.match(app, /<\$\{RunnersAdminView\} key="abuse"/);
    assert.match(app, /<\$\{RunnersAdminView\} key="orgs"/);
    const view = readFileSync(new URL('../app/admin/admin-runners.tsx', import.meta.url), 'utf8');
    assert.match(view, /\/internal\/admin\/runners\/vms\/\$\{encodeURIComponent\(a\)\}\/stop/);
    assert.match(view, /\/internal\/admin\/runners\/abuse\/\$\{encodeURIComponent\(a\)\}\/review/);
    assert.match(view, /\/internal\/admin\/runners\/jobs\/\$\{encodeURIComponent\(a\)\}\/\$\{encodeURIComponent\(b!\)\}\/resync/);
  });

  test('shared cache: bytes, durable share, the two response shapes, and the panel route', () => {
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(512), '512 B');
    assert.equal(fmtBytes(1536), '1.5 KiB');
    assert.equal(fmtBytes(3.2 * 1024 ** 3), '3.2 GiB');
    assert.equal(fmtBytes(null), '—');
    assert.equal(durablePct(250, 1000), '25%');
    assert.equal(durablePct(0, 0), '—');
    assert.equal(sinceMs(NOW - 90_000, NOW), '1m 30s ago');
    assert.equal(sinceMs(null, NOW), '—');
    const totals = { entries: 0, bytes: 0, durableEntries: 0, durableBytes: 0, pendingEntries: 0, pendingBytes: 0, oldestPendingAt: null };
    assert.equal(isCacheOverview({ totals, nodes: [], orgs: [] }), true);
    assert.equal(isCacheOverview({ totals, nodes: [] }), false);
    assert.equal(isCacheOrgState({ orgId: 'o1', totals, nodes: [], repos: [], policy: null }), true);
    assert.equal(isCacheOrgState({ totals, nodes: [], orgs: [] }), false);
    const app = readFileSync(new URL('../app/admin/admin-app.tsx', import.meta.url), 'utf8');
    assert.match(app, /<\$\{RunnersAdminView\} key="cache"/);
    const view = readFileSync(new URL('../app/admin/admin-runners.tsx', import.meta.url), 'utf8');
    assert.match(view, /\/internal\/admin\/runners\/cache-storage\.json/);
    assert.match(view, /\/internal\/admin\/runners\/cache-storage\/\$\{encodeURIComponent\(a\)\}\/policy/);
  });
});
