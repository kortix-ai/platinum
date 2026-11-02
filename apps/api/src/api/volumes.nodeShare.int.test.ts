// Node share runtime (docs/internal/volume-node-share-plan.md, P1d): an
// attach with share "node" is served from the volume's one replica on the
// sandbox's host. Drives the real attach/detach routes, the host API and the
// command completions against real Postgres; a stand-in host agent completes
// every command the way a real host reports it.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { GUEST_NODEFS_CAP, GUEST_VOL_CAP } from '../vol/mounts';
import { VOL_V_NODE_REPLICA } from '../vol/meta';
import { sandboxVolumesRoute, volumesRoute } from './volumes';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let ORG = '', hostA = '', hostB = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN, K.VOL_NODE_SHARE_REPLICA_CAP, K.VOL_PREWARM] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);
app.route('/v1/volumes', volumesRoute);

const attach = (sbx: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const detach = (sbx: string, mount: string) => app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(mount)}`, { method: 'DELETE' });

// The stand-in host: every pending command of ours completes, through the
// same completion path a real host's report takes.
let hostRunning = true;
let holdOps = new Set<string>();
const seen: Array<{ op: string; hostId: string; payload: any }> = [];
const hostLoop = (async () => {
  const { onVolCommandComplete } = await import('../vol/hostApi');
  while (hostRunning) {
    if (DB_READY && hostA) {
      const cmds = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands
                             WHERE host_id IN (${hostA}, ${hostB}) AND status = 'pending' AND op LIKE 'volume.%' ORDER BY created_at`;
      for (const c of cmds) {
        if (holdOps.has(c.op)) continue;
        let result: any = {};
        if (c.op === 'volume.replica.open') result = { replicaId: c.payload.replica.replicaId, epoch: c.payload.replica.epoch, mountpoint: `/var/platinum/vol-replicas/${c.payload.replica.volumeId}/mnt`, mountedCommitId: c.payload.replica.commit.commitId };
        if (c.op === 'volume.replica.close') result = { commit: null };
        if (c.op === 'volume.share.attach') result = { attachmentId: c.payload.attachmentId };
        await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now() WHERE id = ${c.id}`;
        seen.push({ op: c.op, hostId: c.host_id, payload: c.payload });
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
const cmdsOf = (op: string, filter: (p: any) => boolean = () => true) => pg`SELECT payload, host_id, status FROM host_commands WHERE host_id IN (${hostA}, ${hostB}) AND op = ${op} ORDER BY created_at`
  .then((rows: any[]) => rows.filter((r) => filter(r.payload)));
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

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, 'volumes.nodeShare.int');
  await setConfig(K.VOL_V1_ENABLED, true, 'volumes.nodeShare.int');
  await setConfig(K.VOL_NODE_SHARE, true, 'volumes.nodeShare.int');
  await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.nodeShare.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  // unarchive_refs_v: int files run in parallel and the archive fleet gate reads
  // every ready host; a test host must not look like a lagging one.
  await pg`UPDATE hosts SET vol_v = ${VOL_V_NODE_REPLICA}, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id IN (${hostA}, ${hostB})`;
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP, GUEST_NODEFS_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_commit_intents WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'volumes.nodeShare.int')`;
  await pg.end();
}, 30_000);

