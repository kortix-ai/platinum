// /start is idempotent, owns only its own claim, and never restarts relocation
// from zero.
//
// A prod sandbox on 2026-10-13 (stopped since 2026-10-06, snap refs set, no
// archive key, auto_archive_days = 1) needed ~5 min and 5 /start calls:
//   - a start that failed on its host left the OLD stopped_at, so the
//     auto-archive sweep archived the box (0.1 s, nothing to upload), twice;
//   - an ARCHIVED box without archive_s3_key relocates through fetch_snap, and
//     the host hand-off demanded state 'starting' while the claim had written
//     'unarchiving' -> 503 relocation_failed right after a successful fetch;
//   - a fetch_snap slower than the inline wait was abandoned, so the next /start
//     enqueued a NEW one;
//   - clients that posted /start while the box was 'starting' got 409.
// The host agent is a stand-in: commands complete through the real queue.

import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { enforceAutoArchive } from '../reconciler';
import { sandboxesRoute } from './sandboxes';
import * as hostCommandPolicy from '../hostCommandPolicy';

// Read per call by /start's relocation wait; shortens the 45 s inline budget.
process.env.PT_RELOCATION_INLINE_WAIT_MS = '300';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '';
let seq = 0;
const hostIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const start = (id: string, q = '') => app.request(`/v1/sandboxes/${id}/start${q}`, { method: 'POST' });
const family = () => `start-lc-${process.pid}-${Date.now().toString(36)}-${seq++}`;

async function host(fam: string): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      state = 'ready', cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
      gpu_total = 0, cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${fam}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true, last_heartbeat = now(),
      metadata = jsonb_build_object(
        'cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
        'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${id}`;
  return id;
}

/** A CAS-backed box: snap refs set, no archive_s3_key, stopped a week ago. */
async function casBox(hostId: string, state: string, o: { ip?: string; error?: string | null } = {}): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      internal_ip = ${o.ip ?? '10.42.9.9'}, error_message = ${o.error ?? null},
      vsock_cid = ${900_000 + sbxIds.length}, cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '8 days', stopped_at = now() - interval '7 days',
      auto_archive_days = 1, archive_s3_key = NULL,
      snap_refs_bucket = 'platinum-test',
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${512 * 1024 ** 2},
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
      snap_refs_generation = ${generation}, snap_refs_uploaded_at = now() - interval '7 days' + interval '1 minute'
    WHERE id = ${id}`;
  return id;
}

const GUEST_IP_REFUSAL = 'resume sbx: guest IP 10.42.9.9 is already reserved on this host — refusing to double-allocate';

const row = async (id: string) =>
  (await pg!`SELECT state, host_id, error_message FROM sandboxes WHERE id = ${id}`)[0] as any;
const ops = async (hostId: string) =>
  (await pg!`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`).map((r: any) => r.op as string);
const alloc = async (id: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk FROM hosts WHERE id = ${id}`)[0] as any;

async function completeOpen(hostId: string, op: string, status: 'done' | 'failed') {
  await pg!`UPDATE host_commands SET status = ${status}, finished_at = now(),
                   error_message = ${status === 'failed' ? 'injected failure' : null}
             WHERE host_id = ${hostId} AND op = ${op} AND status IN ('pending', 'in_progress')`;
}
/** Complete every open command of `op` on the host until stopped (the host agent). */
function hostAgent(hostId: string, op: string, status: 'done' | 'failed' = 'done') {
  let stopping = false;
  const loop = (async () => { while (!stopping) { await completeOpen(hostId, op, status); await Bun.sleep(10); } })();
  return async () => { stopping = true; await loop; };
}
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > end) return v;
    await Bun.sleep(25);
  }
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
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

