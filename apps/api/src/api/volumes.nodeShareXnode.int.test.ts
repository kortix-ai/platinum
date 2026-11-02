// Node share across nodes (docs/internal/volume-node-share-plan.md, P2): with
// flags.vol_node_share_xnode on and every host involved at VOL_V_REPLICA_SYNC,
// a volume gets one node replica per host, and each replica is a drive-sync
// participant: it receives the change log (volume.logapply with its replica
// id and epoch) and head's catch-ups (volume.sync), and its drive log appends
// are fenced on its epoch. Drives the real attach route, host API and command
// completions against real Postgres; a stand-in host completes commands.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { GUEST_NODEFS_CAP, GUEST_VOL_CAP } from '../vol/mounts';
import { VOL_V_NODE_REPLICA, VOL_V_REPLICA_SYNC } from '../vol/meta';
import { sandboxVolumesRoute } from './volumes';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let ORG = '', hostA = '', hostB = '', hostOld = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN, K.VOL_NODE_SHARE_XNODE] as const;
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

// The stand-in host completes every pending volume command of our hosts. A
// replica's logapply answers with the cursor it reached (lastSeq).
let hostRunning = true;
let lastSeq = 0;
const hostLoop = (async () => {
  const { onVolCommandComplete } = await import('../vol/hostApi');
  while (hostRunning) {
    if (DB_READY && hostA) {
      const cmds = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands
                             WHERE host_id IN (${hostA}, ${hostB}, ${hostOld}) AND status = 'pending' AND op LIKE 'volume.%'
                               AND op NOT IN ('volume.logapply', 'volume.sync') ORDER BY created_at`;
      for (const c of cmds) {
        let result: any = {};
        if (c.op === 'volume.replica.open') result = { replicaId: c.payload.replica.replicaId, epoch: c.payload.replica.epoch, mountpoint: `/x/${c.payload.replica.volumeId}/mnt`, mountedCommitId: c.payload.replica.commit.commitId };
        if (c.op === 'volume.replica.close') result = { commit: null };
        if (c.op === 'volume.share.attach') result = { attachmentId: c.payload.attachmentId };
        await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now() WHERE id = ${c.id}`;
        await onVolCommandComplete({ id: c.id, op: c.op, hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, { status: 'done', result }, null);
      }
    }
    await Bun.sleep(25);
  }
})();

/** Complete one pending command the way its host reports it. */
async function complete(c: any, result: any) {
  const { onVolCommandComplete } = await import('../vol/hostApi');
  await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now() WHERE id = ${c.id}`;
  await onVolCommandComplete({ id: c.id, op: c.op, hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, { status: 'done', result }, null);
}

async function sandbox(host: string): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state: 'running' });
  sbxIds.push(id);
  return id;
}
const liveMount = async (sbx: string) => (await pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`)[0];
const replicasOf = (vol: string) => pg`SELECT * FROM volume_node_replicas WHERE volume_id = ${vol} ORDER BY created_at`;
const pendingOf = (op: string, mountId: string) => pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands
  WHERE op = ${op} AND status = 'pending' AND payload->>'mountId' = ${mountId} ORDER BY created_at`;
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

/** A node attachment on each of host A and host B, and their two replicas (open). */
async function twoNodes() {
  const v = await makeVolume();
  const sa = await sandbox(hostA);
  const sb = await sandbox(hostB);
  for (const s of [sa, sb]) {
    const b = await (await attach(s, { mount_path: '/shared', volume: v.name, share: 'node' })).json() as any;
    expect([b.share_effective, b.share_fallback_reason]).toEqual(['node', null]);
  }
  const reps = await until(async () => { const r = await replicasOf(v.id); return r.length === 2 && r.every((x: any) => x.state === 'open') ? r : null; });
  const ra = reps.find((r: any) => r.host_id === hostA)!;
  const rb = reps.find((r: any) => r.host_id === hostB)!;
  return { v, sa, sb, ra, rb };
}

/** A drive log append of the replica, one self-contained removal (no recorded commit needed). */
async function appendAs(host: string, replicaId: string, generation: number | undefined, path = 'f.txt') {
  const { hostAppendDriveLog } = await import('../vol/driveLog');
  return hostAppendDriveLog(host, replicaId, {
    commit: { commitId: newCommitId(), imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1 },
    entries: [{ path, op: 'del', vid: '', baseVid: '01HZZZZZZZZZZZZZZZZZZZZZZZ', size: 0 }],
    ...(generation === undefined ? {} : { generation }),
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, 'volumes.nodeShareXnode.int');
  await setConfig(K.VOL_V1_ENABLED, true, 'volumes.nodeShareXnode.int');
  await setConfig(K.VOL_NODE_SHARE, true, 'volumes.nodeShareXnode.int');
  await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.nodeShareXnode.int');
  await setConfig(K.VOL_NODE_SHARE_XNODE, true, 'volumes.nodeShareXnode.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostOld = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  // unarchive_refs_v: int files run in parallel and the archive fleet gate reads
  // every ready host; a test host must not look like a lagging one.
  await pg`UPDATE hosts SET vol_v = ${VOL_V_REPLICA_SYNC}, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id IN (${hostA}, ${hostB})`;
  await pg`UPDATE hosts SET vol_v = ${VOL_V_NODE_REPLICA}, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id = ${hostOld}`;
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP, GUEST_NODEFS_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
  const hostIds = [hostA, hostB, hostOld];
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
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'volumes.nodeShareXnode.int')`;
  await pg.end();
}, 30_000);