dbTest('a node attach opens one replica per host, shares it, falls back elsewhere, and closes it with the last attachment', async () => {
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  const r1 = await attach(s1, { mount_path: '/shared', volume: v.name, share: 'node' });
  expect([201, 202]).toContain(r1.status);
  const b1 = await r1.json() as any;
  expect([b1.share, b1.share_effective, b1.share_fallback_reason]).toEqual(['node', 'node', null]);

  const [rep] = await replicasOf(v.id);
  expect([rep.host_id, rep.epoch, rep.org_id]).toEqual([hostA, 1, ORG]);
  expect(rep.id).toMatch(/^vnr_/);
  const opens = await cmdsOf('volume.replica.open', (p) => p.replica.volumeId === v.id);
  expect(opens).toHaveLength(1);
  const o = opens[0]!.payload.replica;
  expect([o.replicaId, o.volumeId, o.orgId, o.epoch, o.commit.commitId, o.baseCommitId]).toEqual([rep.id, v.id, ORG, 1, v.head, v.head]);
  expect(o.s3Prefix).toContain(`vol/${ORG}/`);
  expect(o.policy.driveLog).toBe(true);
  // The attachment: a share of that replica, no device; the host is told to serve it.
  const m1 = await until(async () => { const m = await liveMount(s1); return m?.state === 'mounted' ? m : null; });
  expect([m1.share_effective, m1.replica_id, m1.device_id, m1.serial]).toEqual(['node', rep.id, null, null]);
  const att = (await cmdsOf('volume.share.attach', (p) => p.attachmentId === m1.id))[0]!.payload;
  expect(att).toEqual({ sandboxId: s1, attachmentId: m1.id, replicaId: rep.id, volumeId: v.id, mountPath: '/shared', subPath: '', readOnly: false });
  expect(await cmdsOf('volume.mount', (p) => p.mount?.mountId === m1.id)).toHaveLength(0);
  expect((await replicasOf(v.id))[0].state).toBe('open');

  // A second sandbox on the same host shares the same replica: no second open.
  const s2 = await sandbox(hostA);
  const r2 = await attach(s2, { mount_path: '/out', volume: v.name, share: 'node', subdir: '' , read_only: true });
  const b2 = await r2.json() as any;
  expect(b2.share_effective).toBe('node');
  expect((await liveMount(s2)).replica_id).toBe(rep.id);
  expect(await cmdsOf('volume.replica.open', (p) => p.replica.volumeId === v.id)).toHaveLength(1);

  // On another host: the volume's node share lives on host A. By default that
  // refuses (the volume is node-shared, a private copy would diverge) and
  // writes nothing; asked to fall back, it runs private.
  const s3 = await sandbox(hostB);
  const refused = await attach(s3, { mount_path: '/shared', volume: v.name, share: 'node' });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: 'share_unavailable', reason: 'replica_elsewhere' });
  expect(await liveMount(s3)).toBeUndefined();
  const r3 = await attach(s3, { mount_path: '/shared', volume: v.name, share: 'node', share_fallback: 'private' });
  const b3 = await r3.json() as any;
  expect([b3.share, b3.share_effective, b3.share_fallback_reason]).toEqual(['node', 'private', 'replica_elsewhere']);
  expect((await liveMount(s3)).replica_id).toBeNull();
  expect(await cmdsOf('volume.mount', (p) => p.mount?.mountId === b3.id)).toHaveLength(1);

  // Detaching one attachment leaves the replica open.
  expect((await detach(s1, '/shared')).status).toBe(200);
  expect(await cmdsOf('volume.share.detach', (p) => p.attachmentId === m1.id)).toHaveLength(1);
  await until(async () => (await pg`SELECT unmounted_at FROM volume_mounts WHERE id = ${m1.id}`)[0].unmounted_at);
  expect((await replicasOf(v.id))[0].state).toBe('open');
  expect(await cmdsOf('volume.replica.close', (p) => p.replicaId === rep.id)).toHaveLength(0);

  // The last one closes it, with a final commit.
  expect((await detach(s2, '/out')).status).toBe(200);
  const closes = await until(async () => { const c = await cmdsOf('volume.replica.close', (p) => p.replicaId === rep.id); return c.length ? c : null; });
  expect(closes[0]!.payload).toEqual({ replicaId: rep.id, epoch: 1, commit: true });
  expect(closes[0]!.host_id).toBe(hostA);
  const closed = await until(async () => { const [r] = await replicasOf(v.id); return r.closed_at ? r : null; });
  expect(closed.state).toBe('closed');

  // Attached again on host A: the same replica reopens one epoch on.
  const s4 = await sandbox(hostA);
  expect((await (await attach(s4, { mount_path: '/shared', volume: v.name, share: 'node' })).json() as any).share_effective).toBe('node');
  const again = await replicasOf(v.id);
  expect(again).toHaveLength(1);
  expect([again[0].id, again[0].epoch]).toEqual([rep.id, 2]);
  const reopen = (await cmdsOf('volume.replica.open', (p) => p.replica.volumeId === v.id)).at(-1)!.payload.replica;
  expect(reopen.epoch).toBe(2);
}, 30_000);

