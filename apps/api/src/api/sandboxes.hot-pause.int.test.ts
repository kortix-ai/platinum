// A hot pause against a real database (hotPause.ts; the host side is hosts/host-agent hot_pause.go).
//
// For an org granted limits.org_overrides[org].hotPause, /pause asks the host to pause the VM in place
// for the window; the host's completion stops the row as every stop does (billing, capture token,
// memory_saved) but keeps the host's capacity booked, through the window and every capacity recompute,
// until the host reports the stop it ran when the window ended. A resume before that is a resident
// start that is never moved for capacity and books nothing more; /start of such a box takes the same
// way. A delete of one gives its room back. Without the grant, or with flags.hot_pause off, nothing
// changes.
//
// Run: cd apps/api && DATABASE_URL=... bun test ./src/api/sandboxes.hot-pause.int.test.ts

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute, oneTripCompletionCounts } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { K, __setConfigValueForTest } from '../config';
import { reconcileHostCapacity } from '../scheduler';
import { noteBoot } from '../bootOrgHint';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let hostAuth: any;
let seq = 0;

const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);

const userApp = new Hono<{ Variables: { auth: any } }>();
userApp.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
userApp.route('/v1/sandboxes', sandboxesRoute);

// A client's own request: server.ts marks every request it receives (clientRequest). userApp's requests carry
// no mark, as the control plane's in-process calls of these routes do not.
const clientApp = new Hono<{ Variables: { auth: any; clientRequest?: boolean } }>();
clientApp.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  c.set('clientRequest', true);
  await next();
});
clientApp.route('/v1/sandboxes', sandboxesRoute);

const asHost = () => { hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }; };
const complete = (body: any) => {
  asHost();
  return hostApp.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};
