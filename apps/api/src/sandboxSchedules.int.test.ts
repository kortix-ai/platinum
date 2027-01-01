// Sandbox schedules: the routes (flags.sandbox_schedules) and the runner, with
// the guest calls replaced by a recorder so each pass's decisions are visible:
// a due run starts once (also with two instances racing), a finished run is
// settled and its sandbox stopped again only if the run started it, a due
// minute that finds the last run still going is skipped, and a refused start
// is recorded instead of retried.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { K, setConfig } from './config';
import { loopbackCalls, runSandboxSchedules, type ProcStatus, type ScheduleCalls } from './sandboxScheduleRunner';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const call = (method: string, path: string, body?: unknown) => app.request(`/v1/sandboxes${path}`, {
  method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});

/** Records every guest call; `status` answers from a per-handle map, `start` from `startAnswer`. */
function recorder() {
  const r = {
    starts: [] as { sandboxId: string; cmd: string[]; timeoutMs: number }[],
    stops: [] as string[],
    procs: new Map<string, ProcStatus>(),
    startAnswer: null as null | { ok: false; reason: string },
    n: 0,
  };
  const calls: ScheduleCalls = {
    async start(_org, sandboxId, cmd, timeoutMs) {
      r.starts.push({ sandboxId, cmd, timeoutMs });
      if (r.startAnswer) return r.startAnswer;
      const handle = `p_${++r.n}`;
      r.procs.set(handle, { kind: 'running' });
      return { ok: true, handle };
    },
    async status(_org, _sbx, handle) { return r.procs.get(handle) ?? { kind: 'gone', reason: '404 process_not_found' }; },
    async stop(_org, sandboxId) { r.stops.push(sandboxId); },
  };
  return { r, calls };
}

async function box(state: 'running' | 'stopped') {
  return makeSandbox(pg!, { orgId, templateId, hostId }, { state });
}

/** A schedule of `sandboxId` due a minute ago. */
async function dueSchedule(sandboxId: string, extra: Record<string, unknown> = {}) {
  const res = await call('POST', `/${sandboxId}/schedules`, { cron: '* * * * *', cmd: 'echo tick', timeout_s: 120, ...extra });
  expect(res.status).toBe(201);
  const s: any = await res.json();
  await pg!`UPDATE sandbox_schedules SET next_run_at = now() - interval '1 minute' WHERE id = ${s.id}`;
  return s.id as string;
}
const row = async (id: string) => (await pg!`SELECT * FROM sandbox_schedules WHERE id = ${id}` as any[])[0];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
});