dbTest('the replica is the commit participant: its epoch is the fence, its host the only writer', async () => {
  const { hostBeginIntent, hostSubmitCommit, hostReportMount, hostMountHead } = await import('../vol/hostApi');
  const v = await makeVolume();
  const sbx = await sandbox(hostA);
  await attach(sbx, { mount_path: '/w', volume: v.name, share: 'node' });
  const [rep] = await replicasOf(v.id);
  const body = (o: Record<string, unknown> = {}) => ({ volumeId: v.id, mountId: rep.id, commitId: newCommitId(), baseCommitId: v.head, generation: rep.epoch,
    imageSha: sha('7'), indexSha: sha('a'), sizeBytes: 1073741824, ...o });

  const b = body();
  const intent = await hostBeginIntent(hostA, b);
  expect(intent.status).toBe(200);
  const sub = await hostSubmitCommit(hostA, { ...b, intentId: (intent.body as any).intentId });
  expect(sub.status).toBe(200);
  expect((sub.body as any).outcome).toBe('fast');
  const [c] = await pg`SELECT mount_id, sandbox_id, on_head FROM volume_commits WHERE id = ${b.commitId}`;
  expect([c.mount_id, c.sandbox_id, c.on_head]).toEqual([rep.id, null, true]);
  expect((await replicasOf(v.id))[0].last_commit_id).toBe(b.commitId);

  // A stale epoch, another host, a closed replica: fenced, never forbidden.
  for (const r of [await hostBeginIntent(hostA, body({ generation: rep.epoch - 1 || 99 })), await hostSubmitCommit(hostA, body({ generation: 99 }))]) {
    expect([r.status, (r.body as any).code]).toEqual([409, 'mount_fenced']);
  }
  const elsewhere = await hostSubmitCommit(hostB, body());
  expect([elsewhere.status, (elsewhere.body as any).code]).toEqual([409, 'mount_fenced']);
  // Reports and head waits are the replica's too.
  expect((await hostReportMount(hostA, rep.id, { state: 'mounted', generation: rep.epoch })).status).toBe(200);
  const head = await hostMountHead(hostA, rep.id, { waitMs: '0' });
  expect(head.status).toBe(200);
  expect((head.body as any).head.commitId).toBe(b.commitId);
  expect((await hostMountHead(hostB, rep.id, { waitMs: '0' })).status).toBe(403);

  await pg`UPDATE volume_node_replicas SET closed_at = now(), state = 'closed' WHERE id = ${rep.id}`;
  const late = await hostBeginIntent(hostA, body({ baseCommitId: b.commitId }));
  expect([late.status, (late.body as any).code]).toEqual([409, 'mount_fenced']);
}, 30_000);

dbTest('a closing replica is a departing writer; an unflushed close stays closing until it reports unmounted', async () => {
  const { departingWriters } = await import('../vol/mounts');
  const { hostReportMount } = await import('../vol/hostApi');
  const v = await makeVolume();
  const sbx = await sandbox(hostA);
  await attach(sbx, { mount_path: '/w', volume: v.name, share: 'node' });
  const [rep] = await replicasOf(v.id);
  // Live attachments and a live replica are not departing.
  expect(await departingWriters(v.id)).toEqual({ mounts: 0, merges: 0 });
  holdOps = new Set(['volume.replica.close']);
  try {
    expect((await detach(sbx, '/w')).status).toBe(200);
    await until(async () => (await replicasOf(v.id))[0].state === 'closing');
    expect(await departingWriters(v.id)).toEqual({ mounts: 1, merges: 0 });
    // The host reports the final commit still retrying, then landed.
    expect((await hostReportMount(hostA, rep.id, { state: 'unflushed', generation: rep.epoch })).status).toBe(200);
    expect((await replicasOf(v.id))[0].state).toBe('closing');
    expect((await hostReportMount(hostA, rep.id, { state: 'unmounted', generation: rep.epoch })).status).toBe(200);
    const [r] = await replicasOf(v.id);
    expect([r.state, !!r.closed_at]).toEqual(['closed', true]);
    expect(await departingWriters(v.id)).toEqual({ mounts: 0, merges: 0 });
  } finally {
    holdOps = new Set();
  }
}, 30_000);

