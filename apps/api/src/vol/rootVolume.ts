// Root volumes: a sandbox whose root disk is a volume (create option
// `root_volume`). The volume starts as a metadata-only copy of a per-template
// seed image (built once per template and disk size by a gateway host, its
// blocks under _platform and shared by every root volume of that template),
// the guest boots from it as /dev/vda, background commits keep it in S3 while
// it runs, a stop is a final commit and a teardown, and a start boots its head
// on any host. Off unless a create asks for it.

import { createHash } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { regionState, volumes, volumeMounts } from '../db/schema';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { volS3, volStorageFingerprint, volRoot, commitDir } from './s3';
import { pickGatewayHost } from './gateway';
import { appendHead, commitById, refOf, VolConflict, writeCommitJson, type VolumeRecord } from './commits';
import { assertCountQuota, copyCommitFiles, resolveVolume, type Author } from './service';
import { newCommitId, newVolumeId } from './paths';
import type { CommitRef } from './format';
import type { PreparedMount } from './mounts';

type Tx = any;
const GIB = 1024 ** 3;

/** The mount path that marks a sandbox's root disk. */
export const ROOT_MOUNT_PATH = '/';

export type RootVolumeOpt = true | { volume: string };

/** Parse the create option: `true` (a new volume from the template) or `{ volume }` (boot an existing one). */
export function parseRootVolumeOpt(v: unknown): RootVolumeOpt | null {
  if (v === undefined || v === null || v === false) return null;
  if (v === true) return true;
  if (typeof v === 'object' && typeof (v as any).volume === 'string' && (v as any).volume) return { volume: (v as any).volume };
  if (typeof v === 'object' && (v as any).volume === true) return true;
  throw new VolConflict(400, 'bad_request', 'root_volume must be true or {"volume": "<name or id>"}');
}

type TemplateLike = { id: string; rootfsPath: string; contentHash?: string | null; hostId?: string | null; manifestS3Key?: string | null; manifestS3Bucket?: string | null; totalSizeBytes?: number | null };

/** The seed's name: one per template build and disk size. */
export function rootSeedKey(tpl: TemplateLike, sizeGiB: number): string {
  const h = createHash('sha256').update([tpl.id, tpl.rootfsPath, tpl.contentHash ?? '', tpl.manifestS3Key ?? '', String(tpl.totalSizeBytes ?? '')].join('|')).digest('hex').slice(0, 12);
  return `${tpl.id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)}-${h}-${sizeGiB}`;
}

const seedStateKey = (fp: string, key: string) => `vol.rootfs.${fp}.${key}`;

export async function rootSeed(fp: string, key: string, sizeGiB: number): Promise<CommitRef | null> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, seedStateKey(fp, key))).limit(1);
  const v = row?.value as any;
  if (!v?.imageSha || !v?.indexSha) return null;
  return { commitId: '', imageSha: v.imageSha, indexSha: v.indexSha, sizeBytes: Number(v.sizeBytes) || sizeGiB * GIB };
}

/** volume.gateway.mkrootfs completion. */
export async function recordRootSeed(fp: string, key: string, r: Record<string, unknown>, hostId: string): Promise<void> {
  const value = { ...r, hostId, at: new Date().toISOString() };
  await db.insert(regionState).values({ key: seedStateKey(fp, key), value, updatedBy: hostId })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostId, updatedAt: new Date() } });
}

