// The replica lock (vol/nodeReplicas.ts lockReplicaFor): attaching to a node
// replica already live on the host takes the volume's vol-replica lock
// shared, so attaches never queue behind one another; opening or closing one
// takes it exclusive. Each attach here is the spawn transaction's node-share
// step as vol/createMounts.ts runs it (2 s lock_timeout, nodeShareColumns,
// the mount row), held open a while for the rest of a create's work. Then
// the races the lock closes, many times each: attach vs close, two first
// attaches opening at once (one host, and two hosts with P2 off), attach vs
// volume delete.

import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { K, setConfig } from '../config';
import { makeClient, url } from '../db/client';
import { volumeMounts } from '../db/schema';
import { newCommitId, newMountId, newVolumeId } from './paths';
import { GUEST_NODEFS_CAP, GUEST_VOL_CAP } from './mounts';
import { VOL_V_NODE_REPLICA } from './meta';
import { isLockTimeout, MOUNT_LOCK_TIMEOUT_MS } from './createMounts';
import { newReplicaId, nodeShareColumns, releaseReplica } from './nodeReplicas';
import { assertAttachBeside } from './rootVolume';
import { deleteVolume } from './service';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const pg = intPg();
const N = Number(process.env.PT_TEST_REPLICA_ATTACHES ?? 200);
// One connection per attach in flight. A stock Postgres allows 100 in all and
// other int files share it; a throwaway one started with more runs all N at once.
const CONC = Math.min(N, Number(process.env.PT_TEST_REPLICA_ATTACH_CONC ?? 40));
const HOLD_MS = 100;
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'c'.repeat(64);
let ORG = '', hostA = '', hostB = '', tpl = '';
const volIds: string[] = [];
const sbxIds: string[] = [];
const FLAGS = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_DRAIN] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];
let client: ReturnType<typeof makeClient> | null = null;