dbTest('a boot lists a node attachment with no device, and moves it to private on another host', async () => {
  const { volMountsForCommand } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  const v = await makeVolume();
  const sbx = await sandbox(hostA);
  await attach(sbx, { mount_path: '/n', volume: v.name, share: 'node' });
  await until(async () => { const m = await liveMount(sbx); return m?.state === 'mounted' ? m : null; });
  // A subdir attachment (made here directly: the stand-in host has no gateway to create the folder).
  await pg`UPDATE volume_mounts SET sub_path = 'kids/a' WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
  const before = await liveMount(sbx);
  const [rep] = await replicasOf(v.id);

  const same = await db.transaction((tx: any) => volMountsForCommand(tx, sbx, hostA, 'sandbox.start', true));
  expect(same.volMounts).toEqual([{ share: 'node', mountId: before.id, attachmentId: before.id, replicaId: rep.id, volumeId: v.id, orgId: ORG,
    mountPath: '/n', subPath: 'kids/a', readOnly: false, generation: before.generation }]);
  const after = await liveMount(sbx);
  // Not re-pointed: no new generation, no device, still the replica's.
  expect([after.state, after.generation, after.device_id, after.replica_id]).toEqual(['pending', before.generation, null, rep.id]);

  // The same sandbox booting on host B while the replica lives on A: private there.
  await pg`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes)
           VALUES (${v.id}, ${v.head}, 'kids/a', ${sha('5')}, ${sha('6')}, 1073741824) ON CONFLICT DO NOTHING`;
  const moved = await db.transaction((tx: any) => volMountsForCommand(tx, sbx, hostB, 'sandbox.start', true));
  const vm = moved.volMounts![0] as any;
  expect(vm.share).toBeUndefined();
  expect([vm.mountId, vm.commit.commitId, vm.subPath, vm.generation]).toEqual([before.id, v.head, 'kids/a', before.generation + 1]);
  const conv = await liveMount(sbx);
  expect([conv.share_effective, conv.share_fallback_reason, conv.replica_id, conv.host_id]).toEqual(['private', 'replica_elsewhere', null, hostB]);
  await pg`DELETE FROM volume_subimages WHERE volume_id = ${v.id}`;
}, 30_000);

dbTest('drain converts every node attachment back to private: running ones through a detach, stopped ones in place', async () => {
  const { reconcileNodeShareDrain } = await import('../vol/nodeReplicas');
  const v = await makeVolume();
  const run = await sandbox(hostA);
  const stopped = await sandbox(hostA);
  await attach(run, { mount_path: '/d', volume: v.name, share: 'node' });
  await attach(stopped, { mount_path: '/d', volume: v.name, share: 'node' });
  await until(async () => { const m = await liveMount(stopped); return m?.state === 'mounted'; });
  await until(async () => { const m = await liveMount(run); return m?.state === 'mounted'; });
  await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${stopped}`;
  await pg`UPDATE volume_mounts SET state = 'parked' WHERE sandbox_id = ${stopped} AND unmounted_at IS NULL`;
  const [rep] = await replicasOf(v.id);

  // Off: nothing happens without the flag (or force).
  expect(await reconcileNodeShareDrain()).toEqual({ detaching: 0, converted: 0 });
  await setConfig(K.VOL_NODE_SHARE_DRAIN, true, 'volumes.nodeShare.int');
  try {
    expect(await reconcileNodeShareDrain({ volumeId: v.id })).toEqual({ detaching: 1, converted: 1 });
    const st = await liveMount(stopped);
    expect([st.share_effective, st.share_fallback_reason, st.replica_id, st.state]).toEqual(['private', 'draining', null, 'parked']);
    const det = await cmdsOf('volume.share.detach', (p) => p.sandboxId === run);
    expect(det.map((d: any) => d.payload.convert)).toEqual([true]);
    // The detach completes: the replica closes (its last attachment) and the
    // same row mounts privately at head once that final commit is in.
    const mounted = await until(async () => {
      const m = await liveMount(run);
      return m?.share_effective === 'private' && m.state === 'mounted' ? m : null;
    }, 20_000);
    expect([mounted.share_fallback_reason, mounted.replica_id, mounted.mount_path]).toEqual(['draining', null, '/d']);
    const mountCmd = await cmdsOf('volume.mount', (p) => p.mount?.mountId === mounted.id);
    expect(mountCmd).toHaveLength(1);
    expect(mountCmd[0]!.payload.mount.commit.commitId).toBe(v.head);
    expect(await cmdsOf('volume.replica.close', (p) => p.replicaId === rep.id)).toHaveLength(1);
    // A new node request while draining runs private.
    const late = await sandbox(hostA);
    expect((await (await attach(late, { mount_path: '/d', volume: v.name, share: 'node' })).json() as any).share_fallback_reason).toBe('draining');
    // Nothing left to drain.
    expect(await reconcileNodeShareDrain({ volumeId: v.id })).toEqual({ detaching: 0, converted: 0 });
  } finally {
    await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.nodeShare.int');
  }
}, 30_000);

