// flags.hot_resume_fast (per org: hotResumeFast): a client's resume of a hot-paused box (hotPause.ts) takes
// /start's fast path (prepareHotResidentTerminal) instead of going back to /resume's own handler, booking nothing
// (the pause still holds the box's room). scripts/cp-roundtrips.ts resume_hot: 14 sequential database round trips
// before the host is asked + 6 in its report on the old way.
//
// What a caller, the host and the books see must not change but the time: each case runs on twin fixtures with
// the setting off (the old way) and on, and the answers, commands, rows, capacity and holds must be equal:
//   - the resume, its command, its hot report (mark cleared, hold gone, the room booked once), its audit row;
//   - a /start of a hot-paused box (served as its resume, as it always was);
//   - the window ending before the claim (the room given back: an ordinary resume), after it (the start takes
//     the booking over), the VM lost to a host crash (a disk-only start), the host itself gone (its own way);
//   - the org pool refusing it (the claim given back, the box still hot);
//   - the control plane's own in-process resume (no client mark) and a host key: never the fast path.
//
// Run: cd apps/api && DATABASE_URL=... NODE_ENV=test bun test ./src/api/sandboxes.hot-resume-fast.int.test.ts

import { afterAll, afterEach, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { hostsRoute, oneTripCompletionCounts } from './hosts';
import { reconcileHostCapacity } from '../scheduler';
import { hotResumeFastCounts, sandboxesRoute } from './sandboxes';
import { K, __setConfigValueForTest } from '../config';
import { flushAudit } from '../audit';
import { prefetchSandboxStartOpening } from '../sandboxStartOpening';
import { __peekBoot, __resetBootOrgHints } from '../bootOrgHint';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];
let seq = 0;

// As server.ts mounts the route for an API key: auth (whose org-key branch sends the start opening), the client
// mark (server.ts clientRequest), then the route. `client: false` is the control plane's own in-process call.
let as: 'key' | 'host' = 'key';
let client = true;
let hostAuthId = '';
let between: ((id: string) => Promise<void>) | null = null;
const app = new Hono<{ Variables: { auth: any; clientRequest?: boolean } }>();
app.use('*', async (c, next) => {
  if (as === 'host') {
    c.set('auth', { role: 'host', hostId: hostAuthId, orgId: 'org_admin', apiKeyId: 'k_host', scopes: ['host:*'] });
  } else {
    c.set('auth', { role: 'org', orgId: ORG, orgRole: 'owner', apiKeyId: 'k_test', userId: null, scopes: ['*'] });
    prefetchSandboxStartOpening(c.req.raw, ORG);
  }
  if (client) c.set('clientRequest', true);
  if (between) await between(c.req.path.split('/')[3]!);
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
app.onError((e, c) => c.json({ error: String(e) }, 500));

let hostAuth: any;
const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);
const asHost = (hostId: string) => { hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] }; };
const complete = (hostId: string, body: any) => {
  asHost(hostId);
  return hostApp.request(`/${hostId}/commands/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};
const ended = (hostId: string, sandboxId: string, body: any) => {
  asHost(hostId);
  return hostApp.request(`/${hostId}/sandboxes/${sandboxId}/hot-pause-ended`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
};

/** The org's settings; `fast` is the setting under test. */
function settings(fast: boolean, extra: Record<string, unknown> = {}) {
  __setConfigValueForTest(K.HOT_PAUSE, true);
  __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { hotPause: 30, resumeViaStart: true, completePipelined: true, hotResumeFast: fast, ...extra } });
}

async function readyHost(o: { heartbeatAgoS?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`UPDATE hosts SET state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`hrf-${process.pid}-${seq++}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${`198.51.100.${(hostIds.length % 200) + 20}`},
      last_heartbeat = now() - make_interval(secs => ${o.heartbeatAgoS ?? 0}),
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${id}`;
  return id;
}

/** A running 1 vCPU / 512 MB box on `hostId`, booked there as a running box is. */
async function runningBox(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'running' });
  sbxIds.push(id);
  const n = seq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${730_000 + n}, internal_ip = ${`10.47.${Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc', started_at = now() - interval '1 hour' WHERE id = ${id}`;
  await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated + 1, ram_allocated_mb = ram_allocated_mb + 512,
    disk_allocated_gb = disk_allocated_gb + 2 WHERE id = ${hostId}`;
  return id;
}

/** Play the host agent: claim the pending `op` of `sandboxId`. */
async function claim(sandboxId: string, op: string) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [cmd] = await pg!`SELECT id, payload FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = ${op} AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      return { id: cmd.id as string, payload: cmd.payload as Record<string, unknown> };
    }
    await Bun.sleep(25);
  }
  throw new Error(`no ${op} was enqueued`);
}

