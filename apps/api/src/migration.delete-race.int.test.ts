// A DELETE that lands while a sandbox is migrating must leave it deleted.
//
// DELETE accepts every state, including 'migrating': it stamps deleted_at, moves
// the row to 'stopping' and sends sandbox.delete to whichever host the row names
// at that instant. migrateSandbox's atomic claim serializes migrations against
// each other, but every write it made AFTER the claim was unconditional, so the
// migration ran straight over the tombstone:
//
//   delete before the flip   host_id flipped to the target (the delete went to the
//                            source), 'starting' written over 'stopping', and
//                            sandbox.start queued on a host that had been told
//                            nothing — a destroyed sandbox booted there.
//   delete after the flip    'starting' still written, and the start queued BEHIND
//                            the target's sandbox.delete, so it booted after it.
//   either, on failure       the rollback moved host_id back and restarted the box
//                            on the source.
//
// TESTED.md (2026-06-14) planned "atomic-claim the DELETE handler too"; it was
// never done. These tests drive the real migrateSandbox and the real DELETE
// route against real Postgres, with a stand-in host agent that completes only
// the commands a step needs, so the delete lands at an exact point in the
// migration instead of after a sleep.

import { afterAll, beforeAll, describe, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { sandboxesRoute } from './api/sandboxes';
import { db } from './db/client';
import { migrateSandbox } from './migration';
import { rebalanceFleet, reconcileDrainingHosts } from './reconciler';
import * as scheduler from './scheduler';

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

const del = (id: string) => app.request(`/v1/sandboxes/${id}`, { method: 'DELETE' });
const resume = (id: string) => app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });

/**
 * A ready, S3-capable host on a family no other suite shares (so /resume's
 * scheduler can only pick this test's target). Distinct public IPs: equal ones
 * make migrateSandbox treat the pair as one box.
 */
async function host(family: string, o: { alive?: boolean } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${family}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${`198.51.100.${(hostIds.length % 200) + 20}`},
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
      metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.5,
                                    's3Configured', true, 'dataRoot', '/var/platinum/data')
    WHERE id = ${id}`;
  return id;
}

const family = () => `delmig-${process.pid}-${Date.now().toString(36)}-${seq++}`;

/** A sandbox on `hostId` holding a complete, current, immutable S3 stop-snapshot. */
async function sandbox(hostId: string, state: 'running' | 'stopped'): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state });
  sbxIds.push(id);
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      stopped_at = now() - interval '1 hour', started_at = now() - interval '10 minutes',
      snap_refs_bucket = 'platinum-test',
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${512 * 1024 ** 2},
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
      snap_refs_generation = ${generation}, snap_capture_token = ${`cmd_capture_${id}`},
      snap_refs_uploaded_at = now()
    WHERE id = ${id}`;
  return id;
}

/**
 * Stand-in host agent for one sandbox. It completes the stop (and, like the
 * real completion handler, writes 'stopped' only onto a live row that is still
 * waiting for it), the fetch, and — when `completeStart` — the start, with the
 * real handler's guards: 'running' only on the reporting host, never on a
 * tombstone. sandbox.delete and sandbox.delete_dir are left pending so the
 * assertions can read where they were sent.
 *
 * The stop's 'stopped' is re-applied until the fetch is queued: migrateSandbox
 * rewrites 'migrating' right after it queues the stop, and a completion faster
 * than that write would otherwise be overwritten and leave the migration
 * waiting out its 30 s deadline.
 */
