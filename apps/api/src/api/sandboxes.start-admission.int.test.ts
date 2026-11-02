// /start of resident stopped boxes while the host's MEASURED CPU is over the
// refuse line — a resume storm.
//
// Load lane 2026-10-17: 36 stopped boxes started within 5 s on 2 hosts → 22
// started and 14 were refused 503 "host saturated" (the cpu_used_pct clause of
// reserveCapacity) through ~22 s of client retries, host CPU peaking at 98%. Their
// RAM was never short: /stop released it and the start re-takes it.
//
// With placement.start_admission_queue on, such starts wait for a bounded number
// of per-host start slots (startAdmission.ts) instead. Drives the real Hono route
// against real Postgres; a stand-in host agent finishes each sandbox.start after a
// short while, which is what frees a slot.

import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, resetConfig, setConfig } from '../config';
import { _resetStartAdmissionForTests, defaultAdmissionDeps } from '../startAdmission';
import { sandboxesRoute } from './sandboxes';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];
const BY = 'start-admission.int';
const KEYS = [K.START_ADMISSION_QUEUE, K.START_ADMISSION_SLOTS, K.START_ADMISSION_SLOTS_SATURATED,
  K.START_ADMISSION_WAIT_MS, K.START_ADMISSION_MAX_QUEUE, K.START_RELOCATE_ON_CAPACITY, K.RESUME_FLAP_HOST_CAP];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const start = (id: string, q = '') => app.request(`/v1/sandboxes/${id}/start${q}`, { method: 'POST' });