/** A hot pause of a running box, as the host answers it (host-agent hotPauseCompletionResult). */
async function hotPaused(hostId: string): Promise<{ id: string; capture: string }> {
  const id = await runningBox(hostId);
  const resP = app.request(`/v1/sandboxes/${id}/pause?wait_for_state=stopped&wait_timeout_ms=5000`, { method: 'POST' });
  const cmd = await claim(id, 'sandbox.stop');
  expect(cmd.payload).toMatchObject({ hotPauseSec: 30 });
  const res = await complete(hostId, { commandId: cmd.id, status: 'done', result: { hotPause: { v: 1, windowS: 30 } },
    sandboxStateUpdate: { sandboxId: id, state: 'stopped', snapCaptureToken: cmd.id } });
  expect(res.status).toBe(200);
  expect((await resP).status).toBe(200);
  return { id, capture: cmd.id };
}

const resume = async (id: string, path: 'resume' | 'start' = 'resume'): Promise<{ status: number; body: any }> => {
  const res = await app.request(`/v1/sandboxes/${id}/${path}`, { method: 'POST' });
  return { status: res.status, body: await res.json() as any };
};
const alloc = async (hostId: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${hostId}`)[0] as any;
const holds = async (hostId: string) =>
  (await pg!`SELECT sandbox_id = ANY(${sbxIds}) AS ours, ram_mb FROM host_recent_reservations WHERE host_id = ${hostId}`) as any[];
const rowOf = async (id: string) => (await pg!`SELECT state, hot_paused_until IS NOT NULL AS hot,
  billable_since IS NOT NULL AS billing, ((metadata->'last_start') - 'at'::text) - 'command_id'::text AS last_start FROM sandboxes WHERE id = ${id}`)[0] as any;
const starts = async (id: string, hostId: string) => (await pg!`SELECT op, host_id, payload FROM host_commands
  WHERE sandbox_id = ${id} AND op = 'sandbox.start' ORDER BY created_at`).map((x: any) => ({
  op: x.op, host: x.host_id === hostId, sandboxId: x.payload?.sandboxId === id, orgId: x.payload?.orgId === ORG,
  runtime: x.payload?.runtime, snapRefs: !!x.payload?.snapRefs, hotPauseSec: x.payload?.hotPauseSec ?? null,
}));
const audits = async (id: string) => {
  await flushAudit();
  return (await pg!`SELECT action FROM audit_events WHERE resource_id = ${id} AND action LIKE 'sandbox.%' ORDER BY created_at`).map((r: any) => r.action);
};
/** What the fast path did during `fn` (hotResumeFastCounts), as the counters it moved. */
async function fastWay<R>(fn: () => Promise<R>): Promise<{ result: R; way: Record<string, number> }> {
  const before = { ...hotResumeFastCounts };
  const result = await fn();
  const way = Object.fromEntries(Object.entries(hotResumeFastCounts).filter(([k, v]) => v !== (before as any)[k])
    .map(([k, v]) => [k, v - (before as any)[k]]));
  return { result, way };
}
const answer = (r: { status: number; body: any }, id: string, hostId: string) =>
  ({ status: r.status, body: { ...r.body, id: r.body.id === id, ...(r.body.host_id !== undefined ? { host_id: r.body.host_id === hostId } : {}) } });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { state: 'ready' });
  await pg`UPDATE templates SET org_id = ${ORG} WHERE id = ${TPL}`;
  // The host's end report of a pause landing right after a claim took the box (hotPause.ts endHotPause on a box
  // already starting: the mark cleared, the hold taken away, nothing given back), in the claim's own transaction,
  // for the boxes listed in hrf_end_after_claim. The claim's answer (RETURNING) is the row it wrote.
  await pg.unsafe(`CREATE TABLE IF NOT EXISTS hrf_end_after_claim (id text PRIMARY KEY)`);
  await pg.unsafe(`CREATE OR REPLACE FUNCTION hrf_end_after_claim() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF OLD.state = 'stopped' AND NEW.state = 'starting' AND OLD.hot_paused_until IS NOT NULL
         AND EXISTS (SELECT 1 FROM hrf_end_after_claim WHERE id = NEW.id) THEN
        UPDATE sandboxes SET hot_paused_until = NULL WHERE id = NEW.id;
        DELETE FROM host_recent_reservations WHERE sandbox_id = NEW.id;
      END IF;
      RETURN NULL;
    END $f$`);
  await pg.unsafe(`DROP TRIGGER IF EXISTS hrf_end_after_claim ON sandboxes`);
  await pg.unsafe(`CREATE TRIGGER hrf_end_after_claim AFTER UPDATE OF state ON sandboxes FOR EACH ROW EXECUTE FUNCTION hrf_end_after_claim()`);
});

afterEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  __setConfigValueForTest(K.HOT_PAUSE, undefined);
  __setConfigValueForTest(K.HOT_RESUME_FAST, undefined);
  as = 'key'; client = true; between = null;
  __resetBootOrgHints();
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe(`DROP TRIGGER IF EXISTS hrf_end_after_claim ON sandboxes`).catch(() => {});
  await pg.unsafe(`DROP FUNCTION IF EXISTS hrf_end_after_claim()`).catch(() => {});
  await pg.unsafe(`DROP TABLE IF EXISTS hrf_end_after_claim`).catch(() => {});
  await pg`DELETE FROM audit_events WHERE resource_id = ANY(${sbxIds})`.catch(() => {});
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
    await pg`DELETE FROM host_recent_reservations WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('a hot-paused box\'s resume: the fast path, the same outcome', () => {
  dbTest('the same answer, command, rows, capacity, hold and audit, in 2 round trips before the host instead of 14, and a 1-trip report', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      expect(await alloc(host)).toEqual({ cpu: 1, ram: 512, disk: 2 }); // the pause holds the room
      const { result: { result, rt }, way } = await fastWay(() => roundTrips(() => resume(id)));
      expect(way).toEqual(on ? { published: 1 } : {});
      const afterResume = { answer: answer(result, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host), starts: await starts(id, host) };
      // The host resumes the paused VM in place and says so.
      const start = await claim(id, 'sandbox.start');
      const before = oneTripCompletionCounts.committed;
      const { result: done, rt: doneRt } = await roundTrips(async () => complete(host, { commandId: start.id, status: 'done',
        result: { restore: 'memory', ramRestored: true, hotPause: true },
        sandboxStateUpdate: { sandboxId: id, state: 'running' } }));
      expect(done.status).toBe(200);
      out[String(on)] = {
        afterResume,
        afterReport: { row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) },
        audits: await audits(id),
        rt, doneRt, oneTrip: oneTripCompletionCounts.committed - before,
      };
    }
    const { rt: rtOff, doneRt: doneOff, oneTrip: oneOff, ...off } = out.false;
    const { rt: rtOn, doneRt: doneOn, oneTrip: oneOn, ...on } = out.true;
    expect(off).toEqual({
      afterResume: {
        answer: { status: 200, body: { id: true, state: 'starting', host_id: true } },
        row: { state: 'starting', hot: true, billing: false, last_start: null }, // the claim restarts the billable clock: it runs again at the report,
        alloc: { cpu: 1, ram: 512, disk: 2 }, // nothing booked on top of the pause's room
        holds: [{ ours: true, ram_mb: 512 }],
        starts: [{ op: 'sandbox.start', host: true, sandboxId: true, orgId: true, runtime: 'microvm', snapRefs: false, hotPauseSec: null }],
      },
      afterReport: {
        row: { state: 'running', hot: false, billing: true, last_start: expect.objectContaining({ restore: 'memory', hot: true }) },
        alloc: { cpu: 1, ram: 512, disk: 2 }, // the running box has the booking, once
        holds: [],
      },
      audits: ['sandbox.pause', 'sandbox.resume'],
    });
    expect(on).toEqual(off);
    // The old way: /start's handler hands the box back to /resume's own (14), whose report the ordinary path takes.
    expect(rtOff).toBeGreaterThanOrEqual(10);
    expect(rtOn).toBeLessThanOrEqual(3);
    expect(oneOff).toBe(0);
    expect(oneOn).toBe(1);
    expect(doneOn).toBeLessThan(doneOff);
  });

  dbTest('/start of a hot-paused box: the same answer, command, capacity and sandbox.resume audit row as before', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      const r = await resume(id, 'start');
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host),
        starts: await starts(id, host), audits: await audits(id), hot: __peekBoot(id)?.hot === true };
    }
    expect(out.false).toMatchObject({ answer: { status: 200, body: { state: 'starting' } }, alloc: { cpu: 1, ram: 512, disk: 2 },
      audits: ['sandbox.pause', 'sandbox.resume'], hot: false });
    const { hot: hotOn, ...on } = out.true;
    const { hot: _h, ...off } = out.false;
    expect(on).toEqual(off);
    expect(hotOn).toBe(true); // it went out the fast way, noted for its one-trip report
  });

  dbTest('a full host keeps its hot-paused box: no move, no booking, as before', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      await pg!`UPDATE hosts SET ram_allocated_mb = ram_total_mb WHERE id = ${host}`;
      const { result: r, way } = await fastWay(() => resume(id));
      out[String(on)] = { answer: answer(r, id, host), starts: await starts(id, host), alloc: await alloc(host) };
      expect(way).toEqual(on ? { published: 1 } : {});
    }
    expect(out.false).toMatchObject({ answer: { status: 200, body: { state: 'starting', host_id: true } }, alloc: { ram: 262144 } });
    expect(out.true).toEqual(out.false);
  });

  dbTest('its start loses a lock race (its pause\'s end report, a short transaction): it waits for it and goes out', async () => {
    settings(true);
    const host = await readyHost();
    const { id } = await hotPaused(host);
    // Another transaction holds the row for 300 ms: the claim (no key change) passes, the publication's NOWAIT
    // lock does not, and its one retry waits for the lock instead of giving the claim back.
    let locked!: () => void;
    const taken = new Promise<void>((r) => { locked = r; });
    const holder = pg!.begin(async (tx) => {
      await tx`SELECT 1 FROM sandboxes WHERE id = ${id} FOR KEY SHARE`;
      locked();
      await Bun.sleep(300);
    });
    await taken;
    const { result: r, way } = await fastWay(() => resume(id));
    await holder;
    expect(way).toEqual({ published: 1 });
    expect(r).toMatchObject({ status: 200, body: { state: 'starting' } });
    expect(await alloc(host)).toEqual({ cpu: 1, ram: 512, disk: 2 });
  });
});

