// What a start restored, and when a waited start may answer 200.
//
// 1. A start that cold-boots the kept disk (the stop snapshot held no usable
//    memory image) answered 200 `running` exactly like a memory resume. 233 of
//    90,874 prod resumes in a week did this and lost every guest process with no
//    signal. The host now reports `restore` / `ramRestored` in the sandbox.start
//    result; the control plane keeps it in metadata.last_start (in the write that
//    makes the row running), records a start_ram_not_restored event, and /start
//    and /resume answer with it.
//
// 2. `?wait_for_state=running` answered 200 when its wait ran out with the box
//    still `starting` (giga chaos, a 30 s host↔CP link cut: 3 starts answered 200,
//    then their first exec got 409 sandbox_not_running). An expired wait on a box
//    still on its way is 202 + Retry-After, as the join path already answered.
//    /stop and /pause with `?wait_for_state=stopped` follow the same rule.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeHostCommand, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from './hosts';
import { sandboxesRoute } from './sandboxes';
import { restoreFieldsFromRecord, startRestoreFromResult } from '../startRestore';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { notifySandbox } from '../sandboxEvents';
import * as hostCommandPolicy from '../hostCommandPolicy';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let hostId = '';
let templateId = '';
let hostAuth: any;
let cidSeq = 0;

const hostApp = new Hono<{ Variables: { auth: any } }>();
hostApp.use('*', async (c, next) => { c.set('auth', hostAuth); await next(); });
hostApp.route('/', hostsRoute);

const userApp = new Hono<{ Variables: { auth: any } }>();
userApp.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
userApp.route('/v1/sandboxes', sandboxesRoute);

const post = (path: string) => userApp.request(`/v1/sandboxes/${path}`, { method: 'POST' });

const complete = (body: any) => {
  hostAuth = { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId, scopes: ['host:*'] };
  return hostApp.request(`/${hostId}/commands/complete`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
};

const running = (sandboxId: string, commandId: string, result?: unknown) => complete({
  commandId, status: 'done', ...(result === undefined ? {} : { result }),
  sandboxStateUpdate: { sandboxId, state: 'running', internalIp: '10.42.8.9' },
});

const lastStart = async (id: string) =>
  ((await pg!`SELECT metadata FROM sandboxes WHERE id = ${id}`)[0] as any)?.metadata?.last_start;

async function events(sandboxId: string, expectOne: boolean) {
  const deadline = Date.now() + (expectOne ? 3000 : 400);
  let rows: any[] = [];
  while (Date.now() < deadline) {
    rows = await pg!`SELECT severity, context FROM host_events
      WHERE sandbox_id = ${sandboxId} AND kind = 'start_ram_not_restored'` as any[];
    if (expectOne && rows.length) break;
    await Bun.sleep(50);
  }
  return rows;
}

/** A box the host is starting: row `starting`, its sandbox.start claimed by the host. */
async function startingBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'starting' });
  await pg!`UPDATE sandboxes SET vsock_cid = ${700_000 + cidSeq++}, stopped_at = now() - interval '1 minute'
             WHERE id = ${sandboxId}`;
  const commandId = await makeHostCommand(pg!, { hostId, sandboxId }, {
    op: 'sandbox.start', status: 'in_progress', maxAttempts: 1,
  });
  await pg!`UPDATE host_commands SET payload = ${pg!.json({ sandboxId })},
    picked_at = now(), acked_at = now() WHERE id = ${commandId}`;
  return { sandboxId, commandId };
}