function agent(id: string, o: { onFetch?: () => Promise<void>; completeStart?: boolean } = {}) {
  let stop = false;
  const loop = (async () => {
    let stopDone = false, fetchSeen = false;
    while (!stop) {
      const cmds = await pg!`SELECT id, host_id, op FROM host_commands
                              WHERE sandbox_id = ${id} AND status = 'pending' ORDER BY created_at` as any[];
      for (const c of cmds) {
        if (c.op === 'sandbox.stop') {
          await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${c.id}`;
          stopDone = true;
        } else if (c.op === 'sandbox.fetch_snap' && !fetchSeen) {
          fetchSeen = true;
          if (o.onFetch) await o.onFetch();
          await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${c.id}`;
        } else if (c.op === 'sandbox.start' && o.completeStart) {
          await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE id = ${c.id}`;
          await pg!`UPDATE sandboxes SET state = 'running', started_at = now()
                     WHERE id = ${id} AND host_id = ${c.host_id} AND deleted_at IS NULL`;
        }
      }
      if (stopDone && !fetchSeen) {
        await pg!`UPDATE sandboxes SET state = 'stopped'
                   WHERE id = ${id} AND state IN ('stopping', 'migrating') AND deleted_at IS NULL`;
      }
      await Bun.sleep(5);
    }
  })();
  return async () => { stop = true; await loop; };
}

/**
 * The migration's outcome, bounded. A migration that (wrongly) queued a start for
 * a tombstone then waits 30 s for a 'running' that the completion guard will
 * never write; the start is already the failure, so stop waiting once it shows.
 */
async function settle(id: string, mig: Promise<unknown>, ms = 8000): Promise<unknown> {
  const startQueued = (async () => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const [r] = await pg!`SELECT 1 FROM host_commands s JOIN sandboxes x ON x.id = s.sandbox_id
                             WHERE s.sandbox_id = ${id} AND s.op = 'sandbox.start' AND x.deleted_at IS NOT NULL`;
      if (r) return '<<sandbox.start queued for a deleted sandbox>>';
      await Bun.sleep(25);
    }
    return '<<migration did not settle>>';
  })();
  return Promise.race([mig, startQueued]);
}

const run = (id: string, opts: Parameters<typeof migrateSandbox>[1]) =>
  migrateSandbox(id, opts).then((r) => r as unknown, (e) => e as unknown);

const row = async (id: string) =>
  (await pg!`SELECT state, host_id, deleted_at FROM sandboxes WHERE id = ${id}`)[0] as any;

const ops = async (id: string, hostId: string): Promise<string[]> =>
  (await pg!`SELECT op FROM host_commands WHERE sandbox_id = ${id} AND host_id = ${hostId}
             ORDER BY created_at`).map((r: any) => r.op as string);

const payload = async (id: string, hostId: string, op: string): Promise<any> =>
  (await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND host_id = ${hostId} AND op = ${op}
             ORDER BY created_at DESC LIMIT 1`)[0]?.payload;

const alloc = async (hostId: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk
               FROM hosts WHERE id = ${hostId}`)[0] as any;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE sandbox_id = ${id}`;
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

describe('migrateSandbox — the harness reaches the start (so the cases below cannot pass vacuously)', () => {
  dbTest('no delete: a running sandbox ends running on the target, the source cleaned', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'running');
    const stopAgent = agent(id, { completeStart: true });
    try {
      const out: any = await settle(id, run(id, { targetHostId: tgt }));
      expect(out).toMatchObject({ ok: true, targetHostId: tgt, finalState: 'running' });
      expect(await ops(id, tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.start']);
      expect(await ops(id, src)).toEqual(['sandbox.stop', 'sandbox.delete_dir']);
      expect(await row(id)).toMatchObject({ state: 'running', host_id: tgt, deleted_at: null });
    } finally {
      await stopAgent();
    }
  }, 15000);
});

describe('DELETE while a sandbox is migrating', () => {
  dbTest('during the target fetch (before the flip): no start anywhere, tombstone and host untouched, target copy cleaned', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'running');
    let deleted: Response | null = null;
    // The owner deletes while the target is pulling the snapshot — the longest
    // window of a migration (up to 10 minutes on a cold pull).
    const stopAgent = agent(id, { onFetch: async () => { deleted = await del(id); } });
    try {
      const out: any = await settle(id, run(id, { targetHostId: tgt }));

      // DELETE answered the way it answers any live sandbox on a host.
      expect(deleted!.status).toBe(200);
      expect(await deleted!.json()).toMatchObject({ id, state: 'stopping' });

      // THE ASSERTION THIS FILE EXISTS FOR: nothing boots the deleted sandbox.
      expect(await ops(id, tgt), 'no start on the target').not.toContain('sandbox.start');
      expect(await ops(id, src), 'no rollback start on the source').not.toContain('sandbox.start');

      // The tombstone is exactly what DELETE wrote, on the host DELETE sent its
      // sandbox.delete to — so that completion settles the right host.
      expect(await row(id)).toMatchObject({ state: 'stopping', host_id: src });
      expect((await row(id)).deleted_at).not.toBeNull();
      expect(await ops(id, src)).toEqual(['sandbox.stop', 'sandbox.delete']);

      // The fetched copy on the target is the one DELETE could not see.
      expect(await ops(id, tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.delete_dir']);
      expect(await payload(id, tgt, 'sandbox.delete_dir'))
        .toMatchObject({ sandboxId: id, expectedCaptureToken: `cmd_capture_${id}` });

      expect(out?.name).toBe('MigrationAbortedByDelete');
    } finally {
      await stopAgent();
    }
  }, 15000);

  dbTest('after the flip, before the start: the start is never queued, the source copy is cleaned', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'running');
    let deleted: Response | null = null;
    const stopAgent = agent(id, { completeStart: true });
    try {
      // beforeStart runs after host_id points at the target and before the
      // start: the exact gap, with no timing involved.
      const out: any = await settle(id, run(id, {
        targetHostId: tgt,
        beforeStart: async () => { deleted = await del(id); },
      }));

      expect(deleted!.status).toBe(200);
      // The flip committed first, so DELETE sent sandbox.delete to the target …
      expect(await ops(id, tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.delete']);
      // … and no start rides in behind it, here or (as a rollback) on the source.
      expect(await ops(id, tgt)).not.toContain('sandbox.start');
      expect(await ops(id, src)).toEqual(['sandbox.stop', 'sandbox.delete_dir']);
      expect(await payload(id, src, 'sandbox.delete_dir'))
        .toMatchObject({ sandboxId: id, expectedCaptureToken: `cmd_capture_${id}` });

      // No rollback of host_id: the delete's completion must land on the host
      // that holds the row.
      expect(await row(id)).toMatchObject({ state: 'stopping', host_id: tgt });
      expect((await row(id)).deleted_at).not.toBeNull();
      expect(out?.name).toBe('MigrationAbortedByDelete');
    } finally {
      await stopAgent();
    }
  }, 15000);

  dbTest('a STOPPED sandbox (drain / rebalance shape): not restored to stopped, not moved to the target', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'stopped');
    const stopAgent = agent(id, { onFetch: async () => { expect((await del(id)).status).toBe(200); } });
    try {
      const out: any = await settle(id, run(id, { targetHostId: tgt, keepStopped: true }));
      // Before the fix: host_id = target and state = 'stopped' over the tombstone,
      // with the only sandbox.delete sent to the source.
      expect(await row(id)).toMatchObject({ state: 'stopping', host_id: src });
      expect(await ops(id, src)).toEqual(['sandbox.delete']);
      expect(await ops(id, tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.delete_dir']);
      expect(out?.name).toBe('MigrationAbortedByDelete');
    } finally {
      await stopAgent();
    }
  }, 15000);

  dbTest('via /resume\'s cross-host auto-migrate: no start on the target, its booking returned', async () => {
    const fam = family();
    const src = await host(fam, { alive: false });   // dead source → /resume re-places the box
    const tgt = await host(fam);
    const id = await sandbox(src, 'stopped');
    const before = await alloc(tgt);
    const stopAgent = agent(id, { onFetch: async () => { expect((await del(id)).status).toBe(200); } });
    try {
      await pg!`UPDATE hosts SET state = 'ready', proxy_reachable = true, last_heartbeat = now() WHERE id = ${tgt}`;
      const res = await resume(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ state: 'migrating', host_id: tgt });

      // The route's migrate runs detached; wait for it to give the booking back.
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const a = await alloc(tgt);
        if ((await ops(id, tgt)).includes('sandbox.start')) break;
        if ((await ops(id, tgt)).includes('sandbox.delete_dir') && a.cpu === before.cpu) break;
        await Bun.sleep(25);
      }
      expect(await ops(id, tgt)).not.toContain('sandbox.start');
      expect(await row(id)).toMatchObject({ state: 'stopping', host_id: src });
      expect((await row(id)).deleted_at).not.toBeNull();
      expect(await alloc(tgt)).toMatchObject({ cpu: before.cpu, ram: before.ram, disk: before.disk });
    } finally {
      await stopAgent();
    }
  }, 15000);
});

// The other operation that can take the row away. A stopped sandbox is moved by
// a drain, a rebalance and a /resume off a busy host; its owner may start it.
describe('a start beside the move of a stopped sandbox', () => {
  dbTest('started between the move\'s read and its claim: not moved as the stopped box it was', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'stopped');
    // The read of its secrets lies between the two.
    const read = spyOn(scheduler, 'requiredSecretPolicyVForSandbox').mockImplementationOnce(async () => {
      await pg!`UPDATE sandboxes SET state = 'running', started_at = now() WHERE id = ${id}`;
      return 0;
    });
    const stopAgent = agent(id);
    try {
      expect(String(await settle(id, run(id, { targetHostId: tgt, keepStopped: true })))).toContain('already in progress');
      expect(await row(id)).toMatchObject({ state: 'running', host_id: src });
      expect([await ops(id, src), await ops(id, tgt)]).toEqual([[], []]);
    } finally { await stopAgent(); read.mockRestore(); }
  }, 15000);

  // A pass lists the stopped boxes once and moves them one after another, each
  // for as long as its copy takes. A start stays on a full host and leaves a
  // draining one.
  for (const pass of ['drain', 'rebalance'] as const) {
    dbTest(`started after a ${pass} listed it, while that moved another: it goes on running where it is`, async () => {
      const fam = family();
      const src = await host(fam), tgt = await host(fam), other = await host(fam);
      const full = (id: string, pct: number) => pg!`
        UPDATE hosts SET last_heartbeat = now(), metadata = metadata || jsonb_build_object('diskUsage',
          jsonb_build_object('fsTotalBytes', 100, 'fsAvailBytes', ${100 - pct}::int)) WHERE id = ${id}`;
      await full(src, 80); await full(tgt, 10); await full(other, 40);
      if (pass === 'drain') await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${src}`;
      const runsOn = pass === 'drain' ? other : src;
      const boxes = [await sandbox(src, 'stopped'), await sandbox(src, 'stopped')];
      let started = '';
      const agents = boxes.map((id, i) => agent(id, { onFetch: async () => {
        if (started) return;
        started = boxes[1 - i]!;
        await pg!`UPDATE sandboxes SET state = 'running', started_at = now(), host_id = ${runsOn} WHERE id = ${started}`;
      } }));
      try {
        await (pass === 'drain' ? reconcileDrainingHosts() : rebalanceFleet({ force: true }));
        expect(await row(started)).toMatchObject({ state: 'running', host_id: runsOn });
        expect([await ops(started, runsOn), await ops(started, tgt)]).toEqual([[], []]);
        expect(await row(boxes.find((id) => id !== started)!)).toMatchObject({ state: 'stopped', host_id: tgt });
      } finally {
        for (const stop of agents) await stop();
        await pg!`UPDATE hosts SET state = 'lost' WHERE id IN (${src}, ${tgt}, ${other})`;
      }
    }, 20000);
  }

  // The reconciler puts a move of more than 15 minutes back on 'stopped' (it
  // cannot tell a slow one from one whose control plane died).
  const putBack = (id: string) => pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;

  for (const [what, then, left] of [
    ['nobody took it: the move still ends on the target', async () => {}, null],
    ['then started: the start keeps the box and its host', async (id: string) => { expect((await start(id)).status).toBe(200); }, { state: 'starting', ops: ['sandbox.start'] }],
    // A boot's late report leaves no stamp of its own.
    ['then its host says that it runs: it stays there', (id: string) => pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`, { state: 'running', ops: [] }],
  ] as const) {
    dbTest(`put back on stopped during the copy, ${what}`, async () => {
      const fam = family();
      const src = await host(fam), tgt = await host(fam);
      const id = await sandbox(src, 'stopped');
      const stopAgent = agent(id, { onFetch: async () => { await putBack(id); await then(id); } });
      try {
        const out: any = await settle(id, run(id, { targetHostId: tgt, keepStopped: true }));
        expect(await row(id)).toMatchObject(left ? { state: left.state, host_id: src } : { state: 'stopped', host_id: tgt });
        expect(await ops(id, src)).toEqual(left ? [...left.ops] : ['sandbox.delete_dir']);
        if (left) expect(String(out)).toContain('taken by another operation');
        else expect(out).toMatchObject({ ok: true, finalState: 'stopped' });
      } finally { await stopAgent(); }
    }, 15000);
  }

  dbTest('put back on stopped during the copy, then moved again: the second move decides where it goes', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam), third = await host(fam);
    const id = await sandbox(src, 'stopped');
    let second!: Promise<unknown>;
    const stopAgent = agent(id, { onFetch: async () => {
      await putBack(id);
      second = run(id, { targetHostId: third, keepStopped: true });
      while (!(await ops(id, third)).length) await Bun.sleep(5);
    } });
    try {
      expect(String(await settle(id, run(id, { targetHostId: tgt, keepStopped: true })))).toContain('taken by another operation');
      expect(await row(id)).toMatchObject({ state: 'migrating', host_id: src });
      await pg!`UPDATE host_commands SET status = 'done', finished_at = now() WHERE sandbox_id = ${id} AND host_id = ${third}`;
      expect(await second).toMatchObject({ ok: true, targetHostId: third });
      expect(await row(id)).toMatchObject({ state: 'stopped', host_id: third });
    } finally { await stopAgent(); }
  }, 15000);

  dbTest('put back on stopped during the copy, then started right after its host changed: the start keeps it on the target', async () => {
    const fam = family();
    const src = await host(fam), tgt = await host(fam);
    const id = await sandbox(src, 'stopped');
    const stopAgent = agent(id, { onFetch: async () => { await putBack(id); } });
    const transaction = db.transaction.bind(db) as any;
    const flip = spyOn(db, 'transaction').mockImplementation((async (...a: any[]) => {
      const done = await transaction(...a);
      if ((await row(id)).host_id === tgt) { flip.mockRestore(); expect((await start(id)).status).toBe(200); }
      return done;
    }) as any);
    try {
      expect(String(await settle(id, run(id, { targetHostId: tgt, keepStopped: true })))).toContain('taken by another operation');
      expect(await row(id)).toMatchObject({ state: 'starting', host_id: tgt });
      expect([await ops(id, src), await ops(id, tgt)]).toEqual([[], ['sandbox.fetch_snap', 'sandbox.start']]);
    } finally { await stopAgent(); flip.mockRestore(); }
  }, 15000);
});