const ended = (sandboxId: string, body: any) => {
  asHost();
  return hostApp.request(`/${hostId}/sandboxes/${sandboxId}/hot-pause-ended`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

/** What the host answers a hot pause with (host-agent hotPauseCompletionResult). */
const HOT = (windowS: number) => ({ hotPause: { v: 1, windowS } });

const row = async (id: string) => ((await pg!`SELECT state, hot_paused_until, metadata, snap_capture_token
  FROM sandboxes WHERE id = ${id}`)[0] as any);
const hostRam = async () => Number(((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${hostId}`)[0] as any).ram_allocated_mb);
const holds = async () => (await pg!`SELECT ram_mb, at FROM host_recent_reservations WHERE host_id = ${hostId}`) as any[];

/** A running 1 vCPU / 512 MB box, booked on the host as a running box is. */
async function runningBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const n = seq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${720_000 + n}, internal_ip = ${`10.45.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, started_at = now() - interval '1 hour'
    WHERE id = ${sandboxId}`;
  await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated + 1, ram_allocated_mb = ram_allocated_mb + 512,
    disk_allocated_gb = disk_allocated_gb + 2 WHERE id = ${hostId}`;
  return sandboxId;
}

/** Play the host agent: claim the pending `op` of `sandboxId`, and its payload. */
async function claim(sandboxId: string, op: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [cmd] = await pg!`SELECT id, payload FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = ${op} AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      return { id: cmd.id as string, payload: cmd.payload as Record<string, unknown> };
    }
    await Bun.sleep(25);
  }
  throw new Error(`no ${op} was enqueued`);
}

/** /pause a running box; the host hot-pauses it for windowS (0: an ordinary stop). Returns the pause's answer. */
async function pause(sandboxId: string, windowS: number) {
  const resP = userApp.request(`/v1/sandboxes/${sandboxId}/pause?wait_for_state=stopped&wait_timeout_ms=5000`, { method: 'POST' });
  const cmd = await claim(sandboxId, 'sandbox.stop');
  const res = await complete({
    commandId: cmd.id, status: 'done', result: windowS ? HOT(windowS) : { memorySaved: true },
    sandboxStateUpdate: { sandboxId, state: 'stopped', snapCaptureToken: cmd.id },
  });
  expect(res.status).toBe(200);
  const answer = await resP;
  expect(answer.status).toBe(200);
  return { cmd, body: await answer.json() as any };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${orgId} WHERE id = ${templateId}`;
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET
    state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
    family = ${`hotpause-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
      'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${hostId}`;
  const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${orgId}` as any[]).map((r) => r.id);
  for (const id of ids) await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

beforeEach(async () => {
  if (!pg) return;
  __setConfigValueForTest(K.HOT_PAUSE, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { hotPause: 30 } });
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_recent_reservations WHERE host_id = ${hostId}`;
  await pg`UPDATE sandboxes SET deleted_at = now(), state = 'deleted' WHERE org_id = ${orgId} AND deleted_at IS NULL`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
                            last_heartbeat = now() WHERE id = ${hostId}`;
});

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.HOT_PAUSE, undefined);
});

describe('who gets a hot pause', () => {
  dbTest('a granted org\'s /pause asks the host for its window; /stop, a discard pause and other orgs never do', async () => {
    const a = await runningBox();
    const resA = userApp.request(`/v1/sandboxes/${a}/pause`, { method: 'POST' });
    expect((await claim(a, 'sandbox.stop')).payload).toMatchObject({ sandboxId: a, hotPauseSec: 30 });
    await resA;

    const b = await runningBox();
    await userApp.request(`/v1/sandboxes/${b}/stop`, { method: 'POST' });
    expect((await claim(b, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');

    const c = await runningBox();
    await userApp.request(`/v1/sandboxes/${c}/pause`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memory: 'discard' }),
    });
    const pc = (await claim(c, 'sandbox.stop')).payload;
    expect(pc).toMatchObject({ discardMemory: true });
    expect(pc).not.toHaveProperty('hotPauseSec');

    __setConfigValueForTest(K.HOT_PAUSE, false);
    const d = await runningBox();
    await userApp.request(`/v1/sandboxes/${d}/pause`, { method: 'POST' });
    expect((await claim(d, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');

    // The grant with the flag at its default (off): no hot pause either.
    __setConfigValueForTest(K.HOT_PAUSE, undefined);
    const f = await runningBox();
    await userApp.request(`/v1/sandboxes/${f}/pause`, { method: 'POST' });
    expect((await claim(f, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');

    __setConfigValueForTest(K.HOT_PAUSE, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    const e = await runningBox();
    await userApp.request(`/v1/sandboxes/${e}/pause`, { method: 'POST' });
    expect((await claim(e, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');
  });
});

describe('a /stop that pauses in place (hotPauseStop)', () => {
  dbTest('an org that opted its /stop in gets /pause\'s hot pause and answer; a discard stop never does', async () => {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { hotPause: 30, hotPauseStop: true } });
    const a = await runningBox();
    const resP = clientApp.request(`/v1/sandboxes/${a}/stop?wait_for_state=stopped&wait_timeout_ms=5000`, { method: 'POST' });
    const cmd = await claim(a, 'sandbox.stop');
    expect(cmd.payload).toMatchObject({ sandboxId: a, hotPauseSec: 30 });
    const t0 = Date.now();
    const done = await complete({
      commandId: cmd.id, status: 'done', result: HOT(30),
      sandboxStateUpdate: { sandboxId: a, state: 'stopped', snapCaptureToken: cmd.id },
    });
    expect(done.status).toBe(200);
    const answer = await resP;
    expect(answer.status).toBe(200);
    const body = await answer.json() as any;
    // An SDK's stop() that keeps memory reads memory_saved === false as "only the disk was saved": never that here.
    expect(body).toMatchObject({ id: a, state: 'stopped', memory_saved: null, memory_in_place: true });
    expect(Date.parse(body.hot_pause_until)).toBeGreaterThanOrEqual(t0 + 29_000);
    expect((await row(a)).hot_paused_until).not.toBeNull();

    const b = await runningBox();
    await clientApp.request(`/v1/sandboxes/${b}/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memory: 'discard' }),
    });
    const pb = (await claim(b, 'sandbox.stop')).payload;
    expect(pb).toMatchObject({ discardMemory: true });
    expect(pb).not.toHaveProperty('hotPauseSec');

    // The control plane's own /stop in process (a live memory fork's, a schedule's, an agent worker's: a new
    // request with no client mark, body '{}' as they send it): a full stop, opt-in or not.
    const e = await runningBox();
    await userApp.request(`/v1/sandboxes/${e}/stop?wait_for_state=stopped&wait_timeout_ms=1`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect((await claim(e, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');

    // The opt-in without the flag: a full stop.
    __setConfigValueForTest(K.HOT_PAUSE, false);
    const d = await runningBox();
    await clientApp.request(`/v1/sandboxes/${d}/stop`, { method: 'POST' });
    expect((await claim(d, 'sandbox.stop')).payload).not.toHaveProperty('hotPauseSec');
  });
});

describe('the hot pause and its end', () => {
  dbTest('the box stops for every client, its host stays booked through the recomputes, and the end gives it back', async () => {
    const id = await runningBox();
    expect(await hostRam()).toBe(512);
    const t0 = Date.now();
    const { cmd, body } = await pause(id, 30);
    // The public contract: a paused box IS a stopped one. What is true now: nothing is saved yet, the memory
    // is in the paused VM until the window ends.
    expect(body).toMatchObject({ id, state: 'stopped', memory_saved: null, memory_in_place: true });
    const until = Date.parse(body.hot_pause_until);
    expect(until).toBeGreaterThanOrEqual(t0 + 29_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 31_000);
    const r = await row(id);
    expect(r.state).toBe('stopped');
    expect(r.snap_capture_token).toBe(cmd.id);
    expect(r.metadata.last_stop).toBeUndefined();
    // Its RAM is still on the host: booked, and held through the recompute that drops every stopped box,
    // also long after the window while the host's stop of a large guest still runs (as if 5 minutes passed).
    expect(await hostRam()).toBe(512);
    expect((await holds()).map((h) => h.ram_mb)).toEqual([512]);
    await reconcileHostCapacity();
    expect(await hostRam()).toBe(512);
    await pg!`UPDATE host_recent_reservations SET at = at - interval '5 minutes' WHERE host_id = ${hostId}`;
    await reconcileHostCapacity();
    expect(await hostRam()).toBe(512);
    // GET: stopped, and the window's end.
    const got = await (await userApp.request(`/v1/sandboxes/${id}`)).json() as any;
    expect(got.state).toBe('stopped');
    expect(Date.parse(got.hotPausedUntil)).toBe(until);
    // exec answers as for any stopped box.
    const ex = await userApp.request(`/v1/sandboxes/${id}/exec`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cmd: 'true' }),
    });
    expect(ex.status).toBe(409);

    // The host ran the stop: a report under another capture changes nothing.
    expect(await (await ended(id, { captureToken: 'cmd_someone_else', memorySaved: false })).json()).toMatchObject({ ended: false });
    expect(await hostRam()).toBe(512);
    const res = await ended(id, { captureToken: cmd.id, memorySaved: false });
    expect(await res.json()).toMatchObject({ ok: true, ended: true, released: true });
    const after = await row(id);
    expect(after.state).toBe('stopped');
    expect(after.hot_paused_until).toBeNull();
    expect(after.metadata.last_stop).toMatchObject({ memory_saved: false, command_id: cmd.id });
    expect(await hostRam()).toBe(0);
    expect(await holds()).toEqual([]);
    const final = await (await userApp.request(`/v1/sandboxes/${id}`)).json() as any;
    expect(final.memory_saved).toBe(false);
    // Reported twice: given back once.
    expect(await (await ended(id, { captureToken: cmd.id, memorySaved: false })).json()).toMatchObject({ ended: false });
    expect(await hostRam()).toBe(0);
  });

  dbTest('an ordinary stop still gives its room back at once', async () => {
    const id = await runningBox();
    const { body } = await pause(id, 0);
    expect(body).toMatchObject({ state: 'stopped' });
    expect(body).not.toHaveProperty('hot_pause_until');
    expect((await row(id)).hot_paused_until).toBeNull();
    expect(await hostRam()).toBe(0);
    expect(await holds()).toEqual([]);
  });

  dbTest('the hold ends on its own when no report comes', async () => {
    const id = await runningBox();
    await pause(id, 30);
    // The window and the stop's grace are over (as if 46 s had passed).
    await pg!`UPDATE host_recent_reservations SET at = now() - interval '16 seconds' WHERE host_id = ${hostId}`;
    await reconcileHostCapacity();
    expect(await hostRam()).toBe(0);
  });

  dbTest('a report that comes after the hold ran out gives nothing back twice', async () => {
    const id = await runningBox();
    const { cmd } = await pause(id, 30);
    // The window and the stop's grace are over and a recompute took the hold back.
    await pg!`UPDATE host_recent_reservations SET at = now() - interval '16 seconds' WHERE host_id = ${hostId}`;
    await pg!`UPDATE sandboxes SET hot_paused_until = now() - interval '1300 seconds' WHERE id = ${id}`;
    await reconcileHostCapacity();
    expect(await hostRam()).toBe(0);
    // Another box lands on the host meanwhile.
    await runningBox();
    expect(await hostRam()).toBe(512);
    expect(await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json()).toMatchObject({ ended: true, released: false });
    expect(await hostRam()).toBe(512);
    expect((await row(id)).hot_paused_until).toBeNull();
  });

  dbTest('a delete after the hold ran out gives nothing back twice', async () => {
    const id = await runningBox();
    await pause(id, 30);
    await pg!`UPDATE sandboxes SET hot_paused_until = now() - interval '1300 seconds' WHERE id = ${id}`;
    await userApp.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
    expect((await claim(id, 'sandbox.delete')).payload).toMatchObject({ capacityFreed: true });
  });

  dbTest('a hot result for a stop that did not ask for one is an ordinary stop', async () => {
    const id = await runningBox();
    await pg!`UPDATE sandboxes SET state = 'stopping' WHERE id = ${id}`;
    const commandId = await makeHostCommand(pg!, { hostId, sandboxId: id }, { op: 'sandbox.stop', status: 'in_progress', maxAttempts: 1 });
    await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId: id })}, picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
    const res = await complete({ commandId, status: 'done', result: HOT(30),
      sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: commandId } });
    expect(res.status).toBe(200);
    expect((await row(id)).hot_paused_until).toBeNull();
    expect(await hostRam()).toBe(0);
    expect(await holds()).toEqual([]);
  });

  dbTest('a host report needs the pause\'s own capture token', async () => {
    const id = await runningBox();
    await pause(id, 30);
    const res = await ended(id, { memorySaved: true });
    expect(res.status).toBe(400);
  });
});