/** A stopped box /start can start in place on the test host. */
async function stoppedBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'stopped' });
  // A unique guest address: two live boxes on one host with the same one is a
  // conflict /resume answers by relocating.
  const n = cidSeq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${700_000 + n}, internal_ip = ${`10.42.${9 + Math.floor(n / 200)}.${10 + (n % 200)}`},
      cpu = 1, ram_mb = 512, disk_gb = 2, region = 'test-dc',
      started_at = now() - interval '2 hours', stopped_at = now() - interval '1 hour'
    WHERE id = ${sandboxId}`;
  return sandboxId;
}

async function runningBox() {
  const sandboxId = await makeSandbox(pg!, { orgId, templateId, hostId }, { state: 'running' });
  const n = cidSeq++;
  await pg!`UPDATE sandboxes SET vsock_cid = ${700_000 + n}, internal_ip = ${`10.43.${Math.floor(n / 200)}.${10 + (n % 200)}`} WHERE id = ${sandboxId}`;
  return sandboxId;
}

/** Play the host agent: claim the next sandbox.start of `sandboxId` and complete it with `result`. */
async function hostCompletesStart(sandboxId: string, result: unknown) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const [cmd] = await pg!`SELECT id FROM host_commands
      WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start' AND status = 'pending' LIMIT 1` as any[];
    if (cmd) {
      await pg!`UPDATE host_commands SET status = 'in_progress', picked_at = now(), acked_at = now() WHERE id = ${cmd.id}`;
      return running(sandboxId, cmd.id, result);
    }
    await Bun.sleep(25);
  }
  throw new Error('no sandbox.start was enqueued');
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
    cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
    family = ${`restore-${process.pid}`}, region = 'test-dc', secret_policy_v = 0, proxy_reachable = true,
    last_heartbeat = now(),
    metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1, 'load1', 0.1, 's3Configured', true,
      'diskUsage', jsonb_build_object('fsTotalBytes', 10000000000000, 'fsAvailBytes', 9000000000000))
    WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM host_events WHERE host_id = ${hostId}`;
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
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0, gpu_allocated = 0,
                            last_heartbeat = now() WHERE id = ${hostId}`;
});