describe('the window ending, a crash, the host gone', () => {
  dbTest('the window ends before the claim (its room given back): an ordinary resume, as before', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id, capture } = await hotPaused(host);
      // The end report lands after the request's opening read the box hot, before the handler claims it.
      between = async () => { await Bun.sleep(40); expect((await (await ended(host, id, { captureToken: capture, memorySaved: true })).json())).toMatchObject({ ended: true, released: true }); };
      const { result: r, way } = await fastWay(() => resume(id));
      between = null;
      // The opening read it hot; its claim, still asking for a hot box, took nothing.
      expect(way).toEqual(on ? { notClaimed: 1 } : {});
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host), starts: await starts(id, host) };
    }
    expect(out.false).toMatchObject({ answer: { status: 200, body: { state: 'starting' } }, row: { hot: false },
      alloc: { cpu: 0, ram: 0, disk: 0 }, holds: [] });
    expect(out.true).toEqual(out.false);
  });

  dbTest('the window ends after the claim: the start takes the booking over, counted once', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id, capture } = await hotPaused(host);
      expect((await resume(id)).status).toBe(200);
      const start = await claim(id, 'sandbox.start');
      // The host's window ran out: it ran the pause's stop and reports it, with the box already starting.
      expect(await (await ended(host, id, { captureToken: capture, memorySaved: true })).json()).toMatchObject({ ended: true, released: false });
      // Then it restores what that stop saved.
      expect((await complete(host, { commandId: start.id, status: 'done', result: { restore: 'memory', ramRestored: true },
        sandboxStateUpdate: { sandboxId: id, state: 'running' } })).status).toBe(200);
      out[String(on)] = { row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) };
    }
    expect(out.false).toEqual({ row: { state: 'running', hot: false, billing: true,
      last_start: expect.objectContaining({ restore: 'memory' }) }, alloc: { cpu: 1, ram: 512, disk: 2 }, holds: [] });
    expect(out.true).toEqual(out.false);
    expect(out.true.row.last_start.hot).toBeUndefined();
  });

  dbTest('the window ends right after the claim, before its start goes out: the start goes out in place, counted once', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      await pg!`INSERT INTO hrf_end_after_claim (id) VALUES (${id})`;
      const { result: r, way } = await fastWay(() => resume(id));
      expect(way).toEqual(on ? { published: 1 } : {});
      const afterResume = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host), starts: await starts(id, host) };
      const start = await claim(id, 'sandbox.start');
      expect((await complete(host, { commandId: start.id, status: 'done', result: { restore: 'memory', ramRestored: true },
        sandboxStateUpdate: { sandboxId: id, state: 'running' } })).status).toBe(200);
      out[String(on)] = { afterResume, row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) };
    }
    expect(out.false).toMatchObject({ afterResume: { answer: { status: 200, body: { state: 'starting' } }, row: { hot: false },
      alloc: { cpu: 1, ram: 512, disk: 2 }, holds: [] }, row: { state: 'running', hot: false }, alloc: { cpu: 1, ram: 512, disk: 2 }, holds: [] });
    expect(out.true).toEqual(out.false);
  });

  dbTest('the window ends right after the claim and its start then cannot go out: the claim goes back with the room', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on, { maxTotalCpu: 1, maxTotalRamMb: 1024, maxTotalDiskGb: 100 });
      const host = await readyHost();
      const { id } = await hotPaused(host);
      const other = await runningBox(host); // the org's one vCPU is in use
      await pg!`INSERT INTO hrf_end_after_claim (id) VALUES (${id})`;
      const { result: r, way } = await fastWay(() => resume(id));
      expect(way).toEqual(on ? { notPublished: 1 } : {});
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) };
      await reconcileHostCapacity();
      out[String(on)].recomputed = await alloc(host);
      await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${other}`;
    }
    // Before: the box goes back to stopped, its mark gone, still counted on its host until the next recompute.
    expect(out.false).toMatchObject({ answer: { status: 429 }, row: { state: 'stopped', hot: false },
      alloc: { cpu: 2, ram: 1024, disk: 4 }, holds: [], recomputed: { cpu: 1, ram: 512, disk: 2 } });
    // Now its room goes back with the claim, at once: what the recompute does later before.
    const { alloc: allocOn, ...on } = out.true;
    const { alloc: _allocOff, ...off } = out.false;
    expect(on).toEqual(off);
    expect(allocOn).toEqual({ cpu: 1, ram: 512, disk: 2 });
  });

  dbTest('a real end report racing a claim whose start is held off: under 2 s it goes out as before; past it the room goes back once', async () => {
    // The host's own end report (its own transaction and row lock), landing once the claim committed, while another
    // transaction holds the row (KEY SHARE: the claim passes, the publication's lock does not) for holdMs.
    const run = async (on: boolean, holdMs: number) => {
      settings(on);
      const host = await readyHost();
      const { id, capture } = await hotPaused(host);
      let release!: () => void, lockedNow!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const locked = new Promise<void>((r) => { lockedNow = r; });
      const holder = pg!.begin(async (tx) => { await tx`SELECT 1 FROM sandboxes WHERE id = ${id} FOR KEY SHARE`; lockedNow(); await held; });
      await locked;
      const { result: r, way } = await fastWay(async () => {
        const resP = resume(id);
        let endedBody: any = null;
        for (let i = 0; i < 1000 && !endedBody; i++) {
          if ((await rowOf(id)).state === 'starting') endedBody = await (await ended(host, id, { captureToken: capture, memorySaved: true })).json();
          else await Bun.sleep(2);
        }
        expect(endedBody).toMatchObject({ ended: true, released: false }); // the box was starting: nothing given back
        await Bun.sleep(holdMs);
        release();
        await holder;
        return resP;
      });
      return { way, answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) };
    };
    const short = { off: await run(false, 250), on: await run(true, 250) };
    expect(short.on.way).toEqual({ published: 1 });
    const { way: _w1, ...shortOff } = short.off;
    const { way: _w2, ...shortOn } = short.on;
    expect(shortOff).toMatchObject({ answer: { status: 200, body: { state: 'starting' } }, alloc: { cpu: 1, ram: 512, disk: 2 }, holds: [] });
    expect(shortOn).toEqual(shortOff);
    // Past the 2 s wait: the claim goes back with the room (once), and /resume's own handler resumes the box, no
    // longer hot, in place, booking nothing: the state the old way reaches when the report lands before its claim.
    const long = await run(true, 2600);
    expect(long.way).toEqual({ notPublished: 1 });
    expect(long).toMatchObject({ answer: { status: 200, body: { state: 'starting' } }, row: { hot: false }, alloc: { cpu: 0, ram: 0, disk: 0 }, holds: [] });
  }, 30_000);

  dbTest('the VM lost to a host crash inside the window: a disk-only start, counted once', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      expect((await resume(id)).status).toBe(200);
      const start = await claim(id, 'sandbox.start');
      expect((await complete(host, { commandId: start.id, status: 'done', result: { restore: 'disk_only', ramRestored: false },
        sandboxStateUpdate: { sandboxId: id, state: 'running' } })).status).toBe(200);
      out[String(on)] = { row: await rowOf(id), alloc: await alloc(host), holds: await holds(host) };
    }
    expect(out.false).toMatchObject({ row: { state: 'running', hot: false, last_start: { restore: 'disk_only' } }, alloc: { cpu: 1, ram: 512, disk: 2 }, holds: [] });
    expect(out.true).toEqual(out.false);
  });

  dbTest('its host unheard from for a minute: /resume\'s own way, the same answer and commands', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      await pg!`UPDATE hosts SET last_heartbeat = now() - interval '60 seconds' WHERE id = ${host}`;
      const { result: r, way } = await fastWay(() => resume(id));
      expect(way).toEqual(on ? { notHere: 1 } : {});
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host),
        cmds: (await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id} ORDER BY created_at`).map((x: any) => x.op) };
    }
    expect(out.false.cmds).not.toContain('sandbox.start');
    expect(out.true).toEqual(out.false);
  });

  dbTest('the org pool refuses it: the claim goes back, the box stays hot and held, the same refusal', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on, { maxTotalCpu: 1, maxTotalRamMb: 1024, maxTotalDiskGb: 100 });
      const host = await readyHost();
      const { id } = await hotPaused(host);
      const other = await runningBox(host); // the org's one vCPU is in use
      const { result: r, way } = await fastWay(() => resume(id));
      // Claimed, refused at its publication, the claim given back.
      expect(way).toEqual(on ? { notPublished: 1 } : {});
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host),
        holds: (await holds(host)).length, starts: await starts(id, host) };
      await pg!`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${other}`;
    }
    expect(out.false).toMatchObject({ answer: { status: 429 }, row: { state: 'stopped', hot: true }, holds: 1, starts: [] });
    expect(out.true).toEqual(out.false);
  });
});

