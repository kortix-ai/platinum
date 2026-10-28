// A mount never runs private or stale silently. `share_fallback` decides what
// a share "node" attach does when node share cannot serve it: "refuse" answers
// 409 share_unavailable and writes nothing, "private" mounts a private copy and
// says why. Without it, a volume that is node-shared now refuses and any other
// falls back. Every mount read says whether the mount is `stale` (the head
// holds a commit it did not write and does not show) and its `durability`.
// Drives the real attach and read routes and the real commit path against real
// Postgres; a stand-in host agent completes every command.

import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from '../vol/paths';
import { GUEST_NODEFS_CAP, GUEST_VOL_CAP } from '../vol/mounts';
import { VOL_V_NODE_REPLICA } from '../vol/meta';
import { submitCommit } from '../vol/commits';
import { sandboxVolumesRoute, volumesRoute } from './volumes';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let ORG = '', hostA = '', hostB = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOLUMES_ENABLED, K.VOL_V1_ENABLED, K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN] as const;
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
const readMount = async (sbx: string, path: string) =>
  await (await app.request(`/v1/sandboxes/${sbx}/volumes/${encodeURIComponent(path)}`)).json() as any;

let hostRunning = true;
const hostLoop = (async () => {
  const { onVolCommandComplete } = await import('../vol/hostApi');
  while (hostRunning) {
    if (DB_READY && hostA) {
      const cmds = await pg`SELECT id, op, host_id, sandbox_id, payload FROM host_commands
                             WHERE host_id IN (${hostA}, ${hostB}) AND status = 'pending'
                               AND op IN ('volume.mount', 'volume.replica.open', 'volume.share.attach') ORDER BY created_at`;
      for (const c of cmds) {
        let result: any = {};
        if (c.op === 'volume.replica.open') result = { replicaId: c.payload.replica.replicaId, epoch: c.payload.replica.epoch, mountpoint: '/x', mountedCommitId: c.payload.replica.commit.commitId };
        if (c.op === 'volume.share.attach') result = { attachmentId: c.payload.attachmentId };
        await pg`UPDATE host_commands SET status = 'done', result = ${pg.json(result)}, finished_at = now() WHERE id = ${c.id}`;
        await onVolCommandComplete({ id: c.id, op: c.op, hostId: c.host_id, sandboxId: c.sandbox_id, payload: c.payload }, { status: 'done', result }, null);
      }
    }
    await Bun.sleep(25);
  }
})();

async function sandbox(host: string): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state: 'running' });
  sbxIds.push(id);
  return id;
}
const liveRows = (sbx: string) => pg`SELECT * FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;
const commandsFor = (sbx: string) => pg`SELECT op FROM host_commands WHERE sandbox_id = ${sbx}`;
const liveReplicas = (vol: string) => pg`SELECT * FROM volume_node_replicas WHERE volume_id = ${vol} AND closed_at IS NULL`;

async function makeVolume(syncMode: 'drive' | 'git' = 'drive'): Promise<{ id: string; name: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1, ${syncMode})`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  volIds.push(id);
  return { id, name: id.toLowerCase(), head };
}

async function withNodeShare(on: boolean, fn: () => Promise<void>) {
  await setConfig(K.VOL_NODE_SHARE, on, 'volumes.shareFallback.int');
  try { await fn(); } finally { await setConfig(K.VOL_NODE_SHARE, true, 'volumes.shareFallback.int'); }
}

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  await setConfig(K.VOLUMES_ENABLED, true, 'volumes.shareFallback.int');
  await setConfig(K.VOL_V1_ENABLED, true, 'volumes.shareFallback.int');
  await setConfig(K.VOL_NODE_SHARE, true, 'volumes.shareFallback.int');
  await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.shareFallback.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_NODE_REPLICA}, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id IN (${hostA}, ${hostB})`;
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP, GUEST_NODEFS_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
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
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'volumes.shareFallback.int')`;
  await pg.end();
}, 30_000);