describe('the host-reported restore', () => {
  dbTest('a disk-only start is kept on the row and recorded as an event', async () => {
    const { sandboxId, commandId } = await startingBox();
    const res = await running(sandboxId, commandId, { ok: true, ip: '10.42.8.9', restore: 'disk_only', ramRestored: false });
    expect(res.status).toBe(200);
    expect(await lastStart(sandboxId)).toMatchObject({ restore: 'disk_only', ram_restored: false, command_id: commandId });
    const ev = await events(sandboxId, true);
    expect(ev).toHaveLength(1);
    expect(ev[0].severity).toBe('warn');
    expect(ev[0].context).toMatchObject({ commandId, restore: 'disk_only' });
  });

  dbTest('a memory resume is kept on the row, no event', async () => {
    const { sandboxId, commandId } = await startingBox();
    await running(sandboxId, commandId, { ok: true, restore: 'memory', ramRestored: true, resumedFrom: 'local' });
    expect(await lastStart(sandboxId)).toMatchObject({ restore: 'memory', ram_restored: true });
    expect(await events(sandboxId, false)).toHaveLength(0);
  });

  dbTest('an older host that reports no restore leaves no record and no event', async () => {
    const { sandboxId, commandId } = await startingBox();
    await running(sandboxId, commandId, { ok: true, resumedFrom: 'local' });
    expect(await lastStart(sandboxId)).toBeUndefined();
    expect(await events(sandboxId, false)).toHaveLength(0);
  });

  dbTest('an unknown restore value is ignored, never guessed', async () => {
    const { sandboxId, commandId } = await startingBox();
    await running(sandboxId, commandId, { ok: true, restore: 'teleported' });
    expect(await lastStart(sandboxId)).toBeUndefined();
  });

  dbTest('/start answers with the restore of its own start', async () => {
    const sandboxId = await stoppedBox();
    await pg!`UPDATE sandboxes SET metadata = ${pg!.json({
      payload: 'x'.repeat(16_000), restore: 'memory', ram_restored: true,
    })} WHERE id = ${sandboxId}`;
    const resP = post(`${sandboxId}/start?wait_for_state=running&wait_timeout_ms=5000`);
    await hostCompletesStart(sandboxId, { ok: true, restore: 'disk_only', ramRestored: false });
    const res = await resP;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'running', restore: 'disk_only', ram_restored: false });
  });

  dbTest('unmounted resident start keeps host disk-only outcome with published memory refs and never speculates held mounts', async () => {
    // Same control-plane shape as lifecycle.cold_start_reports_ram_lost:
    // no mounts, current published RAM refs, but the HOST's local snapshot
    // was downgraded to disk-only. The API cannot read stop-meta.json and
    // must not invent a memory outcome from those published refs.
    const sandboxId = await stoppedBox();
    const generation = '1786663000123-0123456789abcdef0123456789abcdef';
    const prefix = `snapshots/vms/${sandboxId}/generations/${generation}`;
    await pg!`UPDATE sandboxes SET
      snap_refs_bucket = 'platinum-test',
      snap_refs_rootfs_key = ${`${prefix}/rootfs.manifest`}, snap_refs_rootfs_size = ${2 * 1024 ** 3},
      snap_refs_mem_key = ${`${prefix}/memory.manifest`}, snap_refs_mem_size = ${512 * 1024 ** 2},
      snap_refs_sidecar_key = ${`${prefix}/sidecar.tar`}, snap_refs_sidecar_size = 4096,
      snap_refs_descriptor_key = ${`${prefix}/resume-v2.json`}, snap_refs_descriptor_etag = 'descriptor-etag',
      snap_refs_generation = ${generation}, snap_refs_uploaded_at = now()
      WHERE id = ${sandboxId}`;
    const realPrepare = hostCommandPolicy.prepareHostCommand;
    const prepare = spyOn(hostCommandPolicy, 'prepareHostCommand').mockImplementation(realPrepare);
    try {
      const resP = post(`${sandboxId}/start?wait_for_state=running&wait_timeout_ms=5000`);
      await hostCompletesStart(sandboxId, { ok: true, restore: 'disk_only', ramRestored: false });
      const res = await resP;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: sandboxId, state: 'running', restore: 'disk_only', ram_restored: false });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect((prepare.mock.calls[0]![1] as { speculativeHeldStart?: boolean } | undefined)?.speculativeHeldStart).not.toBe(true);
      const [cmd] = await pg!`SELECT payload FROM host_commands WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.start'`;
      expect(cmd!.payload.snapRefs).toMatchObject({ generation, memManifestKey: `${prefix}/memory.manifest` });
      expect(cmd!.payload.volMounts ?? []).toEqual([]);
      expect(await lastStart(sandboxId)).toMatchObject({ restore: 'disk_only', ram_restored: false });
    } finally { prepare.mockRestore(); }
  });

  dbTest('/start does not repeat an earlier start\'s restore', async () => {
    const sandboxId = await stoppedBox();
    await pg!`UPDATE sandboxes SET metadata = jsonb_build_object('last_start',
      jsonb_build_object('restore', 'disk_only', 'ram_restored', false, 'command_id', 'cmd_old', 'at', '2026-01-01T00:00:00.000Z'))
      WHERE id = ${sandboxId}`;
    const resP = post(`${sandboxId}/start?wait_for_state=running&wait_timeout_ms=5000`);
    await hostCompletesStart(sandboxId, { ok: true, resumedFrom: 'local' }); // an older host: no restore
    const body = await (await resP).json() as any;
    expect(body.state).toBe('running');
    expect(body.restore).toBeUndefined();
    expect(body.ram_restored).toBeUndefined();
  });
});

