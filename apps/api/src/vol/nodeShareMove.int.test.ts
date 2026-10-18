// Node share moves and rebalance (docs/internal/volume-node-share-plan.md, P7)
// against real Postgres: move planning and its refusals, the rehome of node
// attachments onto the target's replica (the barrier commit, the source
// replica's release, the catch-up and close waits, and a replica opened on
// the target by its boot), the rebalancer's decisions and limits, and the
// capacity-relocation rule's inputs. A stand-in host completes commands.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from './paths';
import { GUEST_NODEFS_CAP, GUEST_VOL_CAP } from './mounts';
import { VOL_V_REPLICA_SYNC, VOL_V_SHARE_MOVE } from './meta';
import { sandboxVolumesRoute } from '../api/volumes';
import {
  MoveRefused, nodeAttachmentsOf, planMove, privateMountCount, rebalanceNodeShares, rebalanceSeams, rehomeNodeAttachments,
} from './nodeShareMove';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'e'.repeat(64);
let ORG = '', hostA = '', hostB = '', hostC = '', hostOld = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN, K.VOL_NODE_SHARE_XNODE, K.VOL_NODE_SHARE_REBALANCE] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
const attach = (sbx: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

// The stand-in host: completes our hosts' volume commands. A replica close
// holds while `holdClose` is set (a test that needs the replica to stay closing).
let hostRunning = true;
let holdClose = false;
let commitResult: any = { outcome: 'noop' };
const commits: Array<{ host: string; mountId: string }> = [];
const hostLoop = (async () => {
  const { onVolCommandComplete } = await import('./hostApi');
  while (hostRunning) {
    if (DB_READY && hostA) {
      const cmds = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands
                             WHERE host_id IN (${hostA}, ${hostB}, ${hostC}, ${hostOld}) AND status = 'pending' AND op LIKE 'volume.%'
                               AND op NOT IN ('volume.logapply', 'volume.sync') ORDER BY created_at`;
      for (const c of cmds) {
        if (c.op === 'volume.replica.close' && holdClose) continue;
        let result: any = {};
        if (c.op === 'volume.replica.open') result = { replicaId: c.payload.replica.replicaId, epoch: c.payload.replica.epoch, mountpoint: `/x/${c.payload.replica.volumeId}/mnt`, mountedCommitId: c.payload.replica.commit.commitId };
        if (c.op === 'volume.replica.close') result = { commit: null };
        if (c.op === 'volume.share.attach') result = { attachmentId: c.payload.attachmentId };
        if (c.op === 'volume.commit') { commits.push({ host: c.host_id, mountId: c.payload.mountId }); result = commitResult; }
        await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now() WHERE id = ${c.id}`;
        await onVolCommandComplete({ id: c.id, op: c.op, hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, { status: 'done', result }, null);
      }
    }
    await Bun.sleep(25);
  }
})();

async function sandbox(host: string, state = 'running'): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state });
  sbxIds.push(id);
  return id;
}
const liveMount = async (sbx: string) => (await pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`)[0];
const replicasOf = (vol: string) => pg`SELECT * FROM volume_node_replicas WHERE volume_id = ${vol} ORDER BY created_at`;
async function until<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(30);
  }
}
async function makeVolume(): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  volIds.push(id);
  return { id, name: id.toLowerCase(), head };
}
async function nodeAttach(sbx: string, vol: { name: string }, path = '/shared') {
  const b = await (await attach(sbx, { mount_path: path, volume: vol.name, share: 'node' })).json() as any;
  expect([b.share_effective, b.share_fallback_reason]).toEqual(['node', null]);
  return b;
}
const openReplicas = (vol: string, n: number) => until(async () => {
  const r = await replicasOf(vol);
  const open = r.filter((x: any) => x.state === 'open' && !x.closed_at);
  return open.length === n ? open : null;
});
const sbxRow = async (id: string) => (await pg`SELECT * FROM sandboxes WHERE id = ${id}`)[0];
const asSandbox = async (id: string) => {
  const r = await sbxRow(id);
  return { ...r, id: r.id, state: r.state, hostId: r.host_id, gpus: r.gpus, metadata: r.metadata, orgId: r.org_id } as any;
};
async function refusal(p: Promise<unknown>): Promise<string> {
  try { await p; return 'none'; } catch (e) { return e instanceof MoveRefused ? e.code : `error:${(e as any)?.message}`; }
}

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE]) await setConfig(k, true, 'nodeShareMove.int');
  await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'nodeShareMove.int');
  await setConfig(K.VOL_NODE_SHARE_REBALANCE, false, 'nodeShareMove.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostC = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostOld = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_SHARE_MOVE}, vol_config_fingerprint = ${FP}, family = 'zen3', pool = 'general',
             cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000 WHERE id IN (${hostA}, ${hostB}, ${hostC})`;
  await pg`UPDATE hosts SET vol_v = ${VOL_V_REPLICA_SYNC}, vol_config_fingerprint = ${FP}, family = 'zen3', pool = 'general',
             cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000 WHERE id = ${hostOld}`;
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP, GUEST_NODEFS_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
  const hostIds = [hostA, hostB, hostC, hostOld];
  await pg`DELETE FROM volume_commit_intents WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'nodeShareMove.int')`;
  await pg.end();
}, 30_000);