dbTest('refuse + replica_elsewhere: 409 share_unavailable with the reason, no row, no command, no replica', async () => {
  const v = await makeVolume();
  const sa = await sandbox(hostA);
  const shared = await (await attach(sa, { mount_path: '/w', volume: v.name, share: 'node' })).json() as any;
  expect(shared.share_effective).toBe('node');
  expect(await liveReplicas(v.id)).toHaveLength(1);

  const sb = await sandbox(hostB);
  for (const body of [{ share_fallback: 'refuse' }, {}]) {
    // Explicit, and the default for a volume that is node-shared now.
    const r = await attach(sb, { mount_path: '/w', volume: v.name, share: 'node', ...body });
    expect(r.status).toBe(409);
    const e = await r.json() as any;
    expect([e.code, e.reason, e.share_fallback, e.volume_id]).toEqual(['share_unavailable', 'replica_elsewhere', 'refuse', v.id]);
    expect(e.error).toContain('replica_elsewhere');
    expect(await liveRows(sb)).toHaveLength(0);
    expect((await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE sandbox_id = ${sb}`)[0].n).toBe(0);
    expect(await commandsFor(sb)).toHaveLength(0);
  }
  expect(await liveReplicas(v.id)).toHaveLength(1);

  // Asked to fall back, the same attach mounts private and names why.
  const ok = await attach(sb, { mount_path: '/w', volume: v.name, share: 'node', share_fallback: 'private' });
  expect([201, 202]).toContain(ok.status);
  const b = await ok.json() as any;
  expect([b.share, b.share_effective, b.share_fallback_reason, b.stale, b.durability]).toEqual(['node', 'private', 'replica_elsewhere', false, 'commit']);
}, 30_000);

dbTest('private + flag_off: mounted private with the reason; refuse + flag_off: 409 and no row; the default falls back on a volume no one shares', async () => {
  await withNodeShare(false, async () => {
    const v = await makeVolume();
    const s = await sandbox(hostA);
    const refused = await attach(s, { mount_path: '/a', volume: v.name, share: 'node', share_fallback: 'refuse' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'share_unavailable', reason: 'flag_off' });
    expect(await liveRows(s)).toHaveLength(0);

    const r = await attach(s, { mount_path: '/a', volume: v.name, share: 'node', share_fallback: 'private' });
    expect(r.status).toBe(201);
    const b = await r.json() as any;
    expect([b.share, b.share_effective, b.share_fallback_reason, b.state]).toEqual(['node', 'private', 'flag_off', 'mounted']);
    const [row] = await liveRows(s);
    expect([row.share_requested, row.share_effective, row.share_fallback_reason, row.replica_id]).toEqual(['node', 'private', 'flag_off', null]);

    // No live replica: without share_fallback it falls back as it always has.
    const d = await (await attach(s, { mount_path: '/b', volume: v.name, share: 'node' })).json() as any;
    expect([d.share_effective, d.share_fallback_reason]).toEqual(['private', 'flag_off']);
    // share_fallback never touches a mount that asked to be private.
    const p = await attach(s, { mount_path: '/c', volume: v.name, share_fallback: 'refuse' });
    expect(p.status).toBe(201);
    expect((await p.json() as any).share_effective).toBe('private');
  });
}, 30_000);

dbTest('a kill switch or a drain never refuses by default, even on a node-shared volume; an explicit refuse still does', async () => {
  const v = await makeVolume();
  const sa = await sandbox(hostA);
  expect((await (await attach(sa, { mount_path: '/w', volume: v.name, share: 'node' })).json() as any).share_effective).toBe('node');
  expect(await liveReplicas(v.id)).toHaveLength(1);
  const cases: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    ['draining', () => setConfig(K.VOL_NODE_SHARE_DRAIN, true, 'volumes.shareFallback.int'), () => setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'volumes.shareFallback.int')],
    ['flag_off', () => setConfig(K.VOL_NODE_SHARE, false, 'volumes.shareFallback.int'), () => setConfig(K.VOL_NODE_SHARE, true, 'volumes.shareFallback.int')],
  ];
  for (const [reason, on, off] of cases) {
    await on();
    try {
      const sb = await sandbox(hostB);
      const refused = await attach(sb, { mount_path: '/w', volume: v.name, share: 'node', share_fallback: 'refuse' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'share_unavailable', reason });
      expect(await liveRows(sb)).toHaveLength(0);
      const r = await attach(sb, { mount_path: '/w', volume: v.name, share: 'node' });
      expect([201, 202]).toContain(r.status);
      const b = await r.json() as any;
      expect([b.share, b.share_effective, b.share_fallback_reason]).toEqual(['node', 'private', reason]);
    } finally { await off(); }
  }
}, 30_000);

dbTest('a bad share_fallback is a 400 that writes nothing', async () => {
  const v = await makeVolume();
  const s = await sandbox(hostA);
  const r = await attach(s, { mount_path: '/a', volume: v.name, share: 'node', share_fallback: 'sometimes' });
  expect(r.status).toBe(400);
  expect((await r.json() as any).error).toContain('share_fallback must be "refuse" or "private"');
  expect(await liveRows(s)).toHaveLength(0);
});

dbTest('stale: false after the mount\'s own fast commits and a merge of only its own work, true after an API commit it did not write, false again once it shows the head', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  expect([m.state, m.mounted_commit_id, m.stale, m.durability]).toEqual(['mounted', v.head, false, 'commit']);

  // A commit through the mount, the way the host submits one.
  const commit = (id: string, base: string, img: { imageSha: string; indexSha: string }) => submitCommit({
    volumeId: v.id, commitId: id, baseCommitId: base, ...img, sizeBytes: 1073741824, logicalBytes: 1, fileCount: 1,
    authorKind: 'sandbox', mountId: m.id, sandboxId: s,
  });

  // Its own fast commits move the head; mounted_commit_id stays on the attach commit.
  let base = v.head;
  for (let i = 0; i < 3; i++) {
    const id = newCommitId();
    const r = await commit(id, base, { imageSha: sha(String(i + 2)), indexSha: sha(String(i + 5)) });
    expect(r.outcome).toBe('fast');
    base = id;
  }
  let now = await readMount(s, '/home');
  expect([now.mounted_commit_id, now.stale]).toEqual([v.head, false]);
  expect((await pg`SELECT head_commit_id FROM volumes WHERE id = ${v.id}`)[0].head_commit_id).toBe(base);

  // A merge that folded in only this mount's side commit is its own work too.
  const side = newCommitId(), merged = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, sandbox_id, base_id, image_sha, index_sha, size_bytes)
           VALUES (${side}, ${v.id}, ${ORG}, NULL, false, 'side', 'sandbox', ${m.id}, ${s}, ${v.head}, ${sha('8')}, ${sha('9')}, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, parent_id, base_id, merged_from, image_sha, index_sha, size_bytes)
           VALUES (${merged}, ${v.id}, ${ORG}, 5, true, 'merge', 'system', ${base}, ${base}, ${pg.json([side])}, ${sha('a')}, ${sha('b')}, 1)`;
  await pg`UPDATE volumes SET head_commit_id = ${merged}, commit_seq = 5 WHERE id = ${v.id}`;
  expect((await readMount(s, '/home')).stale).toBe(false);

  // An API write lands on the head: the mount did not write it and does not show it.
  const api = newCommitId();
  const r = await submitCommit({
    volumeId: v.id, commitId: api, baseCommitId: merged, imageSha: sha('c'), indexSha: sha('d'),
    sizeBytes: 1073741824, logicalBytes: 1, fileCount: 1, authorKind: 'api_key', headKind: 'api',
  });
  expect(r.outcome).toBe('fast');
  now = await readMount(s, '/home');
  expect(now.stale).toBe(true);
  // Every read path says so: the sandbox's list and the volume's.
  const list = await (await app.request(`/v1/sandboxes/${s}/volumes`)).json() as any;
  expect(list.mounts.find((x: any) => x.id === m.id).stale).toBe(true);
  const vlist = await (await app.request(`/v1/volumes/${v.name}/mounts`)).json() as any;
  expect(vlist.mounts.find((x: any) => x.id === m.id).stale).toBe(true);

  // Its own commit after that does not make it current: it was never given the
  // API write, so its commit is merged (never fast-forwarded over a head it did
  // not see, #1993), and the mount still does not show the head.
  const own = newCommitId();
  expect((await commit(own, api, { imageSha: sha('f'), indexSha: sha('0') })).outcome).toBe('queued');
  expect((await readMount(s, '/home')).stale).toBe(true);

  // A pull (or any report) that brings it to the head: current again.
  await pg`UPDATE volume_mounts SET mounted_commit_id = ${api} WHERE id = ${m.id}`;
  expect((await readMount(s, '/home')).stale).toBe(false);
}, 30_000);

dbTest('stale is never claimed for a mount that cannot be: node-shared, read-only at a ref, or ended', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const pinned = await attach(s, { mount_path: '/ref', volume: v.name, read_only: true, ref: v.head });
  expect([201, 202]).toContain(pinned.status);
  const ro = await (await attach(s, { mount_path: '/ro', volume: v.name, read_only: true })).json() as any;
  await submitCommit({
    volumeId: v.id, commitId: newCommitId(), baseCommitId: v.head, imageSha: sha('c'), indexSha: sha('d'),
    sizeBytes: 1073741824, logicalBytes: 1, fileCount: 1, authorKind: 'api_key', headKind: 'api',
  });
  expect((await readMount(s, '/ref')).stale).toBe(false);
  // A read-only mount at the head does not see the write either: it says so.
  expect((await readMount(s, '/ro')).stale).toBe(true);
  // An ended mount is not stale.
  await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE id = ${ro.id}`;
  const { mountsWithNames } = await import('../vol/mounts');
  const { eq } = await import('drizzle-orm');
  const { volumeMounts } = await import('../db/schema');
  expect((await mountsWithNames(eq(volumeMounts.id, ro.id)))[0]!.stale).toBe(false);

  // Node-shared: it shows the host's live replica, nothing to pull.
  const dv = await makeVolume('drive');
  const sn = await sandbox(hostA);
  const n = await (await attach(sn, { mount_path: '/w', volume: dv.name, share: 'node' })).json() as any;
  expect(n.share_effective).toBe('node');
  await submitCommit({
    volumeId: dv.id, commitId: newCommitId(), baseCommitId: dv.head, imageSha: sha('c'), indexSha: sha('d'),
    sizeBytes: 1073741824, logicalBytes: 1, fileCount: 1, authorKind: 'api_key', headKind: 'api',
  });
  expect((await readMount(sn, '/w')).stale).toBe(false);
}, 30_000);

// A commit put straight on the head (seq next), the way submitCommit's fast
// path and the merge gateway leave one, so a test controls who wrote it.
async function onHead(volumeId: string, c: { kind: string; mountId?: string | null; generation?: number | null; mergedFrom?: string[] }): Promise<string> {
  const id = newCommitId();
  const [v] = await pg`SELECT head_commit_id, commit_seq FROM volumes WHERE id = ${volumeId}`;
  const seq = Number(v!.commit_seq) + 1;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, generation, parent_id, base_id, merged_from, image_sha, index_sha, size_bytes)
           VALUES (${id}, ${volumeId}, ${ORG}, ${seq}, true, ${c.kind}, ${c.mountId ? 'sandbox' : 'system'}, ${c.mountId ?? null}, ${c.generation ?? null},
                   ${v!.head_commit_id}, ${v!.head_commit_id}, ${pg.json(c.mergedFrom ?? [])}, ${sha('a')}, ${sha('b')}, 1)`;
  await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = ${seq} WHERE id = ${volumeId}`;
  if (c.mountId && c.kind === 'fast') await pg`UPDATE volume_mounts SET last_commit_id = ${id} WHERE id = ${c.mountId}`;
  return id;
}
async function sideOf(volumeId: string, mountId: string | null, o: { base?: string; generation?: number } = {}): Promise<string> {
  const id = newCommitId();
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, mount_id, generation, base_id, image_sha, index_sha, size_bytes)
           VALUES (${id}, ${volumeId}, ${ORG}, NULL, false, 'side', ${mountId ? 'sandbox' : 'system'}, ${mountId}, ${o.generation ?? null}, ${o.base ?? null},
                   ${sha('8')}, ${sha('9')}, 1)`;
  return id;
}

dbTest('stale counts only commits after the mount\'s newest fast commit on the head: what it wrote there is the head it shows', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  const gen = m.generation as number;
  const stale = async () => (await readMount(s, '/home')).stale;

  // A drive sync hands the mount a foreign commit without moving
  // mounted_commit_id; its fast commit on top of it is the head it shows.
  await onHead(v.id, { kind: 'api' });
  expect(await stale()).toBe(true);
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect(await stale()).toBe(false);

  // A foreign commit after the mount's own fast commit is news.
  await onHead(v.id, { kind: 'api' });
  expect(await stale()).toBe(true);
  // Its next fast commit shows the head again.
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect(await stale()).toBe(false);

  // A merge of only its own side commits after that is not news...
  await onHead(v.id, { kind: 'merge', mergedFrom: [await sideOf(v.id, m.id)] });
  expect(await stale()).toBe(false);
  // ...one that folds in another writer's side commit is.
  await onHead(v.id, { kind: 'merge', mergedFrom: [await sideOf(v.id, m.id), await sideOf(v.id, null)] });
  expect(await stale()).toBe(true);
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect(await stale()).toBe(false);

  // A fast commit from an earlier generation of the mount (not the one a
  // memory resume still runs) is not a point it shows now: the walk starts
  // from mounted_commit_id and finds the foreign commits.
  await pg`UPDATE volume_mounts SET generation = ${gen + 1} WHERE id = ${m.id}`;
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect(await stale()).toBe(true);
}, 30_000);

dbTest('stale with a side commit as the mount\'s last commit falls back to the walk from what it shows', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: m.generation });
  // Its next commit was queued as a side commit (last_commit_id moves to it),
  // and only its own work is on the head: not stale.
  const side = await sideOf(v.id, m.id);
  await pg`UPDATE volume_mounts SET last_commit_id = ${side} WHERE id = ${m.id}`;
  await onHead(v.id, { kind: 'merge', mergedFrom: [side] });
  expect((await readMount(s, '/home')).stale).toBe(false);
  // A foreign commit anywhere after mounted_commit_id is found by that walk.
  await onHead(v.id, { kind: 'api' });
  expect((await readMount(s, '/home')).stale).toBe(true);
}, 30_000);