/** Queue the seed's build (one in flight per fingerprint and key), on the template's host when it can serve. */
async function ensureRootSeed(fp: string, key: string, tpl: TemplateLike, sizeGiB: number): Promise<void> {
  const inflight = await db.execute(sql`
    SELECT 1 FROM host_commands c
     WHERE c.op = 'volume.gateway.mkrootfs' AND c.status IN ('pending', 'in_progress') AND c.payload->>'key' = ${key}
     LIMIT 1
  `) as any[];
  if (inflight.length) return;
  let hostId: string | null = null;
  if (tpl.hostId) {
    const ok = await db.execute(sql`
      SELECT 1 FROM hosts WHERE id = ${tpl.hostId} AND state = 'ready' AND vol_config_fingerprint = ${fp}
         AND last_heartbeat > NOW() - INTERVAL '60 seconds'
    `) as any[];
    if (ok.length) hostId = tpl.hostId;
  }
  if (!hostId) hostId = (await pickGatewayHost(fp))?.id ?? null;
  if (!hostId) throw new VolConflict(503, 'unavailable', 'no volume-capable host can build the root volume image; retry shortly', { retry_after: 5 });
  await enqueueHostCommand({
    hostId, sandboxId: null, op: 'volume.gateway.mkrootfs',
    payload: { key, source: tpl.rootfsPath, sizeGiB, templateId: tpl.id, manifestS3Key: tpl.manifestS3Key ?? '',
      manifestS3Bucket: tpl.manifestS3Bucket ?? '', totalSizeBytes: Number(tpl.totalSizeBytes ?? 0) },
  });
}

/**
 * A new volume whose head is a byte copy of the template's seed image:
 * metadata only, every block shared with the seed. 503 (retry) while the seed
 * is being built.
 */
export async function createRootVolume(orgId: string, tpl: TemplateLike, sizeGiB: number, author: Author): Promise<VolumeRecord> {
  const s3 = volS3();
  if (!s3) throw new VolConflict(503, 'unavailable', 'object storage is not configured on this control plane');
  const fp = volStorageFingerprint(s3.cfg);
  const key = rootSeedKey(tpl, sizeGiB);
  const seed = await rootSeed(fp, key, sizeGiB);
  if (!seed) {
    await ensureRootSeed(fp, key, tpl, sizeGiB);
    throw new VolConflict(503, 'unavailable', 'the root volume image for this template is being prepared; retry shortly', { retry_after: 5 });
  }
  const gw = await pickGatewayHost(fp);
  const id = newVolumeId();
  const commitId = newCommitId();
  await copyCommitFiles(s3, `${volRoot(s3.cfg)}_platform/rootfs/${key}/`, commitDir(s3.cfg, orgId, id, commitId));
  let init: any = null;
  const row = await db.transaction(async (tx: Tx) => {
    await assertCountQuota(tx, orgId);
    const now = new Date();
    const [v] = await tx.insert(volumes).values({
      id, orgId, name: `root-${id.slice(-20).toLowerCase()}`, type: 'vol', driver: 'vold', kind: 'volume', state: 'available',
      sizeGb: Math.ceil(seed.sizeBytes / GIB), maxBytes: seed.sizeBytes, backingType: 'local_nvme', mountPath: null,
      // A root filesystem is never synced into from head: one writer, explicit pulls only.
      syncMode: 'git',
      storageConfigFingerprint: fp, region: gw?.region ?? null, gatewayHostId: gw?.id ?? null,
      temporary: false, volFormat: 1, updatedAt: now,
    }).returning();
    init = await appendHead(tx, v, {
      id: commitId, kind: 'init', ref: { ...seed, commitId }, logicalBytes: 0, fileCount: 0,
      authorKind: author.kind, authorId: author.id, baseId: null,
    });
    const [fresh] = await tx.select().from(volumes).where(eq(volumes.id, id)).limit(1);
    return fresh;
  });
  if (init) void writeCommitJson(init);
  return row;
}

/** Live (or parked) mounts of a volume: a root volume has exactly one writer, ever. */
async function volumeMountCount(volumeId: string, ex: Tx = db): Promise<number> {
  const [r] = await ex.execute(sql`
    SELECT count(*)::int AS n FROM volume_mounts WHERE volume_id = ${volumeId} AND unmounted_at IS NULL
  `) as any[];
  return Number(r?.n ?? 0);
}