afterAll(async () => {
  if (!pg) return;
  await setConfig(K.SANDBOX_SCHEDULES, false, 'schedules.int').catch(() => {});
  const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${orgId}` as any[]).map((r) => r.id);
  await pg`DELETE FROM sandbox_schedules WHERE org_id = ${orgId}`;
  for (const id of ids) await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  await setConfig(K.SANDBOX_SCHEDULES, true, 'schedules.int');
  await pg`DELETE FROM sandbox_schedules WHERE org_id = ${orgId}`;
});

describe('schedule routes', () => {
  dbTest('refused while flags.sandbox_schedules is off', async () => {
    await setConfig(K.SANDBOX_SCHEDULES, false, 'schedules.int');
    const id = await box('stopped');
    const res = await call('POST', `/${id}/schedules`, { cron: '* * * * *', cmd: 'true' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'schedules_not_enabled' });
    expect((await pg!`SELECT count(*)::int AS n FROM sandbox_schedules WHERE sandbox_id = ${id}` as any[])[0].n).toBe(0);
  });

  dbTest('create, list and delete; a bad cron and the eleventh schedule are refused', async () => {
    const id = await box('stopped');
    const before = Date.now();
    let res = await call('POST', `/${id}/schedules`, { cron: '*/15 * * * *', cmd: ['sh', '-c', 'date'], timeout_s: 600, stop_after: false });
    expect(res.status).toBe(201);
    const s: any = await res.json();
    expect(s).toMatchObject({ sandbox_id: id, cron: '*/15 * * * *', cmd: ['sh', '-c', 'date'], timeout_s: 600, stop_after: false, running: false, last_run: null });
    const next = new Date(s.next_run_at).getTime();
    expect(next).toBeGreaterThan(before);
    expect(new Date(s.next_run_at).getUTCMinutes() % 15).toBe(0);

    res = await call('POST', `/${id}/schedules`, { cron: '61 * * * *', cmd: 'true' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'invalid_cron' });
    res = await call('POST', `/${id}/schedules`, { cron: '* * * * *', cmd: 'true', timeout_s: 86_401 });
    expect(res.status).toBe(400);

    for (let i = 0; i < 9; i++) expect((await call('POST', `/${id}/schedules`, { cron: '@daily', cmd: 'true' })).status).toBe(201);
    res = await call('POST', `/${id}/schedules`, { cron: '@daily', cmd: 'true' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'too_many_schedules' });

    const list: any = await (await call('GET', `/${id}/schedules`)).json();
    expect(list.schedules).toHaveLength(10);
    expect(list.schedules[0].id).toBe(s.id);
    res = await call('DELETE', `/${id}/schedules/${s.id}`);
    expect(res.status).toBe(200);
    expect((await call('DELETE', `/${id}/schedules/${s.id}`)).status).toBe(404);
    expect(((await (await call('GET', `/${id}/schedules`)).json()) as any).schedules).toHaveLength(9);
  });
});

describe('schedule runner', () => {
  dbTest('a due run starts the stopped sandbox once, and its exit settles the run and stops it again', async () => {
    const id = await box('stopped');
    const sch = await dueSchedule(id);
    const { r, calls } = recorder();

    expect(await runSandboxSchedules(calls)).toMatchObject({ started: 1 });
    expect(r.starts).toEqual([{ sandboxId: id, cmd: ['sh', '-c', 'echo tick'], timeoutMs: 120_000 }]);
    let s = await row(sch);
    expect(s).toMatchObject({ run_handle: 'p_1', run_resumed: true, lease_until: null });
    expect(new Date(s.next_run_at).getTime()).toBeGreaterThan(Date.now());

    // Still running: nothing settles, nothing starts.
    expect(await runSandboxSchedules(calls)).toEqual({ settled: 0, started: 0 });
    expect(r.stops).toEqual([]);

    r.procs.set('p_1', { kind: 'exited', exitCode: 0, timedOut: false, startedAt: 1_000, exitedAt: 1_003 });
    expect(await runSandboxSchedules(calls)).toMatchObject({ settled: 1 });
    s = await row(sch);
    expect(s).toMatchObject({ run_handle: null, last_status: 'ok', last_exit_code: 0, last_duration_ms: 3000, last_error: null });
    expect(r.stops).toEqual([id]);
    const pub: any = (await (await call('GET', `/${id}/schedules`)).json());
    expect(pub.schedules[0]).toMatchObject({ running: false, last_run: { status: 'ok', exit_code: 0, duration_ms: 3000 } });
  });

  dbTest('a run on a sandbox that was already running does not stop it; a failing command is recorded', async () => {
    const id = await box('running');
    const sch = await dueSchedule(id);
    const { r, calls } = recorder();
    await runSandboxSchedules(calls);
    expect((await row(sch)).run_resumed).toBe(false);
    r.procs.set('p_1', { kind: 'exited', exitCode: 3, timedOut: false, startedAt: 10, exitedAt: 10 });
    await runSandboxSchedules(calls);
    expect(await row(sch)).toMatchObject({ last_status: 'failed', last_exit_code: 3 });
    expect(r.stops).toEqual([]);
  });

  dbTest('a due minute that finds the last run still going is skipped, not queued', async () => {
    const id = await box('stopped');
    const sch = await dueSchedule(id);
    const { r, calls } = recorder();
    await runSandboxSchedules(calls);
    await pg!`UPDATE sandbox_schedules SET next_run_at = now() - interval '1 minute' WHERE id = ${sch}`;
    expect(await runSandboxSchedules(calls)).toEqual({ settled: 0, started: 0 });
    expect(r.starts).toHaveLength(1);
    const s = await row(sch);
    expect(s.run_handle).toBe('p_1');
    expect(new Date(s.next_run_at).getTime()).toBeGreaterThan(Date.now());
  });

  dbTest('a refused start is recorded and frees the schedule', async () => {
    const id = await box('stopped');
    const sch = await dueSchedule(id);
    const { r, calls } = recorder();
    r.startAnswer = { ok: false, reason: '402 sandbox_budget_exhausted: this sandbox reached its max_cost_usd' };
    await runSandboxSchedules(calls);
    expect(await row(sch)).toMatchObject({ run_handle: null, last_status: 'error', last_error: '402 sandbox_budget_exhausted: this sandbox reached its max_cost_usd' });
  });

  dbTest('two instances racing the same due minute start it once', async () => {
    const id = await box('stopped');
    await dueSchedule(id);
    const { r, calls } = recorder();
    await Promise.all([runSandboxSchedules(calls), runSandboxSchedules(calls), runSandboxSchedules(calls)]);
    expect(r.starts).toHaveLength(1);
  });

  dbTest('a deleted sandbox and a deleted schedule run nothing; a lost run is given up after its deadline', async () => {
    const gone = await box('stopped');
    await dueSchedule(gone);
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${gone}`;
    const kept = await box('stopped');
    const dropped = await dueSchedule(kept);
    await call('DELETE', `/${kept}/schedules/${dropped}`);
    const { r, calls } = recorder();
    expect(await runSandboxSchedules(calls)).toEqual({ settled: 0, started: 0 });
    expect(r.starts).toEqual([]);

    const lost = await box('stopped');
    const sch = await dueSchedule(lost);
    await runSandboxSchedules(calls);
    r.procs.set('p_1', { kind: 'unreachable', reason: '409 sandbox_not_running: sandbox not running' });
    await runSandboxSchedules(calls);
    expect((await row(sch)).run_handle).toBe('p_1');
    await pg!`UPDATE sandbox_schedules SET run_started_at = now() - interval '1 hour' WHERE id = ${sch}`;
    await runSandboxSchedules(calls);
    expect(await row(sch)).toMatchObject({ run_handle: null, last_status: 'error' });
    expect((await row(sch)).last_error).toContain('stopped answering');
  });

  dbTest('deleting a schedule mid-run lets the run finish and still stops the sandbox it started', async () => {
    const id = await box('stopped');
    const sch = await dueSchedule(id);
    const { r, calls } = recorder();
    await runSandboxSchedules(calls);
    expect((await call('DELETE', `/${id}/schedules/${sch}`)).status).toBe(200);
    r.procs.set('p_1', { kind: 'exited', exitCode: 0, timedOut: false, startedAt: 5, exitedAt: 6 });
    expect(await runSandboxSchedules(calls)).toEqual({ settled: 1, started: 0 });
    expect(await row(sch)).toMatchObject({ run_handle: null, last_status: 'ok' });
    expect(r.stops).toEqual([id]);
  });

  dbTest('the real calls go through the public routes under the schedule\'s org', async () => {
    // A sandbox of another org is invisible to this org's schedule, exactly as to its caller.
    const otherOrg = await makeOrg(pg!);
    const foreign = await makeSandbox(pg!, { orgId: otherOrg, templateId, hostId }, { state: 'running' });
    const start = await loopbackCalls.start(orgId, foreign, ['true'], 1000);
    expect(start).toMatchObject({ ok: false });
    expect((start as any).reason).toStartWith('404 sandbox_not_found');
    expect(await loopbackCalls.status(orgId, foreign, 'p_1')).toMatchObject({ kind: 'gone' });
    // Its own sandbox, stopped and without resume, is not reachable for a status read.
    const own = await box('stopped');
    expect(await loopbackCalls.status(orgId, own, 'p_1')).toMatchObject({ kind: 'unreachable' });
    await pg!`DELETE FROM sandboxes WHERE id = ${foreign}`;
    await cleanupOrg(pg!, otherOrg);
  });

  dbTest('the runner claims nothing while the flag is off', async () => {
    const id = await box('stopped');
    await dueSchedule(id);
    await setConfig(K.SANDBOX_SCHEDULES, false, 'schedules.int');
    const { r, calls } = recorder();
    expect(await runSandboxSchedules(calls)).toEqual({ settled: 0, started: 0 });
    expect(r.starts).toEqual([]);
  });
});