describe('the resume', () => {
  dbTest('a resume inside the window stays on the host, even a full one, books nothing more, and is hot', async () => {
    const id = await runningBox();
    const { cmd } = await pause(id, 30);
    // The host is full by its counters: an ordinary resume would be moved off it.
    await pg!`UPDATE hosts SET ram_allocated_mb = ram_total_mb WHERE id = ${hostId}`;
    const resP = userApp.request(`/v1/sandboxes/${id}/resume?wait_for_state=running&wait_timeout_ms=5000`, { method: 'POST' });
    const start = await claim(id, 'sandbox.start');
    expect(((await pg!`SELECT host_id FROM host_commands WHERE id = ${start.id}`)[0] as any).host_id).toBe(hostId);
    expect(await hostRam()).toBe(262144); // nothing booked by the resume
    await complete({
      commandId: start.id, status: 'done', result: { restore: 'memory', ramRestored: true, hotPause: true },
      sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.45.99.1' },
    });
    const res = await resP;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, state: 'running', restore: 'memory', ram_restored: true, hot_resume: true });
    const r = await row(id);
    expect(r.hot_paused_until).toBeNull();
    expect(r.metadata.last_start).toMatchObject({ restore: 'memory', hot: true });
    expect(await holds()).toEqual([]); // the running box has the booking; the hold is gone
    // A late end report of that pause finds a running box: nothing is given back.
    expect(await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json()).toMatchObject({ ended: false });
    expect(await hostRam()).toBe(262144);
  });

  dbTest('/start of a hot-paused box goes the resume way: no booking on top of the one it holds', async () => {
    const id = await runningBox();
    await pause(id, 30);
    expect(await hostRam()).toBe(512);
    const resP = userApp.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    const start = await claim(id, 'sandbox.start');
    expect(((await pg!`SELECT host_id FROM host_commands WHERE id = ${start.id}`)[0] as any).host_id).toBe(hostId);
    expect((await resP).status).toBeLessThan(300);
    expect(await hostRam()).toBe(512);
  });

  dbTest('a resume after the host ended the pause is an ordinary resume, not hot', async () => {
    const id = await runningBox();
    const { cmd } = await pause(id, 30);
    await ended(id, { captureToken: cmd.id, memorySaved: true });
    const resP = userApp.request(`/v1/sandboxes/${id}/resume?wait_for_state=running&wait_timeout_ms=5000`, { method: 'POST' });
    const start = await claim(id, 'sandbox.start');
    await complete({
      commandId: start.id, status: 'done', result: { restore: 'memory', ramRestored: true },
      sandboxStateUpdate: { sandboxId: id, state: 'running', internalIp: '10.45.99.2' },
    });
    const body = await (await resP).json() as any;
    expect(body).toMatchObject({ state: 'running', restore: 'memory' });
    expect(body).not.toHaveProperty('hot_resume');
  });
});