/** The prepared root mount of a create: a new volume from the template, or an existing volume nobody mounts. */
export async function prepareRootMount(orgId: string, opt: RootVolumeOpt, tpl: TemplateLike, diskGb: number, author: Author): Promise<PreparedMount> {
  let vol: VolumeRecord | null;
  if (opt === true) {
    vol = await createRootVolume(orgId, tpl, Math.max(1, diskGb), author);
  } else {
    vol = await resolveVolume(orgId, opt.volume);
    if (!vol) throw new VolConflict(404, 'volume_not_found', `volume ${opt.volume} not found`, { volume: opt.volume });
    if (await volumeMountCount(vol.id)) {
      throw new VolConflict(409, 'root_volume_in_use', `volume ${vol.name} is mounted by another sandbox; a root volume has one writer`);
    }
  }
  const head = vol.headCommitId ? await commitById(vol.headCommitId) : null;
  if (!head) throw new VolConflict(503, 'unavailable', `volume ${vol.name} has no head yet`);
  return { vol, mountPath: ROOT_MOUNT_PATH, readOnly: false, subPath: '', commit: refOf(head), baseCommitId: head.id };
}

/**
 * Inside the create transaction, after the rows are in: refuse when the
 * volume now has a second mount (two creates raced for one root volume), and
 * refuse a plain mount of a volume some sandbox boots from.
 */
export async function assertSingleWriter(tx: Tx, prepared: PreparedMount[]): Promise<void> {
  for (const p of prepared) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${p.vol.id}`}))`);
    const rows = await tx.execute(sql`
      SELECT mount_path FROM volume_mounts WHERE volume_id = ${p.vol.id} AND unmounted_at IS NULL
    `) as Array<{ mount_path: string }>;
    const hasRoot = rows.some((r) => r.mount_path === ROOT_MOUNT_PATH);
    if (hasRoot && rows.length > 1) {
      throw new VolConflict(409, 'root_volume_in_use', `volume ${p.vol.name} is the root disk of a sandbox; it cannot be mounted elsewhere`);
    }
  }
}

/** The root mount row of a sandbox, if it boots from a volume. */
export async function sandboxRootMount(sandboxId: string, ex: Tx = db) {
  const [row] = await ex.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.mountPath, ROOT_MOUNT_PATH), isNull(volumeMounts.unmountedAt))).limit(1);
  return row ?? null;
}

/**
 * Point a stopped sandbox's root mount at its volume's head on `hostId` (next
 * generation), for the sandbox.create that boots it there. Refused while the
 * last session's final commit is still draining on the old host: its overlay
 * holds data the head does not have yet.
 */
export async function repointRootMount(tx: Tx, sandboxId: string, hostId: string): Promise<void> {
  const row = await sandboxRootMount(sandboxId, tx);
  if (!row) throw new VolConflict(409, 'conflict', 'sandbox has no root volume');
  if (row.state === 'unflushed') {
    throw new VolConflict(409, 'root_volume_flushing', 'the last session of this sandbox is still being saved; retry shortly', { retry_after: 5 });
  }
  // Still attached to a device on its last host (the close has not been
  // reported yet): a second generation must never be opened next to it.
  if (['mounted', 'pending', 'pulling', 'unmounting'].includes(row.state)) {
    throw new VolConflict(409, 'root_volume_busy', 'the last session of this sandbox still holds its root disk; retry shortly', { retry_after: 5 });
  }
  const [vol] = await tx.select().from(volumes).where(eq(volumes.id, row.volumeId)).limit(1);
  if (!vol?.headCommitId) throw new VolConflict(503, 'unavailable', 'root volume has no head');
  await tx.update(volumeMounts).set({
    state: 'pending', hostId, generation: sql`${volumeMounts.generation} + 1`, baseCommitId: vol.headCommitId,
    mountedCommitId: vol.headCommitId, error: null, updatedAt: new Date(),
  }).where(eq(volumeMounts.id, row.id));
}