describe('P1 /start is idempotent', () => {
  for (const state of ['starting', 'unarchiving', 'resuming']) {
    dbTest(`a start on a box that is already ${state} joins it: 202 with the state, no new command`, async () => {
      const h = await host(family());
      const id = await casBox(h, state);
      const res = await start(id);
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ id, state, host_id: h });
      expect(await ops(h)).toEqual([]);
      expect((await row(id)).state).toBe(state);
    });
  }

  dbTest('a start on a running box answers 200 running', async () => {
    const h = await host(family());
    const id = await casBox(h, 'running');
    const res = await start(id);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, state: 'running', host_id: h });
    expect(await ops(h)).toEqual([]);
  });

  dbTest('a joined start honours wait_for_state', async () => {
    const h = await host(family());
    const id = await casBox(h, 'starting');
    setTimeout(() => { pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`.then(() => {}); }, 150);
    const res = await start(id, '?wait_for_state=running&wait_timeout_ms=5000');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, state: 'running' });
  });

  dbTest('a joined start on a box that settles to failed-start does not hang', async () => {
    const h = await host(family());
    const id = await casBox(h, 'starting');
    setTimeout(() => { pg!`UPDATE sandboxes SET state = 'failed-start' WHERE id = ${id}`.then(() => {}); }, 100);
    const res = await start(id, '?wait_for_state=running&wait_timeout_ms=5000');
    expect(await res.json()).toMatchObject({ id, state: 'failed-start' });
  });

  for (const [state, code] of [['archiving', 'in_progress'], ['migrating', 'in_progress'], ['provisioning', 'in_progress']] as const) {
    dbTest(`a start on a ${state} box is 409 ${code} and names the state`, async () => {
      const h = await host(family());
      const id = await casBox(h, state);
      const res = await start(id);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ state, code });
    });
  }

  dbTest('a start on a never-ran failed-start box is 409 sandbox_not_startable', async () => {
    const h = await host(family());
    const id = await casBox(h, 'failed-start');
    await pg!`UPDATE sandboxes SET started_at = NULL WHERE id = ${id}`;
    const res = await start(id);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ state: 'failed-start', code: 'sandbox_not_startable' });
  });

  dbTest('the join path never bypasses the credit gate for a box that is not already starting', async () => {
    const org = await makeOrg(pg!);
    await pg!`INSERT INTO org_suspensions (org_id, reason, expires_at) VALUES (${org}, 'test', now() + interval '1 day')`;
    const h = await host(family());
    const id = await makeSandbox(pg!, { orgId: org, templateId: TPL, hostId: h }, { state: 'stopped' });
    sbxIds.push(id);
    const a = new Hono<{ Variables: { auth: any } }>();
    a.use('*', async (c, next) => { c.set('auth', { role: 'user', orgId: org, orgRole: 'owner', apiKeyId: null, userId: null }); await next(); });
    a.route('/v1/sandboxes', sandboxesRoute);
    const res = await a.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await ops(h)).toEqual([]);
    expect((await row(id)).state).toBe('stopped');
    await pg!`DELETE FROM sandboxes WHERE id = ${id}`;
    sbxIds.splice(sbxIds.indexOf(id), 1);
    await pg!`DELETE FROM org_suspensions WHERE org_id = ${org}`;
    await cleanupOrg(pg!, org);
  });

  dbTest('/resume joins an in-flight start the same way', async () => {
    const h = await host(family());
    const id = await casBox(h, 'starting');
    const res = await app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ id, state: 'starting' });
    const run = await casBox(h, 'running');
    const r2 = await app.request(`/v1/sandboxes/${run}/resume`, { method: 'POST' });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ id: run, state: 'running' });
  });
});

describe('P2 an archived box without archive_s3_key relocates', () => {
  dbTest('the host hand-off accepts the unarchiving claim this request wrote', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await casBox(src, 'archived', { error: GUEST_IP_REFUSAL });
    const agent = hostAgent(tgt, 'sandbox.fetch_snap');
    try {
      const res = await start(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id, state: 'starting', host_id: tgt });
      expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting', error_message: null });
      expect(await ops(tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.start']);
      expect(await alloc(tgt)).toMatchObject({ cpu: 1, ram: 512, disk: 2 });
    } finally { await agent(); }
  });
});

describe('P5 a rollback only touches the claim this request holds', () => {
  dbTest('a failed fetch does not overwrite a row another actor now owns', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await casBox(src, 'stopped', { error: GUEST_IP_REFUSAL });
    const pending = start(id);
    const fetch = await until(
      async () => (await pg!`SELECT id FROM host_commands WHERE host_id = ${tgt} AND op = 'sandbox.fetch_snap'`)[0],
      (v) => !!v,
    );
    expect(fetch).toBeTruthy();
    // The reconciler's stale-claim revert and a new /start won the row meanwhile.
    await pg!`UPDATE sandboxes SET state = 'archiving' WHERE id = ${id}`;
    await completeOpen(tgt, 'sandbox.fetch_snap', 'failed');
    const res = await pending;
    expect(res.status).toBe(503);
    expect((await row(id)).state).toBe('archiving');
    expect(await alloc(tgt)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
  });
});

describe('P3 the auto-archive sweep leaves a box a /start just tried to start', () => {
  dbTest('a failed sandbox.start newer than stopped_at blocks the archive; an idle box is still archived', async () => {
    const h = await host(family());
    const tried = await casBox(h, 'stopped');
    const idle = await casBox(h, 'stopped');
    await makeHostCommand(pg!, { hostId: h, sandboxId: tried }, {
      op: 'sandbox.start', status: 'failed', finishedAt: new Date(), errorMessage: GUEST_IP_REFUSAL,
    });
    await enforceAutoArchive();
    expect((await row(tried)).state).toBe('stopped');
    expect((await row(idle)).state).toBe('archiving');
    expect(await ops(h)).toEqual(['sandbox.start', 'sandbox.archive']);
  });

  dbTest('a start from before the last stop does not protect the box', async () => {
    const h = await host(family());
    const id = await casBox(h, 'stopped');
    await makeHostCommand(pg!, { hostId: h, sandboxId: id }, {
      op: 'sandbox.start', status: 'done', createdAt: new Date(Date.now() - 9 * 86_400_000), finishedAt: new Date(Date.now() - 9 * 86_400_000),
    });
    await enforceAutoArchive();
    expect((await row(id)).state).toBe('archiving');
  });
});

describe('P4 relocation survives the inline wait', () => {
  dbTest('a slow fetch keeps the claim, a second start joins it, and the start is enqueued when the fetch lands', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await casBox(src, 'stopped', { error: GUEST_IP_REFUSAL });

    const first = await start(id);
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ id, state: 'starting', code: 'relocating' });
    expect(await row(id)).toMatchObject({ host_id: src, state: 'starting' });
    expect(await alloc(tgt)).toMatchObject({ cpu: 1, ram: 512, disk: 2 });

    const second = await start(id);
    expect(second.status).toBe(202);
    expect((await ops(tgt)).filter((o) => o === 'sandbox.fetch_snap')).toHaveLength(1);

    // The fetch lands long after the first request returned.
    await completeOpen(tgt, 'sandbox.fetch_snap', 'done');
    const settled = await until(async () => ops(tgt), (o) => o.includes('sandbox.start'));
    expect(settled).toEqual(['sandbox.fetch_snap', 'sandbox.start']);
    expect(await row(id)).toMatchObject({ host_id: tgt, state: 'starting', error_message: null });
    expect(await alloc(tgt)).toMatchObject({ cpu: 1, ram: 512, disk: 2 });
    expect(await ops(src)).not.toContain('sandbox.start');
  });

  dbTest('a slow fetch that then fails gives the claim and the booking back', async () => {
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await casBox(src, 'stopped', { error: GUEST_IP_REFUSAL });
    expect((await start(id)).status).toBe(202);
    await completeOpen(tgt, 'sandbox.fetch_snap', 'failed');
    const r = await until(async () => row(id), (v) => v.state === 'stopped');
    expect(r).toMatchObject({ host_id: src, state: 'stopped' });
    expect(await alloc(tgt)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
  });

  dbTest('the reconciler does not revert a claim whose fetch_snap is open or has just ended', async () => {
    const { selectStuckTransitionRows, revertStaleStartWithoutCommand, startInHandOff } = await import('../reconciler');
    const fam = family();
    const src = await host(fam);
    const tgt = await host(fam);
    const id = await casBox(src, 'stopped', { error: GUEST_IP_REFUSAL });
    await makeHostCommand(pg!, { hostId: src, sandboxId: id }, { op: 'sandbox.stop', status: 'done', createdAt: new Date(Date.now() - 86_400_000), finishedAt: new Date(Date.now() - 86_400_000) });
    await pg!`UPDATE sandboxes SET state = 'starting', lifecycle_claimed_at = now() - interval '5 minutes' WHERE id = ${id}`;
    await makeHostCommand(pg!, { hostId: tgt, sandboxId: id }, { op: 'sandbox.fetch_snap', status: 'in_progress' });
    const [r] = (await selectStuckTransitionRows(id)) as any[];
    expect(r.claim_fresh).toBe(true);
    expect(startInHandOff(r)).toBe(true);
    expect(await revertStaleStartWithoutCommand(r)).toBe(false);
    // The waiter sees the end up to a second later.
    await completeOpen(tgt, 'sandbox.fetch_snap', 'done');
    const [ended] = (await selectStuckTransitionRows(id)) as any[];
    expect(startInHandOff(ended)).toBe(true);
    expect(await revertStaleStartWithoutCommand(ended)).toBe(false);
    // Nobody waits any more: the claim goes back.
    await pg!`UPDATE host_commands SET finished_at = now() - interval '16 seconds' WHERE sandbox_id = ${id} AND op = 'sandbox.fetch_snap'`;
    const [left] = (await selectStuckTransitionRows(id)) as any[];
    expect(await revertStaleStartWithoutCommand(left)).toBe(true);
    expect((await row(id)).state).toBe('stopped');
  });
});

describe('P5 a start that fails before it queues anything gives its claim back', () => {
  // Prod 2026-11-03 17:00:55: a dropped database connection answered a /start
  // 503 after its claim and before its command; the box sat 'starting' with
  // nothing queued for 1 min 43 s, until the reconciler reset it.
  const dropped = () => Object.assign(new Error('write CONNECTION_CLOSED eu-central-1.pg.psdb.cloud:5432'), { code: 'CONNECTION_CLOSED' });

  dbTest('a stopped box: back to stopped at once, nothing queued, and the retry starts it', async () => {
    const h = await host(family());
    const id = await casBox(h, 'stopped');
    const spy = spyOn(hostCommandPolicy, 'prepareHostCommand').mockImplementation(() => { throw dropped(); });
    let failed: Response;
    try { failed = await start(id); } finally { spy.mockRestore(); }
    expect(failed.status).toBe(500); // this app has no onError; prod's apiOnError answers 503 'database connection reset, retry'
    expect((await row(id)).state).toBe('stopped');
    expect(await ops(h)).not.toContain('sandbox.start');
    const again = await start(id, '?wait_for_state=running&wait_timeout_ms=200');
    expect([200, 202]).toContain(again.status);
    expect(await ops(h)).toContain('sandbox.start');
  });

  dbTest('an archived box: back to archived, not stopped, when the unarchive could not be queued', async () => {
    const h = await host(family());
    const id = await casBox(h, 'archived');
    await pg!`UPDATE sandboxes SET archive_s3_key = ${`archives/${id}.tar.zst`} WHERE id = ${id}`;
    const spy = spyOn(hostCommandPolicy, 'enqueueHostCommand').mockImplementation(async () => { throw dropped(); });
    let failed: Response;
    try { failed = await start(id); } finally { spy.mockRestore(); }
    expect(failed.status).toBe(500);
    expect((await row(id)).state).toBe('archived');
    expect(await ops(h)).not.toContain('sandbox.unarchive');
  });
});