dbTest('a deleted sandbox ends its attachment and closes the replica; the idle reaper closes one nothing released', async () => {
  const { onSandboxState } = await import('../vol/mounts');
  const { reapIdleReplicas } = await import('../vol/nodeReplicas');
  const v = await makeVolume();
  const sbx = await sandbox(hostA);
  await attach(sbx, { mount_path: '/d', volume: v.name, share: 'node' });
  const [rep] = await replicasOf(v.id);
  await until(async () => (await replicasOf(v.id))[0].state === 'open');
  await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${sbx}`;
  await onSandboxState(sbx, 'deleted');
  await until(async () => (await cmdsOf('volume.replica.close', (p) => p.replicaId === rep.id)).length > 0);

  // An attachment ended behind the CP's back (a reaper's bulk update).
  const v2 = await makeVolume();
  const s2 = await sandbox(hostA);
  await attach(s2, { mount_path: '/d', volume: v2.name, share: 'node' });
  const [rep2] = await replicasOf(v2.id);
  await until(async () => (await replicasOf(v2.id))[0].state === 'open');
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE sandbox_id = ${s2}`;
  await pg`UPDATE volume_node_replicas SET updated_at = now() - interval '5 minutes' WHERE id = ${rep2.id}`;
  expect(await reapIdleReplicas()).toBeGreaterThanOrEqual(1);
  expect((await cmdsOf('volume.replica.close', (p) => p.replicaId === rep2.id)).length).toBe(1);
}, 30_000);

dbTest('placement prefers the host of a live replica over the host that mounted last', async () => {
  const { volumeAffinityHost } = await import('../vol/mounts');
  const v = await makeVolume();
  const s1 = await sandbox(hostA);
  expect([201, 202]).toContain((await attach(s1, { mount_path: '/shared', volume: v.name, share: 'node' })).status);
  await until(async () => (await replicasOf(v.id))[0]?.state === 'open');
  // A private mount on the other host is the newest mount row.
  const s2 = await sandbox(hostB);
  expect([201, 202]).toContain((await attach(s2, { mount_path: '/p', volume: v.name })).status);
  await until(async () => (await liveMount(s2))?.state === 'mounted');
  expect(await volumeAffinityHost([{ vol: { id: v.id } }])).toBe(hostA);
  // With the replica gone, the newest mount row wins again (the detach itself
  // just touched s1's row, so make s2's the newest).
  expect((await detach(s1, '/shared')).status).toBeLessThan(300);
  await until(async () => (await replicasOf(v.id)).every((r: any) => r.closed_at));
  await pg`UPDATE volume_mounts SET updated_at = now() + interval '1 second' WHERE sandbox_id = ${s2}`;
  expect(await volumeAffinityHost([{ vol: { id: v.id } }])).toBe(hostB);
});