dbTest('stale for an own side commit is judged from its base: what the mount shows is that base and its own changes', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  const gen = m.generation as number;
  const stale = async () => (await readMount(s, '/home')).stale;
  // A drive sync handed it a foreign commit; it committed on top of it.
  await onHead(v.id, { kind: 'api' });
  const fast = await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect(await stale()).toBe(false);
  // Its next commit met a busy volume and was queued; a merge of it is the
  // newest head commit and last_commit_id names the side commit.
  const side = await sideOf(v.id, m.id, { base: fast, generation: gen });
  await pg`UPDATE volume_mounts SET last_commit_id = ${side} WHERE id = ${m.id}`;
  await onHead(v.id, { kind: 'merge', mergedFrom: [side] });
  expect(await stale()).toBe(false);
  // The next one is based on that side commit: followed to the head commit its chain started from.
  const side2 = await sideOf(v.id, m.id, { base: side, generation: gen });
  await pg`UPDATE volume_mounts SET last_commit_id = ${side2} WHERE id = ${m.id}`;
  await onHead(v.id, { kind: 'merge', mergedFrom: [side2] });
  expect(await stale()).toBe(false);
  // Another writer's commit after its base is news.
  await onHead(v.id, { kind: 'api' });
  expect(await stale()).toBe(true);
}, 30_000);