type Vol = { id: string; orgId: string; name: string; syncMode: string; head: string };
async function makeVolume(): Promise<Vol> {
  const id = newVolumeId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostA}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  volIds.push(id);
  return { id, orgId: ORG, name: id.toLowerCase(), syncMode: 'drive', head };
}
async function openReplica(vol: Vol, host: string): Promise<string> {
  const id = newReplicaId();
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id, open_commit_id)
           VALUES (${id}, ${vol.id}, ${ORG}, ${host}, 1, 'open', ${vol.head}, ${vol.head})`;
  return id;
}
async function sandboxes(n: number, host: string): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId: host }, { state: 'running' }));
  sbxIds.push(...out);
  return out;
}

type Attach = { ok: true; waitMs: number; replicaId: string | null; reason: string | null } | { ok: false; code: string };
/**
 * One sandbox's node attach in its own transaction, as the spawn runs it:
 * lock_timeout 2 s, the share step, the mount row, then `holdMs` more of the
 * transaction. `delete`: the attach route's single-writer check first
 * (rootVolume.ts assertAttachBeside), the lock a volume delete waits on.
 */
async function attachTx(vol: Vol, sbx: string, host: string, holdMs: number, opts: { delete?: boolean } = {}): Promise<Attach> {
  let out: Attach | null = null;
  try {
    await client!.db.transaction(async (tx: any) => {
      await tx.execute(sql`SELECT set_config('lock_timeout', ${`${MOUNT_LOCK_TIMEOUT_MS}ms`}, true)`);
      if (opts.delete) await assertAttachBeside(tx, { id: vol.id, name: vol.name, deleteWithSandbox: false });
      const t1 = performance.now();
      const cols: any = await nodeShareColumns(ORG, 'node', { hostId: host, templateId: tpl, vol, mountPath: '/shared', fallback: 'private' }, tx);
      const waitMs = performance.now() - t1;
      await tx.insert(volumeMounts).values({
        id: newMountId(), volumeId: vol.id, orgId: ORG, sandboxId: sbx, hostId: host, mountPath: '/shared', subPath: '',
        readOnly: false, generation: 1, baseCommitId: vol.head, mountedCommitId: vol.head, state: 'pending', ...cols,
      });
      if (holdMs > 0) await tx.execute(sql`SELECT pg_sleep(${holdMs / 1000})`);
      out = { ok: true, waitMs, replicaId: cols.replicaId ?? null, reason: cols.shareFallbackReason ?? null };
    });
  } catch (e: any) {
    return { ok: false, code: isLockTimeout(e) ? 'volume_locked' : String(e?.code ?? e?.message ?? e) };
  }
  return out!;
}
const jitter = (ms: number) => Bun.sleep(Math.floor(Math.random() * ms));

async function pooled<T>(items: T[], conc: number, fn: (x: T) => Promise<Attach>): Promise<Attach[]> {
  const res: Attach[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (next < items.length) { const i = next++; res[i] = await fn(items[i]!); }
  }));
  return res;
}

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  await setConfig(K.VOL_NODE_SHARE, true, 'nodeReplicaLock.int');
  await setConfig(K.VOL_NODE_SHARE_DRAIN, false, 'nodeReplicaLock.int');
  ORG = await makeOrg(pg);
  hostA = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  hostB = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = ${VOL_V_NODE_REPLICA}, vol_config_fingerprint = ${FP}, unarchive_refs_v = 1 WHERE id IN (${hostA}, ${hostB})`;
  tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = ${pg.json([GUEST_VOL_CAP, GUEST_NODEFS_CAP])}, guest_caps_at = now() WHERE id = ${tpl}`;
  client = makeClient(url, CONC + 4, 'nodeReplicaLock.int');
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await client?.sql.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM host_commands WHERE host_id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(volIds)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(volIds)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM hosts WHERE id IN (${hostA}, ${hostB})`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'nodeReplicaLock.int')`;
  await pg.end();
}, 60_000);

dbTest(`${N} attaches to a replica already open on the host do not queue behind one another`, async () => {
  const vol = await makeVolume();
  const rid = await openReplica(vol, hostA);
  const sbx = await sandboxes(N, hostA);
  const t0 = performance.now();
  const res = await pooled(sbx, CONC, (s) => attachTx(vol, s, hostA, HOLD_MS));
  const wallMs = performance.now() - t0;
  const locked = res.filter((r) => !r.ok && r.code === 'volume_locked').length;
  const failed = res.filter((r) => !r.ok).map((r: any) => r.code);
  const waits = res.flatMap((r) => (r.ok ? [r.waitMs] : [])).sort((a, b) => a - b);
  const maxWait = waits.at(-1) ?? 0;
  const p50 = waits[Math.floor(waits.length / 2)] ?? 0;
  console.log(`[replica-lock] n=${N} conc=${CONC} hold=${HOLD_MS}ms wall=${wallMs.toFixed(0)}ms share_step_p50=${p50.toFixed(1)}ms max=${maxWait.toFixed(1)}ms volume_locked=${locked} other_errors=${failed.length - locked}`);
  expect(locked).toBe(0);
  expect(failed).toEqual([]);
  expect(res.every((r) => r.ok && r.replicaId === rid)).toBe(true);
  // One after another this is N x HOLD_MS (20 s at 200); side by side about N / CONC x HOLD_MS.
  expect(wallMs).toBeLessThan((N * HOLD_MS) / 4);
  expect(maxWait).toBeLessThan(MOUNT_LOCK_TIMEOUT_MS / 2);
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM volume_mounts WHERE replica_id = ${rid} AND unmounted_at IS NULL`;
  expect(n).toBe(N);
  // Nothing was opened: every attach joined the open replica.
  const opens = await pg`SELECT 1 FROM host_commands WHERE host_id = ${hostA} AND op = 'volume.replica.open' AND payload->'replica'->>'volumeId' = ${vol.id}`;
  expect(opens.length).toBe(0);
}, 120_000);