dbTest('a volume is node-shared on two hosts at once: one replica per host', async () => {
  const { v, sa, sb, ra, rb } = await twoNodes();
  expect(ra.id).not.toBe(rb.id);
  expect([ra.epoch, rb.epoch]).toEqual([1, 1]);
  expect((await liveMount(sa)).replica_id).toBe(ra.id);
  expect((await liveMount(sb)).replica_id).toBe(rb.id);
  // A third attachment on host B shares host B's replica.
  const sb2 = await sandbox(hostB);
  await attach(sb2, { mount_path: '/shared', volume: v.name, share: 'node' });
  expect((await liveMount(sb2)).replica_id).toBe(rb.id);
  expect(await replicasOf(v.id)).toHaveLength(2);
}, 30_000);

dbTest('a host below VOL_V_REPLICA_SYNC, or the flag off, keeps P1: replica_elsewhere', async () => {
  const v = await makeVolume();
  const sa = await sandbox(hostA);
  expect((await (await attach(sa, { mount_path: '/shared', volume: v.name, share: 'node' })).json() as any).share_effective).toBe('node');
  const so = await sandbox(hostOld);
  const bo = await (await attach(so, { mount_path: '/shared', volume: v.name, share: 'node', share_fallback: 'private' })).json() as any;
  expect([bo.share_effective, bo.share_fallback_reason]).toEqual(['private', 'replica_elsewhere']);

  await setConfig(K.VOL_NODE_SHARE_XNODE, false, 'volumes.nodeShareXnode.int');
  try {
    const sb = await sandbox(hostB);
    const bb = await (await attach(sb, { mount_path: '/shared', volume: v.name, share: 'node', share_fallback: 'private' })).json() as any;
    expect([bb.share_effective, bb.share_fallback_reason]).toEqual(['private', 'replica_elsewhere']);
  } finally {
    await setConfig(K.VOL_NODE_SHARE_XNODE, true, 'volumes.nodeShareXnode.int');
  }
  expect(await replicasOf(v.id)).toHaveLength(1);
}, 30_000);