describe('the delete', () => {
  dbTest('a delete of a hot-paused box gives its room back', async () => {
    const id = await runningBox();
    await pause(id, 30);
    const res = await userApp.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
    expect(res.status).toBeLessThan(300);
    const del = await claim(id, 'sandbox.delete');
    expect(del.payload).not.toHaveProperty('capacityFreed');
    await complete({ commandId: del.id, status: 'done', sandboxStateUpdate: { sandboxId: id, state: 'deleted' } });
    expect(await hostRam()).toBe(0);
    expect(await holds()).toEqual([]);
  });

  dbTest('a delete of an ordinary stopped box gives nothing back twice', async () => {
    const id = await runningBox();
    await pause(id, 0);
    await userApp.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
    const del = await claim(id, 'sandbox.delete');
    expect(del.payload).toMatchObject({ capacityFreed: true });
  });
});

describe('the fixes after the first review', () => {
  dbTest('an end report that overtakes the pause\'s own completion is answered pending, and ends it once that lands', async () => {
    const id = await runningBox();
    const resP = userApp.request(`/v1/sandboxes/${id}/pause?wait_for_state=stopped&wait_timeout_ms=5000`, { method: 'POST' });
    const cmd = await claim(id, 'sandbox.stop');
    // The host's window ran out and its stop ran; its completion of the pause has not landed yet.
    expect(await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json()).toMatchObject({ ok: true, ended: false, pending: true });
    await complete({ commandId: cmd.id, status: 'done', result: HOT(30), sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: cmd.id } });
    expect((await resP).status).toBe(200);
    expect((await row(id)).hot_paused_until).not.toBeNull();
    // Sent again: it ends the pause now.
    expect(await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json()).toMatchObject({ ended: true, released: true });
    expect((await row(id)).hot_paused_until).toBeNull();
    expect(await hostRam()).toBe(0);
    // A report for a pause that is over (or never was) is final, not pending.
    const r = await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json() as any;
    expect(r).toMatchObject({ ended: false });
    expect(r.pending).toBeUndefined();
  });

  dbTest('a start that comes back with its hot pause kept leaves the box stopped and hot: mark, hold and room stay', async () => {
    const id = await runningBox();
    await pause(id, 30);
    const resP = userApp.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
    const start = await claim(id, 'sandbox.start');
    await resP;
    const msg = 'the sandbox\'s hot pause could not be stopped now (its stop rolled back); it is paused in place again with its memory, try again';
    const res = await complete({
      commandId: start.id, status: 'failed', errorMessage: msg, result: { hotPauseKept: true },
      sandboxStateUpdate: { sandboxId: id, state: 'stopped', errorMessage: msg },
    });
    expect(res.status).toBe(200);
    const r = await row(id);
    expect(r.state).toBe('stopped');
    expect(r.hot_paused_until).not.toBeNull();
    expect((await holds()).map((h) => h.ram_mb)).toEqual([512]);
    expect(await hostRam()).toBe(512);
  });

  dbTest('a start that lands through the one-trip completion after the host\'s stop drops the hold too', async () => {
    const id = await runningBox();
    await pause(id, 30);
    expect(await holds()).toHaveLength(1);
    __setConfigValueForTest(K.COMPLETE_PIPELINED, true);
    try {
      const resP = userApp.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
      const start = await claim(id, 'sandbox.start');
      await resP;
      noteBoot(id, orgId, start.id);
      const before = oneTripCompletionCounts.committed;
      // The host had stopped it (the window ran out; its end report is still on its way): an ordinary restore.
      const res = await complete({
        commandId: start.id, status: 'done', result: { restore: 'memory', ramRestored: true },
        sandboxStateUpdate: { sandboxId: id, state: 'running' },
      });
      expect(res.status).toBe(200);
      expect(oneTripCompletionCounts.committed).toBe(before + 1);
      expect((await row(id)).state).toBe('running');
      expect((await row(id)).hot_paused_until).toBeNull();
      expect(await holds()).toEqual([]);
    } finally {
      __setConfigValueForTest(K.COMPLETE_PIPELINED, undefined);
    }
  });

  dbTest('/resume decides on the mark its claim reads: an end report that landed first has the room checked', async () => {
    const id = await runningBox();
    await pause(id, 30);
    // The end report lands between /resume's load and its claim: the mark is gone and the room given back by
    // the time the claim locks the row (a trigger stands in for that commit). The host is full meanwhile.
    await pg!.unsafe(`CREATE OR REPLACE FUNCTION pg_temp_hp_clear() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.state = 'stopped' AND NEW.state = 'starting' THEN NEW.hot_paused_until := NULL; END IF; RETURN NEW; END $$`);
    await pg!.unsafe(`CREATE TRIGGER hp_clear_${process.pid} BEFORE UPDATE ON sandboxes FOR EACH ROW WHEN (NEW.id = '${id}') EXECUTE FUNCTION pg_temp_hp_clear()`);
    try {
      await pg!`UPDATE hosts SET ram_allocated_mb = ram_total_mb WHERE id = ${hostId}`;
      const res = await userApp.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
      const starts = await pg!`SELECT host_id FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.start'` as any[];
      // Not resumed onto the full host as if its room were still booked.
      expect(starts.filter((s) => s.host_id === hostId)).toEqual([]);
      expect(res.status).not.toBe(200);
    } finally {
      await pg!.unsafe(`DROP TRIGGER IF EXISTS hp_clear_${process.pid} ON sandboxes`);
      await pg!.unsafe(`DROP FUNCTION IF EXISTS pg_temp_hp_clear()`);
    }
  });

  dbTest('a resize of a hot-paused box that comes back with its hot pause kept is reverted, stopped and still hot', async () => {
    const id = await runningBox();
    await pause(id, 30);
    expect(await hostRam()).toBe(512);
    const rz = await userApp.request(`/v1/sandboxes/${id}/resize`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cpu: 2, ram_mb: 1024 }),
    });
    expect(rz.status).toBeLessThan(300);
    const cmd = await claim(id, 'sandbox.resize_boot');
    expect(await hostRam()).toBe(512 + 1024); // the resize booked its new size
    const msg = 'the sandbox\'s hot pause could not be stopped now (its stop rolled back); it is paused in place again with its memory, try again';
    expect((await complete({
      commandId: cmd.id, status: 'failed', errorMessage: msg, result: { hotPauseKept: true },
      sandboxStateUpdate: { sandboxId: id, state: 'stopped', errorMessage: msg },
    })).status).toBe(200);
    const r = (await pg!`SELECT state, cpu, ram_mb, hot_paused_until, metadata FROM sandboxes WHERE id = ${id}`)[0] as any;
    expect(r.state).toBe('stopped');
    expect([r.cpu, r.ram_mb]).toEqual([1, 512]); // the paused VM's size
    expect(r.hot_paused_until).not.toBeNull();
    expect(r.metadata.resize_prev).toBeUndefined();
    expect((await holds()).map((h) => h.ram_mb)).toEqual([512]);
    expect(await hostRam()).toBe(512); // the resize's booking went, the paused VM's stayed
  });

  dbTest('a pause completion that lands after the control plane timed its stop out marks nothing hot', async () => {
    const id = await runningBox();
    const resP = userApp.request(`/v1/sandboxes/${id}/pause?wait_for_state=stopped&wait_timeout_ms=3000`, { method: 'POST' });
    const cmd = await claim(id, 'sandbox.stop');
    // The reaper timed the stop out; the host's end report is answered for good meanwhile.
    await pg!`UPDATE host_commands SET status = 'failed', finished_at = now() WHERE id = ${cmd.id}`;
    const fin = await (await ended(id, { captureToken: cmd.id, memorySaved: true })).json() as any;
    expect(fin.pending).toBeUndefined();
    await complete({ commandId: cmd.id, status: 'done', result: HOT(30), sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: cmd.id } });
    await resP;
    const r = await row(id);
    expect(r.state).toBe('stopped');
    expect(r.hot_paused_until).toBeNull();
    expect(await holds()).toEqual([]);
  });
});