dbTest('a replica host at its cap stops attracting placements, and a spilled node attach records replica_host_full (P4)', async () => {
  const { volumeAffinityHosts } = await import('../vol/mounts');
  await setConfig(K.VOL_NODE_SHARE_REPLICA_CAP, 2, 'volumes.nodeShare.int');
  try {
    const v = await makeVolume();
    const s1 = await sandbox(hostA);
    expect([201, 202]).toContain((await attach(s1, { mount_path: '/shared', volume: v.name, share: 'node' })).status);
    await until(async () => (await replicasOf(v.id))[0]?.state === 'open');
    expect(await volumeAffinityHosts([{ vol: { id: v.id } }])).toEqual({ preferHostIds: [hostA], fullReplicaHostIds: [] });
    const s2 = await sandbox(hostA);
    expect([201, 202]).toContain((await attach(s2, { mount_path: '/shared', volume: v.name, share: 'node' })).status);
    // Two attachments on a cap of two: hostA is full, and the newest mount
    // (also on hostA) is no fallback either.
    expect(await volumeAffinityHosts([{ vol: { id: v.id } }])).toEqual({ preferHostIds: [], fullReplicaHostIds: [hostA] });
    // The spill lands on hostB and runs private, with the reason recorded.
    const s3 = await sandbox(hostB);
    const r3 = await attach(s3, { mount_path: '/shared', volume: v.name, share: 'node', share_fallback: 'private' });
    expect([201, 202]).toContain(r3.status);
    const b3 = await r3.json() as any;
    expect([b3.share, b3.share_effective, b3.share_fallback_reason]).toEqual(['node', 'private', 'replica_host_full']);
    // One attachment leaves: hostA has room again and wins the preference back.
    expect((await detach(s2, '/shared')).status).toBeLessThan(300);
    await until(async () => !(await liveMount(s2)));
    expect((await volumeAffinityHosts([{ vol: { id: v.id } }])).preferHostIds).toEqual([hostA]);
    for (const s of [s1, s3]) expect((await detach(s, '/shared')).status).toBeLessThan(300);
  } finally {
    await setConfig(K.VOL_NODE_SHARE_REPLICA_CAP, 64, 'volumes.nodeShare.int');
  }
}, 30_000);

dbTest('volume.prewarm goes only to hosts that run it, once per image, and mounts carry policy.prewarm under the flag (P4)', async () => {
  const { prewarmVolumeOnHost } = await import('../vol/prewarm');
  const { mountPolicy } = await import('../vol/mounts');
  const v = await makeVolume();
  const commit = { commitId: v.head, imageSha: sha('1'), indexSha: sha('e'), sizeBytes: 1073741824 };
  const target = { hostId: hostB, orgId: ORG, volumeId: v.id, commit };
  const prewarms = () => cmdsOf('volume.prewarm', (p) => p.volumeId === v.id);
  await setConfig(K.VOL_PREWARM, false, 'volumes.nodeShare.int');
  expect(mountPolicy(ORG, VOL_V_NODE_REPLICA).prewarm).toBeUndefined();
  expect(mountPolicy(ORG, VOL_V_NODE_REPLICA, true).prewarm).toBeUndefined();
  // Flag off: nothing, even to a host that runs it.
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volPrewarmV": 1}'::jsonb WHERE id = ${hostB}`;
  expect(await prewarmVolumeOnHost(target)).toBeNull();
  await setConfig(K.VOL_PREWARM, true, 'volumes.nodeShare.int');
  try {
    expect(mountPolicy(ORG, VOL_V_NODE_REPLICA).prewarm).toBe(true);
    // Never on a root disk.
    expect(mountPolicy(ORG, VOL_V_NODE_REPLICA, true).prewarm).toBeUndefined();
    // A host that does not advertise it gets nothing.
    expect(await prewarmVolumeOnHost({ ...target, hostId: hostA })).toBeNull();
    const id = await prewarmVolumeOnHost(target);
    expect(id).toBeTruthy();
    const [cmd] = await prewarms();
    expect(cmd.payload).toMatchObject({ orgId: ORG, volumeId: v.id, commit, maxBytes: 8589934592 });
    // The same image again inside the window: deduplicated, even once done.
    await until(async () => (await prewarms())[0]?.status === 'done');
    expect(await prewarmVolumeOnHost(target)).toBeNull();
    // The admin route forces one (a benchmark's drop, here).
    expect(await prewarmVolumeOnHost(target, { force: true, drop: true })).toBeTruthy();
    expect((await prewarms()).at(-1)!.payload.drop).toBe(true);
  } finally {
    await setConfig(K.VOL_PREWARM, false, 'volumes.nodeShare.int');
    await pg`UPDATE hosts SET metadata = metadata - 'volPrewarmV' WHERE id = ${hostB}`;
  }
}, 30_000);