dbTest('stale counts a memory-resumed mount\'s commits of the generation it still runs', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  const gen = m.generation as number;
  await onHead(v.id, { kind: 'api' });
  // The start re-pointed the row to gen + 1 (prev_generation = gen) and the
  // resumed guest still commits as gen until its mounted report lands.
  await pg`UPDATE volume_mounts SET generation = ${gen + 1}, prev_generation = ${gen} WHERE id = ${m.id}`;
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: gen });
  expect((await readMount(s, '/home')).stale).toBe(false);
  await onHead(v.id, { kind: 'api' });
  expect((await readMount(s, '/home')).stale).toBe(true);
}, 30_000);

dbTest('volume health counts a mount behind from the same point as its stale', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  const health = async () => {
    const h = await (await app.request(`/v1/volumes/${v.id}/health?probe=false`)).json() as any;
    const it = h.mounts.items.find((i: any) => i.mount_id === m.id);
    return [it.stale, it.commits_behind, (await readMount(s, '/home')).stale];
  };
  await onHead(v.id, { kind: 'api' });
  expect(await health()).toEqual([true, 1, true]);
  await onHead(v.id, { kind: 'fast', mountId: m.id, generation: m.generation });
  expect(await health()).toEqual([false, 0, false]);
  await onHead(v.id, { kind: 'api' });
  await onHead(v.id, { kind: 'api' });
  expect(await health()).toEqual([true, 2, true]);
}, 30_000);