dbTest('move planning: to the replica picks the busiest replica host; refusals name their reason', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const b1 = await sandbox(hostB), b2 = await sandbox(hostB);
  await nodeAttach(b1, v); await nodeAttach(b2, v);
  await openReplicas(v.id, 2);
  // s1 runs next to a 1-attachment replica; host B serves 2.
  expect((await planMove(await asSandbox(s1), 'replica')).targetHostId).toBe(hostB);
  // b1 is next to the busiest: the only other replica host (A) is still a valid target.
  expect((await planMove(await asSandbox(b1), 'replica')).targetHostId).toBe(hostA);

  // A private mount pins the sandbox.
  const pv = await makeVolume();
  const sp = await sandbox(hostA);
  await nodeAttach(sp, v);
  expect((await (await attach(sp, { mount_path: '/priv', volume: pv.name, share: 'private' })).json() as any).share_effective).toBe('private');
  expect(await privateMountCount(sp)).toBe(1);
  expect((await nodeAttachmentsOf(sp)).length).toBe(1);
  expect(await refusal(planMove(await asSandbox(sp), 'replica'))).toBe('volume_mounts_pin');

  // No node attachment, no replica elsewhere, a host too old for a moved image, a busy state.
  const bare = await sandbox(hostA);
  expect(await refusal(planMove(await asSandbox(bare), 'replica'))).toBe('no_node_attachments');
  const lone = await makeVolume();
  const sl = await sandbox(hostC);
  await nodeAttach(sl, lone);
  expect(await refusal(planMove(await asSandbox(sl), 'replica'))).toBe('no_replica_elsewhere');
  expect(await refusal(planMove(await asSandbox(s1), { hostId: hostOld }))).toBe('target_too_old');
  expect(await refusal(planMove(await asSandbox(s1), { hostId: hostA }))).toBe('already_on_target');
  await pg`UPDATE sandboxes SET state = 'starting' WHERE id = ${bare}`;
  expect(await refusal(planMove(await asSandbox(bare), { hostId: hostB }))).toBe('sandbox_not_movable');
  // A named host with no replica: fine with node share across nodes (it opens one there).
  expect((await planMove(await asSandbox(s1), { hostId: hostC })).targetHostId).toBe(hostC);
}, 30_000);

dbTest('move planning with node share across nodes off: only where the volume\'s one replica can close first', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  await openReplicas(v.id, 1);
  await setConfig(K.VOL_NODE_SHARE_XNODE, false, 'nodeShareMove.int');
  try {
    // s1 is the replica's only attachment: it closes, then host B opens one.
    expect((await planMove(await asSandbox(s1), { hostId: hostB })).targetHostId).toBe(hostB);
    // A second attachment keeps the replica on A: B cannot serve the volume node-shared.
    const s2 = await sandbox(hostA);
    await nodeAttach(s2, v);
    expect(await refusal(planMove(await asSandbox(s1), { hostId: hostB }))).toBe('target_cannot_share');
  } finally {
    await setConfig(K.VOL_NODE_SHARE_XNODE, true, 'nodeShareMove.int');
  }
}, 30_000);