dbTest('a replica append fans out to the other replica (participants = nodes) and is fenced on its epoch', async () => {
  const { ra, rb } = await twoNodes();
  const res = await appendAs(hostA, ra.id, ra.epoch);
  expect(res.status).toBe(200);
  const seq = (res.body as any).seqs[0] as number;
  // Host B's replica gets one logapply naming it; its attachments get none, nor does the writer.
  const [cmd] = await until(async () => { const c = await pendingOf('volume.logapply', rb.id); return c.length ? c : null; });
  expect(cmd.host_id).toBe(hostB);
  expect(cmd.sandbox_id).toBeNull();
  expect(cmd.payload).toEqual({ replicaId: rb.id, mountId: rb.id, epoch: rb.epoch, from: seq });
  expect(await pendingOf('volume.logapply', ra.id)).toHaveLength(0);
  const attachments = await pg`SELECT id FROM volume_mounts WHERE replica_id IN (${ra.id}, ${rb.id})`;
  for (const m of attachments) expect(await pendingOf('volume.logapply', m.id)).toHaveLength(0);

  // Its completion records the cursor the replica reached; the next names it.
  await complete(cmd, { applied: 1, kept: 0, skipped: 0, cursor: seq });
  expect(Number((await pg`SELECT applied_seq FROM volume_node_replicas WHERE id = ${rb.id}`)[0].applied_seq)).toBe(seq);
  const res2 = await appendAs(hostA, ra.id, ra.epoch, 'g.txt');
  const [cmd2] = await until(async () => { const c = await pendingOf('volume.logapply', rb.id); return c.length ? c : null; });
  expect(cmd2.payload.cursor).toBe(seq);
  expect(cmd2.payload.from).toBe((res2.body as any).seqs[0]);
  await complete(cmd2, { cursor: seq - 1 }); // an older cursor never moves it back
  expect(Number((await pg`SELECT applied_seq FROM volume_node_replicas WHERE id = ${rb.id}`)[0].applied_seq)).toBe(seq);

  // The fence: a stale or missing epoch, another host's replica, a closed replica.
  const before = Number((await pg`SELECT count(*) AS n FROM volume_drive_log WHERE volume_id = ${ra.volume_id}`)[0].n);
  for (const r of [await appendAs(hostA, ra.id, ra.epoch + 1), await appendAs(hostA, ra.id, undefined)]) {
    expect([r.status, (r.body as any).code]).toEqual([409, 'mount_fenced']);
  }
  expect((await appendAs(hostB, ra.id, ra.epoch)).status).toBe(403);
  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${ra.id}`;
  const closed = await appendAs(hostA, ra.id, ra.epoch);
  expect([closed.status, (closed.body as any).code]).toEqual([409, 'mount_ended']);
  expect(Number((await pg`SELECT count(*) AS n FROM volume_drive_log WHERE volume_id = ${ra.volume_id}`)[0].n)).toBe(before);
}, 30_000);

dbTest('a mount append from a generation it moved past is fenced; an older host that names none is not', async () => {
  const v = await makeVolume();
  const s = await sandbox(hostA);
  const b = await (await attach(s, { mount_path: '/w', volume: v.name, share: 'private' })).json() as any;
  const m = await liveMount(s);
  expect(b.share_effective).toBe('private');
  await pg`UPDATE volume_mounts SET state = 'mounted', generation = 3 WHERE id = ${m.id}`;
  const { hostAppendDriveLog } = await import('../vol/driveLog');
  const body = (generation?: number) => ({
    commit: { commitId: newCommitId(), imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1 },
    entries: [{ path: 'x', op: 'del', vid: '', baseVid: '01HZZZZZZZZZZZZZZZZZZZZZZZ', size: 0 }],
    ...(generation === undefined ? {} : { generation }),
  });
  const stale = await hostAppendDriveLog(hostA, m.id, body(2));
  expect([stale.status, (stale.body as any).code]).toEqual([409, 'mount_fenced']);
  expect((await hostAppendDriveLog(hostA, m.id, body(3))).status).toBe(200);
  expect((await hostAppendDriveLog(hostA, m.id, body())).status).toBe(200);
}, 30_000);

dbTest('a head move sends volume.sync to each replica behind it, and its completion records what the replica shows', async () => {
  const { v, ra, rb } = await twoNodes();
  const { scheduleDriveSync } = await import('../vol/driveSync');
  // Host A's replica made the new head (its own commit): it is at head already.
  const next = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, mount_id)
           VALUES (${next}, ${v.id}, ${ORG}, 2, true, 'merge', 'system', ${sha('2')}, ${sha('f')}, 1073741824, true, ${ra.id})`;
  await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${v.id}`;
  await pg`UPDATE volume_node_replicas SET last_commit_id = ${next} WHERE id = ${ra.id}`;
  await scheduleDriveSync(v.id);
  const [sync] = await pendingOf('volume.sync', rb.id);
  expect(sync.host_id).toBe(hostB);
  expect(sync.payload).toEqual({ replicaId: rb.id, mountId: rb.id, epoch: rb.epoch });
  expect(await pendingOf('volume.sync', ra.id)).toHaveLength(0);
  // One waiting is enough.
  await scheduleDriveSync(v.id);
  expect(await pendingOf('volume.sync', rb.id)).toHaveLength(1);
  await complete(sync, { mountedCommitId: next, applied: 3, conflicts: 0 });
  expect((await pg`SELECT mounted_commit_id FROM volume_node_replicas WHERE id = ${rb.id}`)[0].mounted_commit_id).toBe(next);
  await scheduleDriveSync(v.id);
  expect(await pendingOf('volume.sync', rb.id)).toHaveLength(0);
  // Flag off: replicas are no participants (P1).
  await pg`UPDATE volume_node_replicas SET mounted_commit_id = NULL WHERE id = ${rb.id}`;
  await setConfig(K.VOL_NODE_SHARE_XNODE, false, 'volumes.nodeShareXnode.int');
  try {
    await scheduleDriveSync(v.id);
    expect(await pendingOf('volume.sync', rb.id)).toHaveLength(0);
  } finally {
    await setConfig(K.VOL_NODE_SHARE_XNODE, true, 'volumes.nodeShareXnode.int');
  }
}, 30_000);