dbTest('an attach racing the close of its replica never lands on a closing replica', async () => {
  const RUNS = 60;
  const sbx = await sandboxes(RUNS, hostA);
  let attachedFirst = 0, closedFirst = 0;
  for (let i = 0; i < RUNS; i++) {
    const vol = await makeVolume();
    const rid = await openReplica(vol, hostA);
    const [a, closed] = await Promise.all([
      jitter(8).then(() => attachTx(vol, sbx[i]!, hostA, Math.floor(Math.random() * 15))),
      jitter(8).then(() => releaseReplica(rid)),
    ]);
    expect(a.ok).toBe(true);
    const [r] = await pg`SELECT state FROM volume_node_replicas WHERE id = ${rid}`;
    const live = await pg`SELECT replica_id, share_effective, share_fallback_reason FROM volume_mounts WHERE volume_id = ${vol.id} AND unmounted_at IS NULL`;
    if (closed) {
      // The close won: the attach saw it and ran private.
      closedFirst++;
      expect(r.state).toBe('closing');
      expect(live.map((m: any) => [m.replica_id, m.share_effective, m.share_fallback_reason])).toEqual([[null, 'private', 'replica_closing']]);
    } else {
      // The attach won: the close saw its row and left the replica open.
      attachedFirst++;
      expect(r.state).toBe('open');
      expect(live.map((m: any) => m.replica_id)).toEqual([rid]);
    }
  }
  console.log(`[replica-lock] attach vs close x${RUNS}: attach first ${attachedFirst}, close first ${closedFirst}`);
  expect(attachedFirst + closedFirst).toBe(RUNS);
}, 120_000);

dbTest('first attaches racing on one host open one replica; on two hosts with P2 off, one replica host', async () => {
  const RUNS = 20, K_ = 8;
  const sbxA = await sandboxes(RUNS * K_, hostA);
  const sbxB = await sandboxes(RUNS * (K_ / 2), hostB);
  for (let i = 0; i < RUNS; i++) {
    const vol = await makeVolume();
    const two = i % 2 === 1; // odd runs: half the attaches on host B too
    const jobs = Array.from({ length: K_ }, (_, j) => (two && j % 2 === 1
      ? { s: sbxB[i * (K_ / 2) + (j >> 1)]!, h: hostB }
      : { s: sbxA[i * K_ + j]!, h: hostA }));
    const res = await Promise.all(jobs.map((j) => jitter(5).then(() => attachTx(vol, j.s, j.h, Math.floor(Math.random() * 10)))));
    expect(res.filter((r) => !r.ok)).toEqual([]);
    const reps = await pg`SELECT id, host_id FROM volume_node_replicas WHERE volume_id = ${vol.id} AND closed_at IS NULL`;
    expect(reps.length).toBe(1);
    const opens = await pg`SELECT 1 FROM host_commands WHERE op = 'volume.replica.open' AND payload->'replica'->>'volumeId' = ${vol.id}`;
    expect(opens.length).toBe(1);
    const live = await pg`SELECT host_id, replica_id, share_fallback_reason FROM volume_mounts WHERE volume_id = ${vol.id} AND unmounted_at IS NULL`;
    for (const m of live as any[]) {
      if (m.host_id === reps[0]!.host_id) expect(m.replica_id).toBe(reps[0]!.id);
      else expect([m.replica_id, m.share_fallback_reason]).toEqual([null, 'replica_elsewhere']);
    }
  }
}, 120_000);

dbTest('an attach racing a volume delete: never a deleted volume with a live mount', async () => {
  const RUNS = 40;
  const sbx = await sandboxes(RUNS, hostA);
  let deleted = 0, kept = 0;
  for (let i = 0; i < RUNS; i++) {
    const vol = await makeVolume();
    await openReplica(vol, hostA);
    const [rec] = await pg`SELECT * FROM volumes WHERE id = ${vol.id}`;
    const [a, d] = await Promise.all([
      jitter(8).then(() => attachTx(vol, sbx[i]!, hostA, Math.floor(Math.random() * 15), { delete: true })),
      jitter(8).then(() => deleteVolume({ ...rec, id: vol.id, name: vol.name, orgId: ORG } as any)),
    ]);
    const [v] = await pg`SELECT deleted_at FROM volumes WHERE id = ${vol.id}`;
    const live = await pg`SELECT 1 FROM volume_mounts WHERE volume_id = ${vol.id} AND unmounted_at IS NULL`;
    if (v.deleted_at) {
      deleted++;
      expect(live.length).toBe(0);
      expect(a.ok).toBe(false); // volume_not_found / deleted, from assertVolumeLive
    } else {
      kept++;
      expect('busy' in d).toBe(true);
      expect(live.length).toBe(1);
    }
  }
  console.log(`[replica-lock] attach vs delete x${RUNS}: deleted first ${deleted}, attach first ${kept}`);
}, 120_000);