dbTest('rehome onto a live target replica: barrier commit, attachment rehomed, source released, catch-up awaited', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const b1 = await sandbox(hostB);
  await nodeAttach(b1, v);
  const reps = await openReplicas(v.id, 2);
  const ra = reps.find((r: any) => r.host_id === hostA)!, rb = reps.find((r: any) => r.host_id === hostB)!;
  // The source replica appended a change-log row the target has not applied yet.
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id)
           VALUES (${v.id}, 77, ${'op_' + v.id}, 'log', 'put', ${newCommitId()}, ${sha('3')}, ${sha('4')}, ${ra.id})`;
  await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostB} WHERE id = ${s1}`;
  const applied = (async () => { await Bun.sleep(400); await pg`UPDATE volume_node_replicas SET applied_seq = 77 WHERE id = ${rb.id}`; })();
  const t0 = Date.now();
  const rep = await rehomeNodeAttachments(s1, hostB);
  await applied;
  expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
  expect(rep.replicas).toEqual([{ from: ra.id, to: rb.id, barrier: 'done', released: true, waited: 'caught_up' }]);
  expect(commits.some((c) => c.host === hostA && c.mountId === ra.id)).toBe(true);
  expect((await liveMount(s1)).replica_id).toBe(rb.id);
  // The source replica, left with nothing to serve, closes.
  await until(async () => (await pg`SELECT closed_at FROM volume_node_replicas WHERE id = ${ra.id}`)[0].closed_at);
  // The boot on host B lists it as a share of host B's replica.
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, s1, hostB, 'sandbox.start', true));
  expect((boot.volMounts as any[]).map((m) => [m.share, m.replicaId])).toEqual([['node', rb.id]]);
}, 30_000);

dbTest('rehome where the target has no replica opens one there at boot; a source that still serves others stays open', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA), s2 = await sandbox(hostA);
  await nodeAttach(s1, v); await nodeAttach(s2, v);
  const [ra] = await openReplicas(v.id, 1);
  await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostC} WHERE id = ${s1}`;
  const rep = await rehomeNodeAttachments(s1, hostC);
  expect(rep.replicas).toEqual([{ from: ra.id, to: null, barrier: 'done', released: false, waited: null }]);
  expect((await liveMount(s1)).replica_id).toBeNull();
  const { volMountsForCommand } = await import('./mounts');
  const { db } = await import('../db/client');
  const boot = await db.transaction((tx: any) => volMountsForCommand(tx, s1, hostC, 'sandbox.start', true));
  const share = (boot.volMounts as any[])[0];
  expect(share.share).toBe('node');
  const rc = (await replicasOf(v.id)).find((r: any) => r.host_id === hostC)!;
  expect(share.replicaId).toBe(rc.id);
  expect((await pg`SELECT state, closed_at FROM volume_node_replicas WHERE id = ${ra.id}`)[0].closed_at).toBeNull();
}, 30_000);

dbTest('rehome with node share across nodes off waits for the source replica to close, then the target opens one', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const [ra] = await openReplicas(v.id, 1);
  await setConfig(K.VOL_NODE_SHARE_XNODE, false, 'nodeShareMove.int');
  holdClose = true;
  try {
    await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostB} WHERE id = ${s1}`;
    const run = rehomeNodeAttachments(s1, hostB);
    await until(async () => (await pg`SELECT state FROM volume_node_replicas WHERE id = ${ra.id}`)[0].state === 'closing');
    await Bun.sleep(300);
    holdClose = false; // the host finishes the close: the wait ends
    const rep = await run;
    expect(rep.replicas[0]).toMatchObject({ from: ra.id, to: null, released: true, waited: 'source_closed' });
    const { volMountsForCommand } = await import('./mounts');
    const { db } = await import('../db/client');
    const boot = await db.transaction((tx: any) => volMountsForCommand(tx, s1, hostB, 'sandbox.start', true));
    expect((boot.volMounts as any[])[0].share).toBe('node');
  } finally {
    holdClose = false;
    await setConfig(K.VOL_NODE_SHARE_XNODE, true, 'nodeShareMove.int');
  }
}, 40_000);