describe('who never takes it', () => {
  dbTest('a browser (its claim restarts its lifetime clock): /resume\'s own way before any claim, the same outcome', async () => {
    const out: Record<string, any> = {};
    for (const on of [false, true]) {
      settings(on);
      const host = await readyHost();
      const { id } = await hotPaused(host);
      await pg!`UPDATE sandboxes SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('browser_lifetime',
        jsonb_build_object('started_ms', 1)) WHERE id = ${id}`;
      const { result: r, way } = await fastWay(() => resume(id));
      expect(way).toEqual(on ? { noTerminal: 1 } : {});
      out[String(on)] = { answer: answer(r, id, host), row: await rowOf(id), alloc: await alloc(host), holds: await holds(host), starts: await starts(id, host) };
    }
    expect(out.false).toMatchObject({ answer: { status: 200, body: { state: 'starting' } }, alloc: { cpu: 1, ram: 512, disk: 2 } });
    expect(out.true).toEqual(out.false);
  });

  dbTest('the control plane\'s own in-process resume (no client mark) and a host key: the old way', async () => {
    settings(true);
    const host = await readyHost();
    const { id } = await hotPaused(host);
    client = false;
    const { result, rt } = await roundTrips(() => resume(id));
    expect(result.status).toBe(200);
    expect(rt).toBeGreaterThanOrEqual(10);
    expect(__peekBoot(id)?.hot).toBeUndefined();
    client = true;

    const host2 = await readyHost();
    const { id: id2 } = await hotPaused(host2);
    as = 'host'; hostAuthId = host2;
    const r2 = await resume(id2);
    as = 'key';
    expect(r2.status).toBe(200);
    expect(__peekBoot(id2)?.hot).toBeUndefined();
  });

  dbTest('off by default: the flag, else the org\'s own setting', async () => {
    __setConfigValueForTest(K.HOT_PAUSE, true);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [ORG]: { hotPause: 30, resumeViaStart: true, completePipelined: true } });
    const host = await readyHost();
    const { id } = await hotPaused(host);
    const { rt } = await roundTrips(() => resume(id));
    expect(rt).toBeGreaterThanOrEqual(10);
    __setConfigValueForTest(K.HOT_RESUME_FAST, true);
    const host2 = await readyHost();
    const { id: id2 } = await hotPaused(host2);
    const { rt: rt2 } = await roundTrips(() => resume(id2));
    expect(rt2).toBeLessThanOrEqual(3);
  });
});