/** A roomy host (allocation is never the limit) whose measured CPU reads `cpu`%. */
async function host(cpu: number): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${`start-adm-${process.pid}-${seq++}`}, region = 'test-dc', secret_policy_v = 0,
      proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', ${cpu}::float, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000)
      )
    WHERE id = ${id}`;
  return id;
}

/** A stopped box with NO off-host stop-snap: relocation is not an option, so the
 *  resident reservation is the only way it can start. */
async function stopped(hostId: string): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  await pg!`
    UPDATE sandboxes SET
      state = 'stopped', internal_ip = ${`10.43.${(sbxIds.length >> 8) & 255}.${(sbxIds.length % 200) + 10}`},
      error_message = NULL, vsock_cid = ${720_000 + sbxIds.length}, cpu = 2, ram_mb = 1024, disk_gb = 4,
      stopped_at = now() - interval '1 hour', region = 'test-dc'
    WHERE id = ${id}`;
  return id;
}

/** Stand-in agent: finishes every pending sandbox.start on `hostId` after `ms`,
 *  moving the box to running. That is what frees a start slot. */
function fakeAgent(hostId: string, ms: number) {
  let stopping = false;
  const seen = new Map<string, number>();
  const loop = (async () => {
    while (!stopping) {
      const cmds = await pg!`SELECT id, sandbox_id FROM host_commands
                              WHERE host_id = ${hostId} AND op = 'sandbox.start' AND status IN ('pending','in_progress')`;
      const now = Date.now();
      for (const c of cmds as any[]) {
        if (!seen.has(c.id)) seen.set(c.id, now);
        if (now - seen.get(c.id)! >= ms) {
          await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${c.id}`;
          await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${c.sandbox_id} AND state = 'starting'`;
        }
      }
      await Bun.sleep(20);
    }
  })();
  return async () => { stopping = true; await loop; };
}

const state = async (id: string) => ((await pg!`SELECT state FROM sandboxes WHERE id = ${id}`)[0] as any).state as string;

async function setFlags(o: { on: boolean; slots?: number; saturated?: number; waitMs?: number; maxQueue?: number }) {
  _resetStartAdmissionForTests();
  await setConfig(K.START_ADMISSION_QUEUE, o.on, BY);
  await setConfig(K.START_ADMISSION_SLOTS, o.slots ?? 8, BY);
  await setConfig(K.START_ADMISSION_SLOTS_SATURATED, o.saturated ?? 2, BY);
  await setConfig(K.START_ADMISSION_WAIT_MS, o.waitMs ?? 30_000, BY);
  await setConfig(K.START_ADMISSION_MAX_QUEUE, o.maxQueue ?? 64, BY);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(16);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
  await setConfig(K.START_RELOCATE_ON_CAPACITY, false, BY);
});

afterAll(async () => {
  if (!pg) return;
  for (const k of KEYS) await resetConfig(k, BY).catch(() => {});
  for (const id of sbxIds) await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${id}`;
    await pg`DELETE FROM hosts WHERE id = ${id}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('resident /start on a CPU-saturated host', () => {
  dbTest('flag OFF (today): a start on a host at 98% measured CPU is refused 503 at once', async () => {
    await setFlags({ on: false });
    const h = await host(98);
    const id = await stopped(h);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped' });
    expect(await state(id)).toBe('stopped');
  });

  dbTest('new waiters do not count as active starts in a cached load view', async () => {
    await setFlags({ on: true, saturated: 1 });
    const h = await host(98);
    const ids = [await stopped(h), await stopped(h)];
    const originalLoad = defaultAdmissionDeps.load;
    const originalSleep = defaultAdmissionDeps.sleep;
    // This is a cache/exclusion race, not a 50ms SQL latency assertion. Share
    // one controlled clock across queue budgets, load-cache age and overlays.
    let now = Math.floor(performance.now());
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    let signalFirst!: () => void, signalSecond!: () => void, signalRead!: () => void;
    const firstEntered = new Promise<void>(resolve => { signalFirst = resolve; });
    const bothQueued = new Promise<void>(resolve => { signalSecond = resolve; });
    const firstReadDone = new Promise<void>(resolve => { signalRead = resolve; });
    let signalWinner!: () => void;
    const winnerReady = new Promise<void>(resolve => { signalWinner = resolve; });
    let watchdog!: ReturnType<typeof setTimeout>;
    const progress = new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error('cached-load admission made no progress')), 3000);
    });
    const requests: ReturnType<typeof start>[] = [];
    const launch = (id: string) => {
      requests.push(Promise.resolve(start(id, '?wait_timeout_ms=50')).then(response => {
        if (response.status === 200) signalWinner();
        return response;
      }));
    };
    let initial = true;
    try {
      defaultAdmissionDeps.sleep = () => new Promise(resolve => setTimeout(resolve, 0));
      // Order real database reads: the first snapshot excludes only the first
      // caller, while the second must exclude both callers now waiting.
      defaultAdmissionDeps.load = async (hostId, exclude) => {
        if (hostId !== h) return originalLoad(hostId, exclude);
        if (initial && exclude.length === 1 && exclude[0] === ids[0]) {
          initial = false;
          signalFirst();
          await bothQueued;
          try { return await originalLoad(hostId, exclude); }
          finally { signalRead(); }
        }
        if (exclude.includes(ids[0]) && exclude.includes(ids[1])) {
          signalSecond();
          await firstReadDone;
        }
        return originalLoad(hostId, exclude);
      };
      launch(ids[0]);
      await Promise.race([firstEntered, progress]);
      launch(ids[1]);
      await Promise.race([winnerReady, progress]);
      now += 50; // The remaining caller exhausts the original, unchanged budget.
      const responses = await Promise.all(requests);
      expect(responses.map(response => response.status).sort()).toEqual([200, 503]);
      expect(await responses.find(response => response.status === 503)!.json())
        .toMatchObject({ reason: 'start_queue_timeout', queued_ms: 50 });
      const winner = ids[responses.findIndex(response => response.status === 200)];
      const loser = ids.find(id => id !== winner)!;
      expect(await state(winner)).toBe('starting');
      expect(await state(loser)).toBe('stopped');
      const [allocation] = await pg!`SELECT cpu_allocated FROM hosts WHERE id=${h}`;
      expect(Number(allocation.cpu_allocated)).toBe(2);
      const commands = await pg!`SELECT sandbox_id,op FROM host_commands
        WHERE sandbox_id IN (${ids[0]},${ids[1]}) AND status IN ('pending','in_progress')`;
      expect([...commands]).toEqual([{ sandbox_id: winner, op: 'sandbox.start' }]);
    } finally {
      signalSecond();
      signalRead();
      defaultAdmissionDeps.load = originalLoad;
      defaultAdmissionDeps.sleep = originalSleep;
      clock.mockRestore();
      clearTimeout(watchdog);
      await Promise.allSettled(requests);
    }
  }, 10_000);

  dbTest('flag ON: a storm of 6 starts at 98% CPU is queued through 2 slots and every start is admitted — no 503', async () => {
    await setFlags({ on: true, saturated: 2 });
    const h = await host(98);
    const ids = await Promise.all(Array.from({ length: 6 }, () => stopped(h)));
    const done = fakeAgent(h, 300);
    let peak = 0;
    const watcher = (async () => {
      for (let i = 0; i < 200; i++) {
        const [r] = await pg!`SELECT count(*)::int AS n FROM host_commands
                               WHERE host_id = ${h} AND op = 'sandbox.start' AND status IN ('pending','in_progress')`;
        peak = Math.max(peak, (r as any).n);
        await Bun.sleep(25);
      }
    })();
    try {
      const res = await Promise.all(ids.map((id) => start(id)));
      expect(res.map((r) => r.status)).toEqual(Array(6).fill(200));
      for (const id of ids) expect(['starting', 'running']).toContain(await state(id));
      // The slot bound held: never more than 2 starts in flight on the host at once.
      expect(peak).toBeLessThanOrEqual(2);
      // Capacity was booked exactly once per box.
      const [a] = await pg!`SELECT cpu_allocated AS cpu FROM hosts WHERE id = ${h}`;
      expect((a as any).cpu).toBe(12);
    } finally { await done(); await watcher; }
  }, 30_000);

  dbTest('bounded wait: a start that cannot get a slot in time answers 503 + Retry-After and gives its claim back', async () => {
    await setFlags({ on: true, saturated: 1, waitMs: 600 });
    const h = await host(98);
    const busy = await stopped(h);
    expect((await start(busy)).status).toBe(200);           // takes the only slot; no agent finishes it
    const id = await stopped(h);
    const t0 = Date.now();
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped', reason: 'start_queue_timeout' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
    expect(await state(id)).toBe('stopped');
    const [a] = await pg!`SELECT cpu_allocated AS cpu FROM hosts WHERE id = ${h}`;
    expect((a as any).cpu).toBe(2);                          // only the admitted box is booked
  });

  dbTest('bounded queue: past the max waiters a start is refused at once with start_queue_full', async () => {
    await setFlags({ on: true, saturated: 1, waitMs: 5_000, maxQueue: 1 });
    const h = await host(98);
    const busy = await stopped(h);
    expect((await start(busy)).status).toBe(200);           // holds the only slot
    const waiter = start(await stopped(h));                  // queues (1 of max 1)
    await Bun.sleep(150);
    const t0 = Date.now();
    const res = await start(await stopped(h));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'capacity', reason: 'start_queue_full' });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect((await waiter).status).toBe(503);                 // nobody freed the slot: its wait ran out
  }, 15_000);

  dbTest('the caller admission budget is not spent twice when the relocation hop cap keeps a refused source', async () => {
    await setFlags({ on: true, saturated: 1, waitMs: 5_000 });
    const h = await host(98);
    const busy = await stopped(h);
    expect((await start(busy)).status).toBe(200);
    const id = await stopped(h);
    const generation = '1786663000123-0123456789abcdef0123456789abcdef';
    const prefix = `snapshots/vms/${id}/generations/${generation}`;
    await pg!`
      UPDATE sandboxes SET
        snap_refs_bucket = 'platinum-test',
        snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
        snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${1024 ** 3},
        snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
        snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
        snap_refs_generation = ${generation}, snap_refs_uploaded_at = now()
      WHERE id = ${id}`;
    for (const hostId of [h, await host(98), await host(98)]) {
      await makeHostCommand(pg!, { hostId, sandboxId: id }, { op: 'sandbox.start', status: 'done' });
    }
    await setConfig(K.RESUME_FLAP_HOST_CAP, 3, BY);
    await setConfig(K.START_RELOCATE_ON_CAPACITY, true, BY);
    try {
      const waitMs = 1_200;
      const began = performance.now();
      const res = await start(id, `?wait_timeout_ms=${waitMs}`);
      const elapsed = performance.now() - began;
      expect(res.status).toBe(503);
      expect(res.headers.get('retry-after')).toBe('5');
      expect(await res.json()).toMatchObject({ code: 'capacity', state: 'stopped', reason: 'start_queue_timeout' });
      // Allow DB/poll scheduling overhead, but not another full caller budget.
      expect(elapsed).toBeLessThan(waitMs + 800);
      const [sandbox] = await pg!`SELECT state, host_id FROM sandboxes WHERE id = ${id}`;
      expect(sandbox).toMatchObject({ state: 'stopped', host_id: h });
      const [allocation] = await pg!`SELECT cpu_allocated AS cpu FROM hosts WHERE id = ${h}`;
      expect(allocation.cpu).toBe(2);
      const [pending] = await pg!`SELECT count(*)::int AS n FROM host_commands
        WHERE sandbox_id = ${id} AND status IN ('pending', 'in_progress')`;
      expect(pending.n).toBe(0);
    } finally {
      await setConfig(K.START_RELOCATE_ON_CAPACITY, false, BY);
    }
  }, 15_000);

  dbTest('allocation still applies: a host with no vCPU left refuses even an admitted start', async () => {
    await setFlags({ on: true });
    const h = await host(10);
    await pg!`UPDATE hosts SET cpu_total = 1 WHERE id = ${h}`;
    const id = await stopped(h);
    const res = await start(id);
    expect(res.status).toBe(503);
    expect(await state(id)).toBe('stopped');
  });
});
