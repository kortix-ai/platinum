// /resume's cross-host auto-migrate: it has to actually run, and it has to give
// the target's capacity back when it doesn't.
//
// TWO DEFECTS, ONE CODE PATH
//
// 1. The path was deterministically dead. /resume claims the row ('stopped' →
//    'starting'), then pre-set it to 'migrating', then called migrateSandbox —
//    which accepts a sandbox in 'running' or 'stopped' ONLY and makes the
//    'migrating' transition itself, under its own atomic claim. So every single
//    cross-host resume threw "sandbox in migrating, can't migrate" before it
//    moved a byte, and every stopped box on a saturated/lost host stayed put.
//
// 2. The target's capacity leaked on failure. The target was booked as it was
//    picked, and a migrate that is refused (no cross-host snapshot, incompatible
//    target) or that dies mid-flight left that booking behind. Nothing is booked
//    now until the start on the target commits.
//
// WHAT THESE TESTS DRIVE
// The real route, mounted on a real Hono app, against real Postgres, with a
// stand-in host agent completing (or failing) the host_commands migrateSandbox
// enqueues. Nothing is mirrored or re-implemented: the assertions read the rows
// the production code wrote — host_id, state, metadata.migratingSince (stamped
// by migrateSandbox's claim, so its presence PROVES the migrate got past the
// state guard that used to reject it), and hosts.*_allocated.

import { expect, beforeAll, afterAll, afterEach, describe, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { db } from '../db/client';
import { warmPinned } from '../db/warmOnOpen';
import { K, resetConfig, setConfig } from '../config';
import { reconcileHostCapacity } from '../scheduler';
import * as migration from '../migration';
import * as policy from '../hostCommandPolicy';

let pg: ReturnType<typeof postgres> | null = null;
// NEIGHBOUR owns the boxes that fill a host: another tenant, so the resumed
// org's own pool (apps/api/src/orgPool.ts) never decides these placements.
let ORG = '', NEIGHBOUR = '', TPL = '';
const hostIds: string[] = [];
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

const resume = (id: string) => app.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
const start = (id: string) => app.request(`/v1/sandboxes/${id}/start`, { method: 'POST' });
const archive = (id: string) => app.request(`/v1/sandboxes/${id}/archive`, { method: 'POST' });

let seq = 0;
/** A family nobody else shares, so schedule()'s family pin can only ever land on this test's target. */
const uniqFamily = () => `famtest-${process.pid}-${Date.now().toString(36)}-${seq++}`;

/**
 * A ready host. `alive:false` gives it a stale heartbeat, which is what makes
 * /resume decide the source can't take the start and reach for another host.
 * Distinct public IPs matter: migrateSandbox treats equal IPs as a same-box move
 * and skips the cross-host snapshot requirement entirely.
 */
async function readyHost(family: string, o: { alive?: boolean; s3?: boolean } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  await pg!`
    UPDATE hosts SET
      cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000, gpu_total = 0,
      cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
      family = ${family}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
      public_ip = ${`198.51.100.${(hostIds.length % 200) + 10}`},
      last_heartbeat = ${o.alive === false ? pg!`now() - interval '10 minutes'` : pg!`now()`},
      metadata = jsonb_build_object('cpu_used_pct', 1, 'load1', 0.5,
                                    's3Configured', ${o.s3 !== false}::boolean, 'dataRoot', '/var/platinum/data')
    WHERE id = ${id}`;
  return id;
}

/** A stopped sandbox on `hostId`, optionally carrying fresh S3 stop-snap refs. */
async function stoppedSbx(
  hostId: string,
  o: { refs?: boolean; cpu?: number; ram?: number; disk?: number } = {},
): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId }, { state: 'stopped' });
  sbxIds.push(id);
  const generation = '1786663000123-0123456789abcdef0123456789abcdef';
  const prefix = `snapshots/vms/${id}/generations/${generation}`;
  await pg!`
    UPDATE sandboxes SET
      state = 'stopped', stopped_at = now() - interval '1 hour',
      cpu = ${o.cpu ?? 1}, ram_mb = ${o.ram ?? 512}, disk_gb = ${o.disk ?? 2},
      snap_refs_bucket      = ${o.refs === false ? null : 'platinum-test'},
      snap_refs_rootfs_key  = ${o.refs === false ? null : `${prefix}/rootfs.manifest`},
      snap_refs_rootfs_size = ${o.refs === false ? null : 2 * 1024 ** 3},
      snap_refs_mem_key     = ${o.refs === false ? null : `${prefix}/memory.manifest`},
      snap_refs_mem_size    = ${o.refs === false ? null : 512 * 1024 ** 2},
      snap_refs_sidecar_key = ${o.refs === false ? null : `${prefix}/sidecar.tar`},
      snap_refs_sidecar_size = ${o.refs === false ? null : 4096},
      snap_refs_descriptor_key = ${o.refs === false ? null : `${prefix}/resume-v2.json`},
      snap_refs_descriptor_etag = ${o.refs === false ? null : 'descriptor-etag'},
      snap_refs_generation = ${o.refs === false ? null : generation},
      snap_capture_token = ${o.refs === false ? null : `cmd_capture_${id}`},
      snap_refs_uploaded_at = ${o.refs === false ? null : pg!`now()`}
    WHERE id = ${id}`;
  return id;
}

/**
 * Re-assert the target's schedulability as the LAST statement before the
 * request. A control plane sharing this database probes every host row
 * (hostHealth probeAllHosts, no exemption for fixtures) and writes
 * proxy_reachable=false for an IP nothing answers on — schedule() then skips
 * the target and the test fails for a reason that has nothing to do with the
 * code under test. One statement, issued last, keeps that window sub-millisecond.
 */
const arm = (hostId: string) => pg!`
  UPDATE hosts SET state = 'ready', proxy_reachable = true, last_heartbeat = now(),
                   metadata = metadata - 'cordoned'
   WHERE id = ${hostId}`;

/**
 * A neighbour already running on `hostId`, and the host allocation that backs
 * it. Gives the release assertions a non-zero floor, so a release of the WRONG
 * size can't hide behind releaseCapacity's GREATEST(x, 0) clamp.
 *
 * It is a real running row rather than a hand-set number on purpose: any
 * capacity recompute (schedule() runs one inline when it can't place, and a
 * control plane sharing this database runs one per cycle) rebuilds
 * hosts.*_allocated from the live sandbox rows, and would erase a fictional
 * floor mid-test.
 */