describe('a completion during the state read', () => {
  dbTest('/start observes the committed state even when both notifications share a clock tick', async () => {
    const { sandboxId } = await startingBox();
    const notificationTick = Date.now() + 60_000;
    const notifyAtSameTick = (state: string) => {
      const clock = spyOn(Date, 'now').mockReturnValueOnce(notificationTick);
      try { notifySandbox(sandboxId, { state }); } finally { clock.mockRestore(); }
    };
    // Force the first state read, including after a wall-clock rollback.
    notifyAtSameTick('starting');
    let delivered = false;
    const select = db.select.bind(db);
    const selectSpy = spyOn(db, 'select').mockImplementation(((fields: any) => {
      const builder = select(fields);
      if (Object.keys(fields ?? {}).length !== 1 || fields?.state !== sandboxes.state) return builder;
      const from = builder.from.bind(builder);
      builder.from = ((table: any) => {
        const query = from(table);
        const execute = query.execute.bind(query);
        query.execute = async (...args: Parameters<typeof query.execute>) => {
          const snapshot = await execute(...args);
          if (!delivered && query.toSQL().params.includes(sandboxId)) {
            delivered = true;
            expect(snapshot[0]?.state).toBe('starting');
            // Delay delivery of a real, now-stale PostgreSQL snapshot until a
            // second connection has committed and notified the running state.
            await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${sandboxId}`;
            notifyAtSameTick('running');
          }
          return snapshot;
        };
        return query;
      }) as typeof builder.from;
      return builder;
    }) as typeof db.select);
    try {
      const response = await post(`${sandboxId}/start?wait_for_state=running&wait_timeout_ms=300`);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ id: sandboxId, state: 'running' });
      const [committed] = await pg!`SELECT state FROM sandboxes WHERE id = ${sandboxId}`;
      expect(committed.state).toBe('running');
    } finally {
      selectSpy.mockRestore();
    }
  });
});

describe('an expired wait never answers 200', () => {
  dbTest('/start?wait_for_state=running that runs out while starting is 202 + Retry-After', async () => {
    const sandboxId = await stoppedBox();
    const res = await post(`${sandboxId}/start?wait_for_state=running&wait_timeout_ms=300`);
    expect(res.status).toBe(202);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'starting', wait_timed_out: true });
  });

  dbTest('/start without a wait keeps its answer', async () => {
    const sandboxId = await stoppedBox();
    const res = await post(`${sandboxId}/start`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'starting' });
  });

  dbTest('/resume?wait_for_state=running that runs out while starting is 202', async () => {
    const sandboxId = await stoppedBox();
    const res = await post(`${sandboxId}/resume?wait_for_state=running&wait_timeout_ms=300`);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'starting', wait_timed_out: true });
  });

  dbTest('/stop?wait_for_state=stopped that runs out while stopping is 202', async () => {
    const sandboxId = await runningBox();
    const res = await post(`${sandboxId}/stop?wait_for_state=stopped&wait_timeout_ms=300`);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'stopping', wait_timed_out: true });
  });

  dbTest('/pause?wait_for_state=paused that runs out while stopping is 202', async () => {
    const sandboxId = await runningBox();
    const res = await post(`${sandboxId}/pause?wait_for_state=paused&wait_timeout_ms=300`);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ id: sandboxId, state: 'stopping', wait_timed_out: true });
  });
});

describe('restore parsing (unit)', () => {
  dbTest('host results map to a restore, or to nothing', async () => {
    expect(startRestoreFromResult({ restore: 'memory' })).toEqual({ restore: 'memory', ramRestored: true });
    expect(startRestoreFromResult({ restore: 'disk_only' })).toEqual({ restore: 'disk_only', ramRestored: false });
    expect(startRestoreFromResult({ alreadyRunning: true })).toEqual({ restore: 'running', ramRestored: true });
    expect(startRestoreFromResult({ ok: true })).toBeNull();
    expect(startRestoreFromResult('memory')).toBeNull();
    expect(restoreFieldsFromRecord({ restore: 'memory', ram_restored: true, at: new Date(2000).toISOString() }, 1000))
      .toEqual({ restore: 'memory', ram_restored: true });
    expect(restoreFieldsFromRecord({ restore: 'memory', ram_restored: true, at: new Date(500).toISOString() }, 1000)).toEqual({});
  });
});