// Own commits that give no point the mount shows (no generation: a host from
// before generations), more of them than the probe looks at.
async function ownWithoutPoint(volumeId: string, mountId: string, n: number) {
  for (let i = 0; i < n; i++) await onHead(volumeId, { kind: 'fast', mountId, generation: null });
}

dbTest('stale past the probe window: news after many own commits is found, and none reads as not stale', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  await ownWithoutPoint(v.id, m.id, 70);
  expect((await readMount(s, '/home')).stale).toBe(false);
  await onHead(v.id, { kind: 'api' });
  await ownWithoutPoint(v.id, m.id, 3);
  expect((await readMount(s, '/home')).stale).toBe(true);
  const { staleMountIds } = await import('../vol/mounts');
  const [row] = await pg`SELECT * FROM volume_mounts WHERE id = ${m.id}`;
  expect([...await staleMountIds([{ ...row, unmountedAt: null, pinnedCommitId: null, shareEffective: row!.share_effective, mountedCommitId: row!.mounted_commit_id } as any])]).toEqual([m.id]);
}, 60_000);

dbTest('a stale walk that cannot finish in 2 s reads as not stale instead of holding or failing the read', async () => {
  const v = await makeVolume('git');
  const s = await sandbox(hostA);
  const m = await (await attach(s, { mount_path: '/home', volume: v.name })).json() as any;
  await ownWithoutPoint(v.id, m.id, 70);
  await onHead(v.id, { kind: 'api' });
  expect((await readMount(s, '/home')).stale).toBe(true);

  // The walk past the probe window runs 4 s inside its transaction.
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  const real = db.transaction.bind(db);
  const spy = spyOn(db, 'transaction').mockImplementation(((fn: (tx: any) => Promise<unknown>) => real(async (tx: any) => {
    let calls = 0;
    return fn(new Proxy(tx, {
      get: (t, p, r) => p !== 'execute' ? Reflect.get(t, p, r) : async (q: any) => {
        const out = await t.execute(q);
        if (calls++ === 0) await t.execute(sql`SELECT pg_sleep(4)`);
        return out;
      },
    }));
  })) as any);
  try {
    const t0 = Date.now();
    expect((await readMount(s, '/home')).stale).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3_500);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); }
  expect((await readMount(s, '/home')).stale).toBe(true);
}, 30_000);