async function neighbour(hostId: string, cpu: number, ram: number, disk: number): Promise<void> {
  const id = await makeSandbox(pg!, { orgId: NEIGHBOUR, templateId: TPL, hostId }, { state: 'running' });
  sbxIds.push(id);
  await pg!`UPDATE sandboxes SET cpu = ${cpu}, ram_mb = ${ram}, disk_gb = ${disk} WHERE id = ${id}`;
  await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated + ${cpu},
                             ram_allocated_mb = ram_allocated_mb + ${ram},
                             disk_allocated_gb = disk_allocated_gb + ${disk}
             WHERE id = ${hostId}`;
}

/**
 * Stand-in host agent: flips every pending command on `hosts` to `status`.
 * migrateSandbox blocks on host_commands reaching a terminal status, so without
 * one of these the migrate just sits on its 10-minute deadline.
 */
function fakeAgent(hosts: string[], status: 'done' | 'failed') {
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      await pg!`UPDATE host_commands SET status = ${status}, finished_at = now()
                 WHERE host_id = ANY(${hosts}) AND status IN ('pending', 'running')`;
      await Bun.sleep(20);
    }
  })();
  return async () => { stop = true; await loop; };
}

// Deadline sits just under bun's 5 s per-test timeout so a regression reports
// WHICH transition never happened rather than an anonymous harness timeout.
async function waitUntil(what: string, fn: () => Promise<boolean>, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const sbxRow = async (id: string) =>
  (await pg!`SELECT state, host_id, metadata, relocation_origin_host_id FROM sandboxes WHERE id = ${id}`)[0] as any;

const hostAlloc = async (id: string) =>
  (await pg!`SELECT cpu_allocated AS cpu, ram_allocated_mb AS ram, disk_allocated_gb AS disk,
                    gpu_allocated AS gpus
               FROM hosts WHERE id = ${id}`)[0] as any;

const cmdOps = async (hostId: string): Promise<string[]> =>
  (await pg!`SELECT op FROM host_commands WHERE host_id = ${hostId} ORDER BY created_at`).map((r: any) => r.op);

const commandPayload = async (hostId: string, op: string): Promise<any> =>
  (await pg!`SELECT payload FROM host_commands WHERE host_id = ${hostId} AND op = ${op}
             ORDER BY created_at DESC LIMIT 1`)[0]?.payload;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  ORG = await makeOrg(pg);
  NEIGHBOUR = await makeOrg(pg);
  TPL = await makeTemplate(pg);
});

afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const h of hostIds) {
    await pg`DELETE FROM host_commands WHERE host_id = ${h}`;
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  if (TPL) await pg`DELETE FROM templates WHERE id = ${TPL}`;
  if (ORG) await cleanupOrg(pg, ORG);
  if (NEIGHBOUR) await cleanupOrg(pg, NEIGHBOUR);
  await pg.end();
});

describe('cross-host resume: the migrate actually runs', () => {
  dbTest('THE DEAD PATH: a stopped box on a lost host lands on the target and is started there', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src);
    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      const res = await resume(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ state: 'migrating', host_id: tgt });

      // The only outcome that proves the migrate ran end to end: the row moved
      // hosts and a start was queued on the NEW host. Pre-setting 'migrating'
      // made migrateSandbox refuse at its state guard, so host_id never moved.
      // Wait for the COMMAND, not the state. /resume's migrate path sets
      // state='starting' and only THEN enqueues sandbox.start, so waiting on the
      // state and immediately reading the command list races that gap — the test
      // saw ["sandbox.fetch_snap"] and failed every deploy on 2026-08-07.
      await waitUntil('the start to be queued on the target', async () => {
        const r = await sbxRow(id);
        return !!r && r.host_id === tgt && r.state === 'starting'
          && (await cmdOps(tgt)).includes('sandbox.start');
      });
      expect(await cmdOps(tgt)).toContain('sandbox.fetch_snap');
      // The source keeps its copy until the target has resumed the box
      // (relocationOrigin.ts): no cleanup yet, and the row names where it came from.
      expect(await cmdOps(src)).not.toContain('sandbox.delete_dir');
      expect((await sbxRow(id)).relocation_origin_host_id).toBe(src);
      // The target reports it running: now the source's copy is released.
      await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
      const { releaseRelocationOrigin } = await import('../relocationOrigin');
      expect(await releaseRelocationOrigin(id, tgt)).toBe(src);
      expect((await sbxRow(id)).relocation_origin_host_id).toBeNull();
      expect(await commandPayload(src, 'sandbox.delete_dir')).toMatchObject({
        sandboxId: id,
        expectedCaptureToken: `cmd_capture_${id}`,
      });
      // migrateSandbox's claim stamps this, so its presence is the state
      // transition that used to be impossible.
      expect((await sbxRow(id)).metadata?.migratingSince).toBeGreaterThan(0);
    } finally {
      await agent();
    }
  });

  dbTest('a SUCCESSFUL migrate keeps the target booking — the capacity is genuinely in use', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true });
    await neighbour(tgt, 5, 4096, 30);
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });
    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the migrate to finish', async () => (await sbxRow(id)).state === 'starting');
      await Bun.sleep(150);   // let any (wrong) release land before asserting
      // Booked exactly once, on top of the neighbour already there, and NOT
      // handed back: the VM is about to run on the target.
      expect(await hostAlloc(tgt)).toMatchObject({ cpu: 9, ram: 12288, disk: 50 });
    } finally {
      await agent();
    }
  });
});

describe('cross-host resume of an app\'s VM, woken by a visit (apps/sleep.ts)', () => {
  dbTest('its start is queued on the target only while the app may still be woken; one that cannot be queued leaves the VM stopped', async () => {
    await setConfig(K.APPS_ENABLED, true, 'resume-migrate-test');
    await setConfig(K.ORG_OVERRIDES, { [ORG]: { apps: 5 } }, 'resume-migrate-test');
    try {
      for (const end of ['started', 'app stopped', 'not queued', 'sleep turned off after its claim', 'moved on to another host']) {
        const fam = uniqFamily();
        const src = await readyHost(fam, { alive: false });
        const tgt = await readyHost(fam, { alive: true });
        const id = await stoppedSbx(src);
        const a = `app_${id.slice(4)}`;
        await pg!`UPDATE sandboxes SET auto_resume = false, metadata = ${pg!.json({ app_id: a })} WHERE id = ${id}`;
        await pg!`INSERT INTO apps (id, org_id, slug, source, port, sleep_after_minutes, current_sandbox_id, current_deployment_id)
                  VALUES (${a}, ${ORG}, ${`m-${id.slice(-10).toLowerCase()}`}, ${pg!.json({ kind: 'image', image: 'web:1' })}, 80, 5, ${id}, ${`dpl_${a}`})`;
        await pg!`INSERT INTO app_deployments (id, app_id, org_id, seq, source, sandbox_id, status)
                  VALUES (${`dpl_${a}`}, ${a}, ${ORG}, 1, ${pg!.json({ kind: 'image', image: 'web:1' })}, ${id}, 'live')`;
        await pg!`UPDATE templates SET app_id = ${a} WHERE id = (SELECT template_id FROM sandboxes WHERE id = ${id})`;
        const edge = new Hono<{ Variables: { auth: any } }>();
        edge.use('*', async (c, next) => { c.set('auth', { role: 'host', hostId: src, orgId: 'org_admin', apiKeyId: 'k' }); await next(); });
        edge.route('/v1/sandboxes', sandboxesRoute);
        await arm(tgt);
        const at = [src, tgt];
        const migrate = migration.migrateSandbox;
        const move = spyOn(migration, 'migrateSandbox').mockImplementation(async (sandboxId, opts) => {
          const moved = await migrate(sandboxId, opts);
          if (end === 'moved on to another host') {
            at.push(await readyHost(fam));
            await migrate(sandboxId, { targetHostId: at[2]! });
          }
          if (end === 'sleep turned off after its claim') {
            // The next transaction is the one that publishes the start.
            const transaction = db.transaction.bind(db) as any;
            const publish = spyOn(db, 'transaction').mockImplementationOnce((async (...args: any[]) => {
              publish.mockRestore();
              expect((await sbxRow(id)).state).toBe('starting');
              await pg!`UPDATE apps SET sleep_after_minutes = 0 WHERE id = ${a}`;
              return transaction(...args);
            }) as any);
          }
          return moved;
        });
        const res = await edge.request(`/v1/sandboxes/${id}/resume`, { method: 'POST' });
        expect(await res.json()).toMatchObject({ state: 'migrating', host_id: tgt });
        // The move waits for its hosts, which answer only from here.
        if (end === 'app stopped') await pg!`UPDATE apps SET stopped_at = now() WHERE id = ${a}`;
        const enqueue = policy.enqueueHostCommand;
        const queue = spyOn(policy, 'enqueueHostCommand').mockImplementation(async (cmd, ex) => {
          if (end === 'not queued' && cmd.op === 'sandbox.start') throw new Error('the database is away');
          return enqueue(cmd, ex);
        });
        const agent = fakeAgent(at, 'done');
        try {
          if (end === 'started') await waitUntil('its start', async () => (await cmdOps(tgt)).includes('sandbox.start'));
          else {
            await waitUntil('the move', async () => (await sbxRow(id)).host_id === at.at(-1));
            await Bun.sleep(150);   // past the start that must not follow
          }
          expect((await hostAlloc(tgt)).cpu).toBe(end === 'started' ? 1 : 0);
          expect(await sbxRow(id)).toMatchObject({ host_id: at.at(-1), state: end === 'started' ? 'starting' : 'stopped' });
          expect((await cmdOps(tgt)).includes('sandbox.start')).toBe(end === 'started');
        } finally { await agent(); queue.mockRestore(); move.mockRestore(); }
      }
    } finally {
      await pg!`DELETE FROM apps WHERE org_id = ${ORG}`;
      await resetConfig(K.APPS_ENABLED, 'resume-migrate-test');
      await resetConfig(K.ORG_OVERRIDES, 'resume-migrate-test');
    }
  });
});

describe('cross-host resume: a LIVE host that cannot resume this box', () => {
  // PRODUCTION 2026-08-07 16:09. A stopped box's guest address had been handed
  // to a new sandbox while it was stopped (the host-agent rebuilt its IP pool
  // from live hypervisors only — fixed separately in reserveIPsFromStoppedSnaps).
  // The host then correctly REFUSED to double-allocate, because a duplicate
  // guest IP is the 2026-08-05 outage: DNS resolves, TCP dies, and the user
  // reads it as "no internet".
  //
  //   sandbox.start                FAILED   guest IP 10.42.1.15 is now held by …
  //   sandbox.start                FAILED   (again)
  //   sandbox.restore_from_backup  DONE     (38s)
  //
  // reclaimGuestIP's comment names the intended recovery — "recoverable in one
  // /start (the scheduler can place it on another host)" — but the re-placement
  // was gated on the host being DEAD, so a conflict on a HEALTHY host just
  // failed. The tenant's client then fell back to restoring the FILESYSTEM from
  // a backup: the box came back cold and the guest RAM in stop-snap was
  // silently discarded.
  dbTest('its address held by a live neighbour → re-placed, and the resume stays STATEFUL', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });   // ALIVE — the whole point
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src);

    // The neighbour that took the address while this box was stopped.
    const thief = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: src }, { state: 'running' });
    sbxIds.push(thief);
    await pg!`UPDATE sandboxes SET internal_ip = '10.42.1.15' WHERE id = ${thief}`;
    // stoppedSbx already installed a complete immutable S3 generation. Keep it
    // intact and set only the conflicting address, so this test exercises the
    // stateful cross-host path rather than a descriptor-less compatibility row.
    await pg!`UPDATE sandboxes SET internal_ip = '10.42.1.15' WHERE id = ${id}`;

    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      const res = await resume(id);

      // Assert the DECISION, synchronously, exactly as the DEAD PATH test does.
      // /resume answers 'migrating' with the chosen target the moment it decides
      // the source cannot take the start — that IS the behaviour under test.
      // Waiting on the async migrate's downstream commands instead makes the
      // test a race against a multi-round-trip pipeline and bun's 5s per-test
      // budget; the DEAD PATH test above already pins that the pipeline runs.
      expect(res.status).toBe(200);
      expect(await res.json(), 'a held address must re-place the box, not fail it')
        .toMatchObject({ state: 'migrating', host_id: tgt });

      // And the cold path — the one that discards the guest RAM — is never taken.
      expect(await cmdOps(src)).not.toContain('sandbox.restore_from_backup');
      expect(await cmdOps(tgt)).not.toContain('sandbox.restore_from_backup');
    } finally {
      await agent();
    }
  });

  dbTest('a free address on a live host still resumes IN PLACE — no needless migration', async () => {
    // The guard must be narrow. Re-placing every resume would move memory images
    // across the network for no reason and burn capacity on the target.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src);
    await pg!`UPDATE sandboxes SET internal_ip = '10.42.1.77' WHERE id = ${id}`;

    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      const res = await resume(id);
      expect(res.status).toBe(200);
      const r = await sbxRow(id);
      expect(r.host_id, 'nothing is holding its address — it must stay put').toBe(src);
    } finally {
      await agent();
    }
  });

  dbTest('legacy descriptor-less refs fall back to source transfer, never unpinned S3', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src);
    await pg!`
      UPDATE sandboxes SET
        internal_ip = '10.42.1.45',
        snap_refs_descriptor_key = NULL,
        snap_refs_descriptor_etag = NULL,
        snap_refs_generation = NULL
      WHERE id = ${id}`;
    const thief = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: src }, { state: 'running' });
    sbxIds.push(thief);
    await pg!`UPDATE sandboxes SET internal_ip = '10.42.1.45' WHERE id = ${thief}`;

    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      expect((await resume(id)).status).toBe(200);
      await waitUntil('legacy snapshot source transfer', async () => (await cmdOps(src)).includes('sandbox.transfer'));
      expect(await cmdOps(tgt)).not.toContain('sandbox.fetch_snap');
    } finally {
      await agent();
    }
  });

  dbTest('a STOPPED neighbour on the same address does not trigger a migration', async () => {
    // stoppedIPOwner is a set of claimants. Two stopped boxes sharing one
    // address is ordinary; either can resume while no live VM has consumed it.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src);
    const other = await stoppedSbx(src);
    await pg!`UPDATE sandboxes SET internal_ip = '10.42.1.31' WHERE id IN (${id}, ${other})`;

    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      expect((await resume(id)).status).toBe(200);
      // The old test read host_id immediately and passed while the route's
      // fire-and-forget migrate had already started. Wait past that decision
      // window and assert the target never received transfer work.
      await Bun.sleep(200);
      expect((await sbxRow(id)).host_id).toBe(src);
      expect(await cmdOps(tgt)).not.toContain('sandbox.fetch_snap');
      expect(await cmdOps(tgt)).not.toContain('sandbox.transfer');
    } finally {
      await agent();
    }
  });
});

describe('cross-host resume: a LIVE but full source, and a snapshot that is not off-host yet', () => {
  // DEV 2026-10-16, lifecycle.pause_resume, 1 run in 4: pause → 200, resume one
  // second later → 200 'migrating' (the source was full), then
  //   [resume] async migrate+start …: sandbox … has no usable cross-host snapshot
  // 30 s later and the box was back in 'stopped'. The caller had its 200 and
  // waited for a 'running' that could never come. A box paused a moment ago has
  // not uploaded its stop-snapshot yet, and S3 is the only way between hosts.
  const saturate = (hostId: string) =>
    pg!`UPDATE hosts SET metadata = metadata || '{"cpu_used_pct": 99}'::jsonb WHERE id = ${hostId}`;

  dbTest('no off-host snapshot and no upload in flight: 503 relocation_snapshot_pending, nothing moves', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });
    const tgt = await readyHost(fam, { alive: true });
    const id = await stoppedSbx(src, { refs: false, cpu: 2, ram: 4096, disk: 10 });
    await saturate(src);
    const before = await hostAlloc(tgt);
    const agent = fakeAgent([src, tgt], 'done');
    try {
      await arm(tgt);
      const res = await resume(id);
      expect(res.status, 'a move that cannot happen must not be answered 200').toBe(503);
      expect(await res.json()).toMatchObject({ code: 'relocation_snapshot_pending', state: 'stopped' });
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      const row = await sbxRow(id);
      expect(row).toMatchObject({ host_id: src, state: 'stopped' });
      expect(row.metadata?.migratingSince, 'migrateSandbox must never have claimed it').toBeUndefined();
      expect(await hostAlloc(tgt)).toMatchObject(before);
      expect(await cmdOps(tgt)).toEqual([]);
    } finally {
      await agent();
    }
  });

  dbTest('an upload that lands during the bounded wait: the move proceeds with the refs as they are now', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: true });
    const tgt = await readyHost(fam, { alive: true });
    // A real stop-snapshot generation, then make it look like the upload of the
    // stop that just happened has not landed yet.
    const id = await stoppedSbx(src, { cpu: 2, ram: 4096, disk: 10 });
    const refs = (await pg!`SELECT snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_descriptor_key
                              FROM sandboxes WHERE id = ${id}`)[0] as any;
    await pg!`UPDATE sandboxes SET stopped_at = now() - interval '5 seconds',
                     snap_refs_uploaded_at = now() - interval '1 hour' WHERE id = ${id}`;
    await saturate(src);
    const agent = fakeAgent([src, tgt], 'done');
    const landed = (async () => {
      await Bun.sleep(400);
      await pg!`UPDATE sandboxes SET snap_refs_uploaded_at = now() WHERE id = ${id}`;
    })();
    try {
      await arm(tgt);
      const res = await resume(id);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ state: 'migrating', host_id: tgt });
      await waitUntil('the start to be queued on the target', async () =>
        (await cmdOps(tgt)).includes('sandbox.start'));
      const start = await commandPayload(tgt, 'sandbox.start');
      expect(start?.snapRefs, 'the start must carry the refs that landed during the wait').toMatchObject({
        rootfsManifestKey: refs.snap_refs_rootfs_key, memManifestKey: refs.snap_refs_mem_key,
        descriptorKey: refs.snap_refs_descriptor_key,
      });
    } finally {
      await landed;
      await agent();
    }
  });

  dbTest('a source past its RAW ram line but inside the ram_alloc_ratio headroom takes its own box back', async () => {
    // reserveCapacity() admits a resident start up to ram_total × ram_alloc_ratio
    // when measured memory is healthy (#1596). /resume compared against the raw
    // total, so a box living on such a host was pushed across hosts for nothing.
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'sandboxes.resume-migrate.int');
    try {
      const fam = uniqFamily();
      const src = await readyHost(fam, { alive: true });
      const tgt = await readyHost(fam, { alive: true });
      await neighbour(src, 1, 260_000, 1);   // raw free 2,144 MB; at 1.3 there are ~80 GB
      await pg!`UPDATE hosts SET metadata = metadata || '{"mem_used_pct": 40}'::jsonb WHERE id = ${src}`;
      const id = await stoppedSbx(src, { cpu: 2, ram: 8192, disk: 10 });
      const agent = fakeAgent([src, tgt], 'done');
      try {
        await arm(tgt);
        const res = await resume(id);
        expect(res.status).toBe(200);
        await Bun.sleep(200);   // past the decision window of a (wrong) fire-and-forget move
        expect((await sbxRow(id)).host_id, 'the source can take it: no move').toBe(src);
        expect(await cmdOps(tgt)).not.toContain('sandbox.fetch_snap');
      } finally {
        await agent();
      }
    } finally {
      await resetConfig(K.RAM_ALLOC_RATIO, 'sandboxes.resume-migrate.int');
    }
  });
});

describe('cross-host resume: a failed migrate must not eat the target', () => {
  dbTest('a dead source without fresh off-host refs stays stopped', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true, s3: true });
    const id = await stoppedSbx(src, { refs: false, cpu: 4, ram: 8192, disk: 20 });
    const before = await hostAlloc(tgt);
    await arm(tgt);
    const res = await resume(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_snapshot_unavailable', state: 'stopped' });
    expect(await sbxRow(id)).toMatchObject({ host_id: src, state: 'stopped' });
    expect(await hostAlloc(tgt)).toMatchObject(before);
    expect(await cmdOps(tgt)).toEqual([]);
  });

  dbTest('a dead source with descriptor-less refs is refused without S3 fetch', async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true, s3: true });
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });
    await pg!`
      UPDATE sandboxes SET
        snap_refs_descriptor_key = NULL,
        snap_refs_descriptor_etag = NULL,
        snap_refs_generation = NULL
      WHERE id = ${id}`;
    const before = await hostAlloc(tgt);
    await arm(tgt);
    const res = await resume(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_snapshot_unavailable', state: 'stopped' });
    expect(await hostAlloc(tgt)).toMatchObject(before);
    expect(await cmdOps(tgt)).not.toContain('sandbox.fetch_snap');
  });

  dbTest('a dead source with no S3-capable target is refused before booking', async () => {
    // A dead source cannot provide rsync, and this target cannot fetch CAS refs.
    // Reject it before schedule() books capacity or migrateSandbox starts work.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false, s3: false });
    const tgt = await readyHost(fam, { alive: true, s3: false });
    await neighbour(tgt, 7, 2048, 11);
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });
    const before = await hostAlloc(tgt);
    await arm(tgt);
    const res = await resume(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    // Released, not over-released: the neighbour's 7/2048/11 is someone else's
    // running VM and must survive untouched.
    expect(await hostAlloc(tgt)).toMatchObject(before);

    const row = await sbxRow(id);
    expect(row.host_id).toBe(src);
    expect(row.metadata?.migratingSince).toBeUndefined();
    expect(await cmdOps(tgt)).toEqual([]);
  });

  dbTest('MID-FLIGHT failure (transfer never completes): nothing stays booked', async () => {
    // Refs are present and fresh, so the fast path is taken and the fetch is
    // dispatched — then everything the agent touches fails. migrateSandbox gets
    // as far as the rsync fallback and throws on the transfer deadline, which is
    // a failure AFTER real work, not a refusal at the gate.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true });
    await neighbour(tgt, 1, 1024, 5);
    const id = await stoppedSbx(src, { cpu: 2, ram: 4096, disk: 10 });
    const before = await hostAlloc(tgt);
    const agent = fakeAgent([src, tgt], 'failed');
    try {
      await arm(tgt);
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the fetch + transfer to be attempted', async () =>
        (await cmdOps(tgt)).includes('sandbox.fetch_snap') && (await cmdOps(src)).includes('sandbox.transfer'));
      await waitUntil('the resume to roll back', async () => (await sbxRow(id)).state === 'stopped');
      expect(await hostAlloc(tgt)).toMatchObject(before);
      const row = await sbxRow(id);
      expect(row.state).toBe('stopped');
      expect(row.host_id).toBe(src);
      expect(await cmdOps(tgt)).not.toContain('sandbox.start');   // never started on the target
    } finally {
      await agent();
    }
  });

  dbTest('REFUSED BEFORE the claim (cross-region target): nothing stays booked', async () => {
    // The other shape of refusal. crossHostTransferRefusal fires from inside
    // migrateSandbox's claim; the region gate fires BEFORE it, so the sandbox
    // never becomes 'migrating' at all.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const tgt = await readyHost(fam, { alive: true });
    await neighbour(tgt, 2, 256, 3);
    await pg!`UPDATE hosts SET region = 'other-dc' WHERE id = ${tgt}`;
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });
    const before = await hostAlloc(tgt);
    await arm(tgt);
    expect((await resume(id)).status).toBe(200);

    await waitUntil('the resume to roll back', async () => (await sbxRow(id)).state === 'stopped');
    expect(await hostAlloc(tgt)).toMatchObject(before);
    const row = await sbxRow(id);
    expect(row.host_id).toBe(src);
    expect(row.metadata?.migratingSince).toBeUndefined();   // refused at the gate, before the claim
    expect(await cmdOps(tgt)).toEqual([]);                  // not a byte was asked for
  });

  dbTest('nothing is booked when no candidate exists — the box just stays put', async () => {
    // The empty case: the only family peer has no capacity at all, so schedule()
    // returns null. The route must roll back to stopped and must not let the
    // scheduler's inline capacity reconciliation ghost-book the temporary
    // `starting` claim onto the dead source.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false });
    const peer = await readyHost(fam, { alive: true });
    await pg!`UPDATE hosts SET cpu_total = 0, ram_total_mb = 0, disk_total_gb = 0 WHERE id = ${peer}`;
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });

    const res = await resume(id);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    await Bun.sleep(150);
    expect((await sbxRow(id)).host_id).toBe(src);
    expect(await cmdOps(peer)).toEqual([]);
    expect(await hostAlloc(src)).toMatchObject({ cpu: 0, ram: 0, disk: 0 });
  });
});

describe('cross-host resume: another start or an archive beside the move', () => {
  // A box left starting counts against the organization's pool.
  afterEach(async () => { if (pg) await pg`UPDATE sandboxes SET state = 'stopped' WHERE org_id = ${ORG} AND state = 'starting'`; });
  /** Runs `before` right before the real move and `after` right behind it. */
  const beside = (o: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }) => {
    const real = migration.migrateSandbox;
    return spyOn(migration, 'migrateSandbox').mockImplementation(async (id, opts) => {
      await o.before?.();
      const moved = await real(id, opts);
      await o.after?.();
      return moved;
    });
  };
  /** A box whose host was last heard from 45 s ago: a /resume moves it (after 30 s), a /start still goes there (up to 60 s). */
  const quietSource = async () => {
    const fam = uniqFamily();
    const src = await readyHost(fam);
    const tgt = await readyHost(fam);
    const id = await stoppedSbx(src, { cpu: 2, ram: 4096, disk: 10 });
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '45 seconds' WHERE id = ${src}`;
    await arm(tgt);
    return { src, tgt, id, fam };
  };
  /** The moves begun so far have ended, and what this resume does next had its time. */
  const ended = async (move: { mock: { results: Array<{ value: any }> } }) => {
    await waitUntil('the move to begin', async () => move.mock.results.length > 0);
    await Promise.allSettled(move.mock.results.map((m) => m.value));
    await Bun.sleep(150);
  };
  const starts = async (hostId: string) => (await cmdOps(hostId)).filter((op) => op === 'sandbox.start').length;

  dbTest('a start sent before the move joins this resume: one start, on the new host', async () => {
    const { src, tgt, id } = await quietSource();
    let other: Response | undefined;
    const move = beside({ before: async () => { other = await start(id); } });
    const agent = fakeAgent([src, tgt], 'done');
    try {
      expect(await (await resume(id)).json()).toMatchObject({ state: 'migrating', host_id: tgt });
      await waitUntil('the start on the target', async () => await starts(tgt) > 0);
      expect(await sbxRow(id)).toMatchObject({ state: 'starting', host_id: tgt });
      expect([await starts(src), await starts(tgt)]).toEqual([0, 1]);
      expect(other!.status).toBe(202);
    } finally { await agent(); move.mockRestore(); }
  });

  dbTest('its archive was waiting for the old host: taken back once, and the box is moved and started on the new one', async () => {
    const { src, tgt, id } = await quietSource();
    expect((await archive(id)).status).toBe(200);
    const agent = fakeAgent([tgt], 'done');
    try {
      expect(await (await resume(id)).json()).toMatchObject({ state: 'migrating', host_id: tgt });
      await waitUntil('its start on the target', async () => await starts(tgt) > 0);
      expect(await sbxRow(id)).toMatchObject({ state: 'starting', host_id: tgt });
      expect(await pg!`SELECT op, status FROM host_commands WHERE host_id = ${src}`).toMatchObject([{ op: 'sandbox.archive', status: 'cancelled' }]);
      expect(await cmdOps(tgt)).toEqual(['sandbox.fetch_snap', 'sandbox.start']);
    } finally { await agent(); }
  });

  dbTest('a start that took the box after this resume lost its claim keeps it: the move is refused and writes nothing', async () => {
    const { src, tgt, id } = await quietSource();
    const move = beside({ before: async () => {
      await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;   // as the reconciler takes a stale claim back
      expect((await start(id)).status).toBe(200);
    } });
    try {
      expect((await resume(id)).status).toBe(200);
      await ended(move);
      expect((await hostAlloc(tgt)).cpu).toBe(0);
      expect(await sbxRow(id)).toMatchObject({ state: 'starting', host_id: src });
      expect(await cmdOps(tgt)).toEqual([]);
    } finally { move.mockRestore(); }
  });

  dbTest('another move that took the box right after this one: no start on the host it left again', async () => {
    const { src, tgt, id, fam } = await quietSource();
    const hosts = [src, tgt], real = migration.migrateSandbox;
    let third = '';
    const move = beside({ after: async () => {
      hosts.push(third = await readyHost(fam));
      await real(id, { targetHostId: third });
    } });
    const agent = fakeAgent(hosts, 'done');
    try {
      expect((await resume(id)).status).toBe(200);
      await ended(move);
      expect(await sbxRow(id)).toMatchObject({ state: 'stopped', host_id: third });
      expect([await starts(tgt), await starts(third)]).toEqual([0, 0]);
    } finally { await agent(); move.mockRestore(); }
  });

  dbTest('a move that failed and could not put the box back itself: this resume does', async () => {
    const { src, tgt, id } = await quietSource();
    const move = spyOn(migration, 'migrateSandbox').mockImplementation(async () => {
      await pg!`UPDATE sandboxes SET state = 'migrating' WHERE id = ${id}`;
      throw new Error('the database went away');
    });
    try {
      expect((await resume(id)).status).toBe(200);
      await ended(move);
      expect(await sbxRow(id)).toMatchObject({ state: 'stopped', host_id: src });
    } finally { move.mockRestore(); }
  });

  for (const [what, lands] of [['landed', true], ['did not land', false]] as const) {
    dbTest(`the answer to the start's commit is lost, and it ${what}: its room is ${lands ? 'booked' : 'not'}`, async () => {
      const { src, tgt, id } = await quietSource();
      let tried = false;
      const move = beside({ after: async () => {
        const transaction = db.transaction.bind(db) as any;
        const publish = spyOn(db, 'transaction').mockImplementationOnce((async (run: any, ...o: any[]) => {
          publish.mockRestore();
          const lost = () => { tried = true; throw new Error('write CONNECTION_CLOSED'); };
          await transaction(async (tx: any) => { const r = await run(tx); if (!lands) lost(); return r; }, ...o);
          lost();
        }) as any);
      } });
      const agent = fakeAgent([src, tgt], 'done');
      try {
        expect((await resume(id)).status).toBe(200);
        await waitUntil('the commit', async () => tried);
        await Bun.sleep(150);   // past a release that must not follow
        expect(await sbxRow(id)).toMatchObject({ state: lands ? 'starting' : 'stopped', host_id: tgt });
        expect([await starts(tgt), (await hostAlloc(tgt)).cpu]).toEqual(lands ? [1, 2] : [0, 0]);
      } finally { await agent(); move.mockRestore(); }
    });
  }

  for (const warm of [false, true]) {
    dbTest(`nothing is booked on the new host${warm ? ', one that holds a warm copy,' : ''} while the copy travels, and once when the box starts there`, async () => {
      const { src, tgt, id } = await quietSource();
      await neighbour(tgt, 1, 512, 2);
      if (warm) await pg!`INSERT INTO sandbox_replicas (sandbox_id, host_id, snap_version) SELECT id, ${tgt}, snap_version FROM sandboxes WHERE id = ${id}`;
      const seen: number[] = [];
      const look = async () => { seen.push((await hostAlloc(tgt)).cpu); await reconcileHostCapacity(); seen.push((await hostAlloc(tgt)).cpu); };
      const move = beside({ before: look, after: look });
      const agent = fakeAgent([src, tgt], 'done');
      try {
        expect((await resume(id)).status).toBe(200);
        await waitUntil('its start', async () => (await starts(tgt)) > 0);
        await look();
        expect(seen).toEqual([1, 1, 1, 1, 3, 3]);
      } finally {
        await agent(); move.mockRestore();
        await pg!`DELETE FROM sandbox_replicas WHERE sandbox_id = ${id}`;
      }
    });
  }

  dbTest('the new host filled up during the copy: the box stays stopped there and says why, and starts once there is room', async () => {
    const { src, tgt, id } = await quietSource();
    const move = beside({ after: () => neighbour(tgt, 64, 512, 2) });
    const agent = fakeAgent([src, tgt], 'done');
    const said = async () => (await pg!`SELECT error_message AS e FROM sandboxes WHERE id = ${id}`)[0]!.e;
    try {
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the resume to end', async () => !!await said());
      expect([await starts(tgt), (await hostAlloc(tgt)).cpu, await said()]).toEqual([0, 64, expect.stringContaining('no room')]);
      expect(await sbxRow(id)).toMatchObject({ state: 'stopped', host_id: tgt });
      await pg!`UPDATE sandboxes SET state = 'stopped' WHERE host_id = ${tgt} AND org_id = ${NEIGHBOUR}`;
      await reconcileHostCapacity();
      await pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${tgt}`;   // no live box: no recompute of it
      await arm(tgt);
      expect((await start(id)).ok).toBe(true);
      expect([await starts(tgt), (await hostAlloc(tgt)).cpu]).toEqual([1, 2]);
    } finally { await agent(); move.mockRestore(); }
  });

  dbTest('the new host was full, and another start takes the box before this resume has ended: that start keeps the room it booked', async () => {
    const { src, tgt, id } = await quietSource();
    await neighbour(tgt, 1, 512, 2);
    const warn = spyOn(console, 'warn');
    const move = beside({ after: async () => {
      await pg!`UPDATE hosts SET cpu_allocated = 64 WHERE id = ${tgt}`;
      const transaction = db.transaction.bind(db) as any;
      const publish = spyOn(db, 'transaction').mockImplementationOnce((async (...a: any[]) => {
        publish.mockRestore();
        try { return await transaction(...a); } catch (e) {
          // Refused, and the box is stopped there: room comes free, and its owner starts it.
          await pg!`UPDATE hosts SET cpu_allocated = 1 WHERE id = ${tgt}`;
          await arm(tgt);
          expect((await start(id)).ok).toBe(true);
          await pg!`DELETE FROM host_recent_reservations WHERE host_id = ${tgt}`;   // as 15 seconds later
          throw e;
        }
      }) as any);
    } });
    const agent = fakeAgent([src, tgt], 'done');
    try {
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the resume to end', async () => warn.mock.calls.some(([m]) => String(m).startsWith('[resume]') && String(m).includes(id)));
      await Bun.sleep(100);   // past the write that ends it
      expect([await starts(tgt), (await hostAlloc(tgt)).cpu]).toEqual([1, 3]);
      expect(await sbxRow(id)).toMatchObject({ state: 'starting', host_id: tgt });
    } finally { await agent(); move.mockRestore(); warn.mockRestore(); }
  });

  dbTest('a slow move the reconciler gave up on, and a second resume of the box to the same host: one start, booked once', async () => {
    const { src, tgt, id } = await quietSource();
    await neighbour(tgt, 1, 512, 2);
    let calls = 0;
    const move = beside({ before: async () => {
      if (++calls > 1) return;
      await pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`;
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the second one to start it', async () => (await starts(tgt)) > 0);
    } });
    const agent = fakeAgent([src, tgt], 'done');
    try {
      expect((await resume(id)).status).toBe(200);
      await waitUntil('the second move', async () => calls > 1);
      await ended(move);
      expect([calls, await starts(tgt), (await hostAlloc(tgt)).cpu]).toEqual([2, 1, 3]);
      expect(await sbxRow(id)).toMatchObject({ state: 'starting', host_id: tgt });
    } finally { await agent(); move.mockRestore(); }
  });

  dbTest('a read that fails once the new host is chosen: the box is given back, and nothing is booked', async () => {
    const { src, tgt, id } = await quietSource();
    const select = db.select.bind(db) as any;
    let asked = false;
    const spy = spyOn(db, 'select').mockImplementation(((fields: any) => {
      if (Object.keys(fields ?? {}).join() !== 'publicIp,internalIp') return select(fields);
      spy.mockRestore();
      const gone = { from: () => gone, where: () => gone, limit: async () => {
        asked = true;
        throw new Error('write CONNECTION_CLOSED');
      } };
      return gone;
    }) as any);
    try { expect((await resume(id)).status).toBe(500); } finally { spy.mockRestore(); }
    expect([asked, (await hostAlloc(tgt)).cpu]).toEqual([true, 0]);
    expect(await sbxRow(id)).toMatchObject({ state: 'stopped', host_id: src });
  });

  /** This resume has read the box; before its claim can have the row, `change` (an UPDATE's SET) commits. */
  const resumeAcross = async (id: string, change: any) => {
    const held = await pg!.reserve();
    try {
      await held`BEGIN`;
      await held`UPDATE sandboxes SET ${change} WHERE id = ${id}`;
      const answer = resume(id);
      await waitUntil('its claim to wait for the row', async () => (await pg!`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%unarchiving%'`).length > 0);
      await held`COMMIT`;
      return await answer;
    } finally { held.release(); }
  };

  // The archive removed the files from the host. Judged as the stopped box it was, a refusal or a failed move wrote
  // 'stopped' on a host that has nothing to start.
  for (const [what, refs] of [['with a snapshot', true], ['from its tarball alone', false]] as const) {
    dbTest(`archived while this resume reads it: it is restored on the new host and started there, ${what}`, async () => {
      const { src, tgt, id } = await quietSource();
      if (!refs) await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = null, snap_refs_mem_key = null, snap_refs_generation = null WHERE id = ${id}`;
      const agent = fakeAgent([src, tgt], 'done');
      try {
        const answer = await resumeAcross(id, pg!`state = 'archived', archived_at = now(), archive_s3_key = ${`archives/${id}.tar.zst`}`);
        expect([answer.status, (await sbxRow(id)).state, (await sbxRow(id)).host_id]).toEqual([200, 'starting', tgt]);
        expect([await cmdOps(src), await cmdOps(tgt)]).toEqual([[], ['sandbox.unarchive', 'sandbox.start']]);
        expect(await commandPayload(tgt, 'sandbox.unarchive')).toMatchObject({ s3Key: `archives/${id}.tar.zst` });
      } finally { await agent(); }
    });
  }

  dbTest('archived while this resume reads it, and the row cannot be read again: it stays archived', async () => {
    const { id } = await quietSource();
    const select = db.select.bind(db) as any;
    let failed = false;
    const spy = spyOn(db, 'select').mockImplementation(((...fields: any[]) => {
      const q = select(...fields);
      const from = q.from.bind(q);
      q.from = (t: any) => {
        const f = from(t), where = f.where.bind(f);
        f.where = (...w: any[]) => {
          const r = where(...w), limit = r.limit.bind(r);
          r.limit = async (n: number) => {
            const rows = await limit(n);
            if (!failed && rows[0]?.state === 'unarchiving') { failed = true; throw new Error('write CONNECTION_CLOSED'); }
            return rows;
          };
          return r;
        };
        return f;
      };
      return q;
    }) as any);
    try { expect((await resumeAcross(id, pg!`state = 'archived'`)).status).toBe(500); } finally { spy.mockRestore(); }
    expect([failed, (await sbxRow(id)).state]).toEqual([true, 'archived']);
  });

  dbTest('restored and stopped again while this resume reads it: nothing is restored over its files', async () => {
    const { src, tgt, id } = await quietSource();
    await pg!`UPDATE sandboxes SET state = 'archived', archive_s3_key = 'old.tar.zst' WHERE id = ${id}`;
    const agent = fakeAgent([src, tgt], 'done');
    try {
      expect(await (await resumeAcross(id, pg!`state = 'stopped'`)).json()).toMatchObject({ state: 'migrating', host_id: tgt });
      await waitUntil('its start on the target', async () => (await starts(tgt)) > 0);
      expect([...await cmdOps(src), ...await cmdOps(tgt)]).not.toContain('sandbox.unarchive');
    } finally { await agent(); }
  });

  for (const [what, other, state, op] of [
    ['a start', start, 'starting', 'sandbox.start'],
    ['an archive', archive, 'archiving', 'sandbox.archive'],
  ] as const) {
    dbTest(`${what} that took the box right after the move keeps it: this resume queues no start of its own`, async () => {
      const { src, tgt, id } = await quietSource();
      let booked = -1;
      const move = beside({ after: async () => {
        expect((await other(id)).status).toBeLessThan(300);
        booked = (await hostAlloc(tgt)).cpu;
      } });
      const agent = fakeAgent([src, tgt], 'done');
      try {
        expect((await resume(id)).status).toBe(200);
        await ended(move);
        expect(await sbxRow(id)).toMatchObject({ state, host_id: tgt });
        expect((await cmdOps(tgt)).filter((o) => o !== 'sandbox.fetch_snap')).toEqual([op]);
        expect((await hostAlloc(tgt)).cpu, 'the room of the other one left alone').toBe(booked);
      } finally { await agent(); move.mockRestore(); }
    });
  }
});

describe('cross-host resume: concurrency', () => {
  // A start already in flight is joined (202), not refused: /resume and /start are idempotent.
  for (const state of ['starting', 'unarchiving']) {
    dbTest(`a resume observing an existing ${state} claim joins it`, async () => {
      const src = await readyHost(uniqFamily());
      const id = await stoppedSbx(src);
      await pg!`UPDATE sandboxes SET state = ${state} WHERE id = ${id}`;
      const before = await hostAlloc(src);
      const response = await resume(id);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ id, state });
      expect((await sbxRow(id)).state).toBe(state);
      expect(await hostAlloc(src)).toEqual(before);
      expect(await cmdOps(src)).toEqual([]);
    });
  }

  for (const state of ['migrating']) {
    dbTest(`a resume observing an existing ${state} claim returns the typed conflict`, async () => {
      const src = await readyHost(uniqFamily());
      const id = await stoppedSbx(src);
      await pg!`UPDATE sandboxes SET state = ${state} WHERE id = ${id}`;
      const before = await hostAlloc(src);
      const response = await resume(id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'in_progress', state });
      expect((await sbxRow(id)).state).toBe(state);
      expect(await hostAlloc(src)).toEqual(before);
      expect(await cmdOps(src)).toEqual([]);
    });
  }

  // The order CI hit on 2026-11-06, which failed a prod deploy: this resume read
  // the winner's `starting`, then the winner failed and gave the row back before
  // joinOrRefuseStart looked. Nothing to join, and the box is stopped: it must be
  // resumed, not told it is "not paused" from the row it read first.
  dbTest('a resume whose start gave its claim back goes on from the fresh row', async () => {
    const src = await readyHost(uniqFamily());
    const id = await stoppedSbx(src);
    await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${id}`;
    const select = db.select.bind(db) as any;
    const spy = spyOn(db, 'select').mockImplementation(((fields: any) => {
      const builder = select(fields);
      if (!fields?.startedAt) return builder; // only joinOrRefuseStart's fresh read
      spy.mockRestore();
      const from = builder.from.bind(builder);
      builder.from = (table: any) => {
        const query = from(table);
        const run = query.then.bind(query);
        query.then = (ok: any, no: any) => pg!`UPDATE sandboxes SET state = 'stopped' WHERE id = ${id}`.then(() => run(ok, no));
        return query;
      };
      return builder;
    }) as any);

    const response = await resume(id);
    spy.mockRestore();
    const body = (await response.json()) as any;
    expect(body.code).toBeUndefined();
    expect(response.status).toBeLessThan(300);
    expect(['starting', 'running']).toContain(body.state);
  });

  // warm-on-open pins what a caller is blocked on (db/warmOnOpen.ts): the route
  // must reach the driver with the pin on.
  dbTest('a resume runs its statements pinned for warm-on-open', async () => {
    const src = await readyHost(uniqFamily());
    const id = await stoppedSbx(src);
    await pg!`UPDATE sandboxes SET state = 'starting' WHERE id = ${id}`;
    const seen: boolean[] = [];
    const select = db.select.bind(db) as any;
    const spy = spyOn(db, 'select').mockImplementation(((fields: any) => {
      seen.push(warmPinned());
      return select(fields);
    }) as any);
    await resume(id);
    spy.mockRestore();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(warmPinned()).toBe(false);
  });

  dbTest('two simultaneous no-target resumes are serialized and book nothing', async () => {
    // The claim at the top of /resume is the serializer. One caller owns the
    // fail-closed decision; the other joins it (202), is refused while the
    // winner still holds the claim (409), or, when the winner gave the claim
    // back before it asked, takes the claim itself and fails closed the same
    // way (503: CI 2026-11-01 ran that order). Neither books the invalid
    // non-S3 target.
    const fam = uniqFamily();
    const src = await readyHost(fam, { alive: false, s3: false });
    const tgt = await readyHost(fam, { alive: true, s3: false });
    await neighbour(tgt, 3, 512, 4);
    const id = await stoppedSbx(src, { cpu: 4, ram: 8192, disk: 20 });
    const before = await hostAlloc(tgt);

    await arm(tgt);
    const [a, b] = await Promise.all([resume(id), resume(id)]);
    const winner = a.status === 503 ? a : b;
    const loser = winner === a ? b : a;
    expect(winner.status).toBe(503);
    expect([202, 409, 503]).toContain(loser.status);
    if (loser.status === 409) expect((await loser.json() as any).code).toBe('in_progress');
    if (loser.status === 503) expect(await loser.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });

    expect(await winner.json()).toMatchObject({ code: 'relocation_unavailable', state: 'stopped' });
    expect(await hostAlloc(tgt)).toMatchObject(before);
    expect((await sbxRow(id)).host_id).toBe(src);
  });
});