// The per-sandbox mount cap counts disks only: a node attachment is a FUSE
// relay over vsock and takes no PCI slot, so it never counts toward
// volMaxMountsPerSandbox (8); a node request that runs private does.
dbTest('node attachments do not count toward the private mount cap; private ones and fallbacks do', async () => {
  const nodeVol = await makeVolume();
  const diskVol = await makeVolume();
  const s = await sandbox(hostA);
  for (let i = 0; i < 10; i++) {
    const b = await (await attach(s, { mount_path: `/n${i}`, volume: nodeVol.name, share: 'node' })).json() as any;
    expect(b.share_effective).toBe('node');
  }
  for (let i = 0; i < 8; i++) {
    expect([201, 202]).toContain((await attach(s, { mount_path: `/p${i}`, volume: diskVol.name })).status);
  }
  const ninth = await attach(s, { mount_path: '/p8', volume: diskVol.name });
  expect(ninth.status).toBe(403);
  expect(await ninth.json()).toMatchObject({ code: 'quota_exceeded', limit: 'mounts', max: 8 });
  expect((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${s} AND unmounted_at IS NULL`)[0].n).toBe(18);

  // On host B the volume's replica is elsewhere (P1): the node request runs
  // private, so with 8 disks already there it is refused, reason named.
  const sb = await sandbox(hostB);
  for (let i = 0; i < 8; i++) await attach(sb, { mount_path: `/p${i}`, volume: diskVol.name, read_only: true });
  const fallback = await attach(sb, { mount_path: '/n0', volume: nodeVol.name, share: 'node', share_fallback: 'private' });
  expect(fallback.status).toBe(403);
  const fb = await fallback.json() as any;
  expect(fb).toMatchObject({ code: 'quota_exceeded', limit: 'mounts', max: 8 });
  expect(fb.error).toContain('replica_elsewhere');
  expect((await replicasOf(nodeVol.id)).filter((r: any) => !r.closed_at)).toHaveLength(1);

  // A start on a host where the node rows cannot be node-shared: the 8 disks
  // boot, the node rows wait parked (still asking for node) instead of
  // booting a VM with 18 disks.
  const { volMountsForCommand } = await import('../vol/mounts');
  const { db } = await import('../db/client');
  const boot = await volMountsForCommand(db, s, hostB, 'sandbox.start', true);
  expect(boot.volMounts!.filter((m: any) => m.share !== 'node')).toHaveLength(8);
  expect(boot.volMounts!.filter((m: any) => m.share === 'node')).toHaveLength(0);
  const nodeRows = await pg`SELECT state, share_effective, replica_id, error FROM volume_mounts WHERE sandbox_id = ${s} AND unmounted_at IS NULL AND mount_path LIKE '/n%'`;
  expect(nodeRows).toHaveLength(10);
  for (const r of nodeRows) {
    expect([r.state, r.share_effective, r.replica_id]).toEqual(['parked', 'node', null]);
    expect(r.error).toContain('no room');
  }
}, 30_000);

dbTest('GET /v1/volumes/limits says whether node share is on for the org, and both caps', async () => {
  const on = await (await app.request('/v1/volumes/limits')).json() as any;
  expect(on).toMatchObject({ max_mounts_per_sandbox: 8, max_total_mounts_per_sandbox: 64, node_share: true });
  await setConfig(K.VOL_NODE_SHARE_DRAIN, true, 'volumes.nodeShare.int');
  try {
    expect((await (await app.request('/v1/volumes/limits')).json() as any).node_share).toBe(false);
  } finally {
    await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.nodeShare.int');
  }
});