dbTest('rebalancer: off by default; moves an idle small replica host to the busiest, never a busy one, within its limits', async () => {
  const v = await makeVolume();
  const big = [await sandbox(hostA), await sandbox(hostA), await sandbox(hostA)];
  for (const s of big) await nodeAttach(s, v);
  const small = [await sandbox(hostB), await sandbox(hostB)];
  for (const s of small) await nodeAttach(s, v);
  await openReplicas(v.id, 2);
  await pg`UPDATE sandboxes SET last_activity_at = now() - interval '2 hours' WHERE id IN ${pg([...big, ...small])}`;
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id IN (${hostA}, ${hostB})`;
  const moved: Array<[string, string]> = [];
  const procs = new Map<string, boolean>();
  const seams = { ...rebalanceSeams };
  rebalanceSeams.procList = async (id: string) => ({ ok: true, procs: procs.get(id) ? [{ running: true } as any] : [] });
  rebalanceSeams.move = async (id: string, to: any) => { moved.push([id, to.hostId]); return {} as any; };
  try {
    // Off: nothing at all.
    expect((await rebalanceNodeShares({ volumeId: v.id })).planned).toEqual([]);
    // A running managed process makes its whole host stay.
    procs.set(small[0]!, true);
    let r = await rebalanceNodeShares({ force: true, volumeId: v.id });
    expect(r.planned).toEqual([]);
    expect(r.skipped[small[0]!]).toBe('running process');
    procs.clear();
    // Recent activity, a command in flight: busy too.
    await pg`UPDATE sandboxes SET last_activity_at = now() WHERE id = ${small[1]}`;
    r = await rebalanceNodeShares({ force: true, volumeId: v.id, dryRun: true });
    expect([r.planned, r.skipped[small[1]!]]).toEqual([[], 'recent activity']);
    await pg`UPDATE sandboxes SET last_activity_at = now() - interval '2 hours' WHERE id = ${small[1]}`;
    // Idle: planned (dry run moves nothing), then moved.
    r = await rebalanceNodeShares({ force: true, volumeId: v.id, dryRun: true });
    expect(r.planned.map((m) => [m.sandboxId, m.from, m.to]).sort()).toEqual(small.map((s) => [s, hostB, hostA]).sort());
    expect(moved).toEqual([]);
    await setConfig(K.VOL_NODE_SHARE_REBALANCE, true, 'nodeShareMove.int');
    await setConfig(K.VOL_NODE_SHARE_REBALANCE_MOVES, 1, 'nodeShareMove.int');
    r = await rebalanceNodeShares({ volumeId: v.id });
    expect(moved).toHaveLength(1); // the per-pass limit
    expect(moved[0]![1]).toBe(hostA);
    // A sink without room (capacity) plans nothing.
    await pg`UPDATE hosts SET cpu_allocated = cpu_total WHERE id = ${hostA}`;
    expect((await rebalanceNodeShares({ volumeId: v.id, dryRun: true })).planned).toEqual([]);
    await pg`UPDATE hosts SET cpu_allocated = 0 WHERE id = ${hostA}`;
    // A sandbox moved recently sits out the cooldown.
    await pg`UPDATE sandboxes SET metadata = jsonb_build_object('nodeShareMove', jsonb_build_object('at', to_jsonb(now()))) WHERE id = ${small[0]}`;
    r = await rebalanceNodeShares({ volumeId: v.id, dryRun: true });
    expect([r.planned, r.skipped[small[0]!]]).toEqual([[], 'moved recently']);
  } finally {
    Object.assign(rebalanceSeams, seams);
    await setConfig(K.VOL_NODE_SHARE_REBALANCE, false, 'nodeShareMove.int');
    await pg`DELETE FROM app_config WHERE key = ${K.VOL_NODE_SHARE_REBALANCE_MOVES}`;
  }
}, 40_000);

dbTest('relocation inputs: node attachments are counted apart from private mounts', async () => {
  const v = await makeVolume(), pv = await makeVolume();
  const s = await sandbox(hostA, 'running');
  await nodeAttach(s, v);
  expect([await privateMountCount(s), (await nodeAttachmentsOf(s)).length]).toEqual([0, 1]);
  await attach(s, { mount_path: '/priv', volume: pv.name, share: 'private' });
  expect([await privateMountCount(s), (await nodeAttachmentsOf(s)).length]).toEqual([1, 1]);
  const { capacityRelocationEligible } = await import('../startCapacityRelocation');
  const base = { enabled: true, origAlive: true, ipConflict: false, refsFresh: true, immutableRefs: true, gpus: 0 };
  expect(capacityRelocationEligible({ ...base, volumeMounts: 0, nodeAttachments: 1, nodeMayFollow: true })).toBe(true);
  expect(capacityRelocationEligible({ ...base, volumeMounts: await privateMountCount(s), nodeAttachments: 1, nodeMayFollow: true })).toBe(false);
}, 30_000);

dbTest('the catch-up waits for the barrier commit\'s change-log rows, which trail the commit (a lost append on Development)', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const b1 = await sandbox(hostB);
  await nodeAttach(b1, v);
  const reps = await openReplicas(v.id, 2);
  const ra = reps.find((r: any) => r.host_id === hostA)!, rb = reps.find((r: any) => r.host_id === hostB)!;
  const c = newCommitId();
  commitResult = { outcome: 'merged', commitId: c, headCommitId: v.head };
  try {
    await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostB} WHERE id = ${s1}`;
    // The target is at every row the source has so far; the barrier's own row lands 600 ms later.
    const late = (async () => {
      await Bun.sleep(600);
      await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id)
               VALUES (${v.id}, 91, ${'op91_' + v.id}, 'log', 'put', ${c}, ${sha('3')}, ${sha('4')}, ${ra.id})`;
      await Bun.sleep(300);
      await pg`UPDATE volume_node_replicas SET applied_seq = 91 WHERE id = ${rb.id}`;
    })();
    const t0 = Date.now();
    const rep = await rehomeNodeAttachments(s1, hostB);
    await late;
    expect(rep.replicas[0]!.waited).toBe('caught_up');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  } finally {
    commitResult = { outcome: 'noop' };
  }
}, 40_000);

dbTest('a target replica counts as caught up by its change-log cursor only: not by a mounted commit at head; one behind is sent a logapply', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const b1 = await sandbox(hostB);
  await nodeAttach(b1, v);
  const reps = await openReplicas(v.id, 2);
  const ra = reps.find((r: any) => r.host_id === hostA)!, rb = reps.find((r: any) => r.host_id === hostB)!;
  // The source's row, and a later stream-pushed row of another writer: the cursor must pass both.
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id)
           VALUES (${v.id}, 120, ${'op120_' + v.id}, 'log', 'put', ${newCommitId()}, ${sha('3')}, ${sha('4')}, ${ra.id}),
                  (${v.id}, 121, ${'op121_' + v.id}, 'other', 'put', ${newCommitId()}, ${sha('3')}, ${sha('4')}, ${'vm_other'})`;
  // The target's own merged commit reports head as mounted: that says nothing about its files.
  await pg`UPDATE volume_node_replicas SET mounted_commit_id = ${v.head}, applied_seq = 100 WHERE id = ${rb.id}`;
  await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostB} WHERE id = ${s1}`;
  const run = rehomeNodeAttachments(s1, hostB);
  const [la] = await until(async () => {
    const c = await pg`SELECT payload FROM host_commands WHERE host_id = ${hostB} AND op = 'volume.logapply' AND status = 'pending' AND payload->>'mountId' = ${rb.id}`;
    return c.length ? c : null;
  }, 10_000);
  expect(la.payload).toMatchObject({ replicaId: rb.id, mountId: rb.id, from: 101, cursor: 100 });
  // The logapply runs and stops at 120: still behind the newest row.
  await pg`UPDATE volume_node_replicas SET applied_seq = 120 WHERE id = ${rb.id}`;
  await pg`UPDATE host_commands SET status = 'done' WHERE host_id = ${hostB} AND op = 'volume.logapply' AND status = 'pending'`;
  await Bun.sleep(500);
  expect(await Promise.race([run.then(() => 'done'), Bun.sleep(10).then(() => 'waiting')])).toBe('waiting');
  await pg`UPDATE volume_node_replicas SET applied_seq = 121 WHERE id = ${rb.id}`;
  await pg`UPDATE host_commands SET status = 'done' WHERE host_id = ${hostB} AND op = 'volume.logapply' AND status = 'pending'`;
  expect((await run).replicas[0]!.waited).toBe('caught_up');
}, 40_000);

dbTest('the guest resumes only once the target is settled: at head, with no sync or logapply of the volume running into it', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  await nodeAttach(s1, v);
  const b1 = await sandbox(hostB);
  await nodeAttach(b1, v);
  const reps = await openReplicas(v.id, 2);
  const rb = reps.find((r: any) => r.host_id === hostB)!;
  // The barrier's merge moved head: the target is behind it, and its sync is in flight.
  const next = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${next}, ${v.id}, ${ORG}, 2, true, 'merge', 'system', ${sha('2')}, ${sha('f')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${v.id}`;
  const syncId = 'cmd_sync_' + v.id;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status) VALUES (${syncId}, ${hostB}, NULL, 'volume.sync', ${pg.json({ replicaId: rb.id, mountId: rb.id, epoch: rb.epoch })}, 'in_progress')`;
  await pg`UPDATE sandboxes SET state = 'migrating', host_id = ${hostB} WHERE id = ${s1}`;
  const run = rehomeNodeAttachments(s1, hostB);
  await Bun.sleep(2500);
  expect(await Promise.race([run.then(() => 'done'), Bun.sleep(10).then(() => 'waiting')])).toBe('waiting');
  // The sync lands: the replica shows head, and nothing runs into it.
  await pg`UPDATE host_commands SET status = 'done' WHERE id = ${syncId}`;
  await pg`UPDATE volume_node_replicas SET mounted_commit_id = ${next} WHERE id = ${rb.id}`;
  expect((await run).replicas[0]!.waited).toBe('caught_up');
}, 40_000);
