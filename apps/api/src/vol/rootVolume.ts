// Root volumes: a sandbox whose root disk is a volume (create option
// `root_volume`). The volume starts as a metadata-only copy of a per-template
// seed image (built once per template build and disk size by a gateway host,
// when the build finishes or on the first create that needs it, as
// vol.root_seed_policy says; its blocks under _platform and shared by every
// root volume of that template), the guest boots from it as /dev/vda,
// background commits keep it in S3 while it runs, a stop is a final commit
// and a teardown, and a start boots its head on any host. Off unless
// flags.vol_root_volume_enabled (or the org's rootVolume override) is on and
// a create asks for it.
//
// One writer, enforced in three places: the create refuses a second mount of a
// root volume, the start re-points the mount to the next generation only once
// the last one has closed, and every commit is fenced on the mount's host and
// generation (commits.ts assertRootWriter), so a host that was cut off cannot
// land anything on a head another host booted.
//
// A volume made by `root_volume: true` belongs to its sandbox: it is marked
// (mount_path '/', attached_to = the sandbox), does not count against the
// org's volume limit, and is deleted once its sandbox is.

import { createHash } from 'node:crypto';
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { inOrder, refusalDetail, refuseWhen } from '../db/pipeline';
import { regionState, sandboxes, templates, volumes, volumeMounts } from '../db/schema';
import { headKey, mountKey, notifyVol } from './events';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { K, platformSweepMode, retiredBool, retiredNumber, rootSeedPolicy, rootVolumeEnabled } from '../config';
import { historyPolicy } from './policy';
import { volS3, volStorageFingerprint, commitDir, deleteObject, isNotFound, platformRootfsDir } from './s3';
import { pickGatewayHost } from './gateway';
import { appendHead, commitById, refOf, VolConflict, writeCommitJson, type CommitRecord, type VolumeRecord } from './commits';
import { DEVICE_HELD_STATES } from './volumeMountState';
import { assertNewVolumeFormat, BUSY_MOUNT_STATES, copyCommitFiles, deleteVolume, forkVolume, NEW_VOLUME_FORMAT, resolveVolume, type Author } from './service';
import { newCommitId, newVolumeId } from './paths';
import { startQuery } from '../db/startQuery';
import type { CommitRef } from './format';
import type { PreparedMount } from './mounts';
import { eachLimit } from './sweep';
import { captureMessage } from '../observability';
import { ownerError } from './ownerError';

type Tx = any;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The mount path that marks a sandbox's root disk. */
export const ROOT_MOUNT_PATH = '/';

/** How long a create waits for a seed that is being built before it answers 503. */
const SEED_WAIT_MS = 60_000;

type RootVolumeOpt = true | { volume: string; deleteWithSandbox?: boolean };

/**
 * Parse the create option: `true` (a new volume from the template, deleted
 * with the sandbox) or `{ volume, delete_with_sandbox? }` (boot an existing
 * volume; it outlives the sandbox unless delete_with_sandbox).
 */
export function parseRootVolumeOpt(v: unknown): RootVolumeOpt | null {
  if (v === undefined || v === null || v === false) return null;
  if (v === true) return true;
  if (typeof v === 'object' && (v as any).volume === true) return true;
  if (typeof v === 'object' && typeof (v as any).volume === 'string' && (v as any).volume) {
    return { volume: (v as any).volume, deleteWithSandbox: (v as any).delete_with_sandbox === true };
  }
  throw new VolConflict(400, 'bad_request', 'root_volume must be true or {"volume": "<name or id>"}');
}

type TemplateLike = {
  id: string; rootfsPath: string; contentHash?: string | null; hostId?: string | null; manifestS3Key?: string | null;
  manifestS3Bucket?: string | null; manifestSha256?: string | null; totalSizeBytes?: number | null; defaultDiskGb?: number | null;
};

/**
 * The seed's name: one per template build and disk size. Every field that
 * changes when the template's bytes change is in it (a rebuild in place gets
 * a new manifest), so a stale seed is never reused.
 */
export function rootSeedKey(tpl: TemplateLike, sizeGiB: number): string {
  const h = createHash('sha256').update([tpl.id, tpl.rootfsPath, tpl.contentHash ?? '', tpl.manifestS3Key ?? '',
    String(tpl.totalSizeBytes ?? ''), tpl.manifestSha256 ?? ''].join('|')).digest('hex').slice(0, 12);
  return `${tpl.id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)}-${h}-${sizeGiB}`;
}

const SEED_PREFIX = 'vol.rootfs.';
const seedStateKey = (fp: string, key: string) => `${SEED_PREFIX}${fp}.${key}`;

/**
 * vol.root_seed_policy = lazy: a seed no root_volume create used for this
 * long is retired (reapRootSeeds), and the next create of its template builds
 * it again. Prod 2026-11-05: 1,098 seeds of 894 templates, ~1.4 TB of blocks
 * under _platform, built by every template build for two live root volumes.
 */
export const SEED_IDLE_DAYS = 7;
export const seedIdleMs = (): number => Math.max(1, retiredNumber(K.VOL_ROOT_SEED_IDLE_DAYS, SEED_IDLE_DAYS) || SEED_IDLE_DAYS) * DAY;
/**
 * How long a retired seed keeps its image.json and index.bin: the block
 * sweep's trash window. A create that read the seed's row before it was
 * retired copies them seconds later and is a volume, walked by every _platform
 * sweep, long before they go; the _platform sweep roots every seed dir there is.
 */
export const seedGraceMs = (): number => historyPolicy().trashMs;
/**
 * Whether a seed is retired in two steps (marked, then its files a grace
 * period later): under the lazy policy, and whenever the _platform sweep runs,
 * whose safety rests on that grace. Otherwise (the defaults) the reaper does
 * what it did before: the row and the files go in one cycle.
 */
export const seedTwoPhase = (): boolean => rootSeedPolicy() === 'lazy' || platformSweepMode() !== 'off';
/** A seed's usage is stamped at most this often (one conditional write per create past it). */
const SEED_USED_STAMP_MS = HOUR;

export async function rootSeed(fp: string, key: string, sizeGiB: number): Promise<CommitRef | null> {
  const [row] = await db.select().from(regionState).where(eq(regionState.key, seedStateKey(fp, key))).limit(1);
  const v = row?.value as any;
  if (!v?.imageSha || !v?.indexSha) return null;
  // Retired (reapRootSeeds): serves no new create. Its files stay a grace
  // period, so building it again (the gateway finds the dir) is quick.
  if (v.reapedAt) return null;
  return { commitId: '', imageSha: v.imageSha, indexSha: v.indexSha, sizeBytes: Number(v.sizeBytes) || sizeGiB * GIB };
}

/**
 * A create made a root volume from the seed: what keeps it from being
 * retired as idle, and what tells a rebuild of its template to prebuild it.
 * One conditional statement, at most once an hour per seed; never fails a create.
 */
async function markSeedUsed(fp: string, key: string): Promise<void> {
  const at = new Date().toISOString();
  await db.execute(sql`
    UPDATE region_state SET value = value || ${JSON.stringify({ usedAt: at })}::jsonb, updated_at = now()
     WHERE key = ${seedStateKey(fp, key)} AND value->>'reapedAt' IS NULL
       AND (value->>'usedAt' IS NULL OR (value->>'usedAt')::timestamptz < ${new Date(Date.now() - SEED_USED_STAMP_MS).toISOString()}::timestamptz)
  `);
}

/** volume.gateway.mkrootfs completion. */
export async function recordRootSeed(fp: string, key: string, r: Record<string, unknown>, hostId: string, templateId?: string | null): Promise<void> {
  const value = { ...r, hostId, templateId: templateId ?? null, at: new Date().toISOString() };
  await db.insert(regionState).values({ key: seedStateKey(fp, key), value, updatedBy: hostId })
    .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: hostId, updatedAt: new Date() } });
}

/** Queue the seed's build (one in flight per key), on the template's host when it can serve. False: one was in flight. */
async function ensureRootSeed(fp: string, key: string, tpl: TemplateLike, sizeGiB: number): Promise<boolean> {
  const inflight = await db.execute(sql`
    SELECT 1 FROM host_commands c
     WHERE c.op = 'volume.gateway.mkrootfs' AND c.status IN ('pending', 'in_progress') AND c.payload->>'key' = ${key}
     LIMIT 1
  `) as any[];
  if (inflight.length) return false;
  let hostId: string | null = null;
  if (tpl.hostId) {
    const ok = await db.execute(sql`
      SELECT 1 FROM hosts WHERE id = ${tpl.hostId} AND state = 'ready' AND vol_config_fingerprint = ${fp}
         AND last_heartbeat > NOW() - INTERVAL '60 seconds'
    `) as any[];
    if (ok.length) hostId = tpl.hostId;
  }
  if (!hostId) hostId = (await pickGatewayHost(fp, null, undefined, 0, false))?.id ?? null;
  if (!hostId) throw new VolConflict(503, 'unavailable', 'no volume-capable host can build the root volume image; retry shortly', { retry_after: 5 });
  await enqueueHostCommand({
    hostId, sandboxId: null, op: 'volume.gateway.mkrootfs',
    payload: { key, source: tpl.rootfsPath, sizeGiB, templateId: tpl.id, manifestS3Key: tpl.manifestS3Key ?? '',
      manifestS3Bucket: tpl.manifestS3Bucket ?? '', totalSizeBytes: Number(tpl.totalSizeBytes ?? 0) },
  });
  return true;
}

/** The seed, waiting up to `waitMs` for a build in flight (or one this call starts). */
async function awaitRootSeed(fp: string, key: string, tpl: TemplateLike, sizeGiB: number, waitMs: number): Promise<CommitRef | null> {
  let seed = await rootSeed(fp, key, sizeGiB);
  if (seed) return seed;
  await ensureRootSeed(fp, key, tpl, sizeGiB);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 500));
    seed = await rootSeed(fp, key, sizeGiB);
    if (seed) return seed;
    // A build that failed is queued again (maxAttempts covers the transient ones).
    if (Date.now() + 500 < until) await ensureRootSeed(fp, key, tpl, sizeGiB).catch(() => {});
  }
  return null;
}

/** What a seed build and its liveness test need of a template: never build_logs. */
const SEED_TEMPLATE_COLUMNS = {
  id: templates.id, state: templates.state, rootfsPath: templates.rootfsPath, contentHash: templates.contentHash,
  manifestS3Key: templates.manifestS3Key, totalSizeBytes: templates.totalSizeBytes, manifestSha256: templates.manifestSha256,
};
const SEED_BUILD_COLUMNS = {
  ...SEED_TEMPLATE_COLUMNS, orgId: templates.orgId, hostId: templates.hostId, manifestS3Bucket: templates.manifestS3Bucket,
  defaultDiskGb: templates.defaultDiskGb,
};

/** vol.root_seed_policy = eager: the disk sizes a template's seeds are built for ahead of the first create. */
export function seedSizesFor(tpl: TemplateLike): number[] {
  const sizes = new Set<number>([Math.max(1, Number(tpl.defaultDiskGb ?? 0) || 2)]);
  for (const s of (process.env.PT_ROOT_SEED_SIZES_GB ?? '10').split(',')) {
    const n = Number(s.trim());
    if (Number.isInteger(n) && n >= 1 && n <= 100 && n >= Number(tpl.defaultDiskGb ?? 0)) sizes.add(n);
  }
  return [...sizes];
}

/**
 * The disk sizes root volumes were made at from any build of the template
 * within seedIdleMs: what a rebuild prebuilds. Read from the template's seed
 * rows (usedAt, markSeedUsed), retired ones included: a rebuild retires the
 * old build's seed, and its use is what the new build's prebuild follows.
 */
export async function usedSeedSizes(fp: string, templateId: string, now = Date.now()): Promise<number[]> {
  const rows = await db.execute(sql`
    SELECT key, value->>'usedAt' AS used FROM region_state
     WHERE key LIKE ${`${SEED_PREFIX}${fp}.%`} AND value->>'templateId' = ${templateId} AND value->>'usedAt' IS NOT NULL
  `) as Array<{ key: string; used: string | null }>;
  const sizes = new Set<number>();
  for (const r of rows) {
    const used = Date.parse(r.used ?? '');
    const m = r.key.match(/-(\d+)$/);
    if (m && Number.isFinite(used) && now - used < seedIdleMs()) sizes.add(Number(m[1]));
  }
  return [...sizes].sort((a, b) => a - b);
}

/**
 * A template build finished: queue the seeds the first root_volume creates
 * of this build will want, so they do not wait for one. Returns how many it
 * queued. As vol.root_seed_policy says:
 *
 * - eager (default, the behaviour before the policy existed): while
 *   flags.vol_root_volume_enabled is on globally, the template's default disk
 *   size and PT_ROOT_SEED_SIZES_GB (an org override alone builds lazily, on its
 *   first create).
 * - lazy: only the sizes root volumes were made at from this template within
 *   seedIdleMs (usedSeedSizes), while root volumes are on for its org. A
 *   template no root volume is made from gets none: its first create builds
 *   the seed (createRootVolume waits up to SEED_WAIT_MS for it). Every build
 *   built two seeds under eager: prod 2026-11-05 had 1,098 seeds of 894
 *   templates, ~1.4 TB under _platform, and two live root volumes.
 */
export async function buildRootSeedsForTemplate(templateId: string): Promise<number> {
  const lazy = rootSeedPolicy() === 'lazy';
  if (!lazy && !retiredBool(K.VOL_ROOT_VOLUME, false)) return 0;
  const s3 = volS3();
  if (!s3) return 0;
  const fp = volStorageFingerprint(s3.cfg);
  const [tpl] = await db.select(SEED_BUILD_COLUMNS).from(templates).where(eq(templates.id, templateId)).limit(1);
  if (!tpl || tpl.state !== 'ready') return 0;
  let sizes: number[];
  if (lazy) {
    if (!(tpl.orgId ? rootVolumeEnabled(tpl.orgId) : retiredBool(K.VOL_ROOT_VOLUME, false))) return 0;
    sizes = await usedSeedSizes(fp, tpl.id);
  } else sizes = seedSizesFor(tpl as TemplateLike);
  let queued = 0;
  for (const size of sizes) {
    const key = rootSeedKey(tpl as TemplateLike, size);
    if (await rootSeed(fp, key, size)) continue;
    await ensureRootSeed(fp, key, tpl as TemplateLike, size).then((q) => { if (q) queued++; }, (e) => console.warn(`[rootvol] seed ${key}: ${e?.message ?? e}`));
  }
  return queued;
}

/**
 * A new volume whose head is a byte copy of the template's seed image:
 * metadata only, every block shared with the seed. Waits for a seed being
 * built; 503 (retry) only when that takes longer than SEED_WAIT_MS.
 *
 * Format 2, as every new volume (NEW_VOLUME_FORMAT): the seed's blocks stay
 * whole under _platform, and what the guest writes from then on is stored as
 * format 2 stores it. Its gateway must read chunked blocks; with none up it
 * has no gateway yet, and the first call that needs one picks it
 * (gateway.ts ensureGateway).
 *
 * A format 2 root's save writes its chunks before the ack unless fast ack
 * (the L2 and flags.vol_fast_commit_ack) takes that behind it: without fast
 * ack a large install saves 3-7 times slower than a format 1 root's did.
 */
export async function createRootVolume(orgId: string, tpl: TemplateLike, sizeGiB: number, author: Author): Promise<VolumeRecord> {
  const s3 = volS3();
  if (!s3) throw new VolConflict(503, 'unavailable', 'object storage is not configured on this control plane');
  const fp = volStorageFingerprint(s3.cfg);
  const key = rootSeedKey(tpl, sizeGiB);
  const seed = await awaitRootSeed(fp, key, tpl, sizeGiB, SEED_WAIT_MS);
  if (!seed) {
    throw new VolConflict(503, 'unavailable', 'the root volume image for this template is being prepared; retry shortly', { retry_after: 5 });
  }
  const format = assertNewVolumeFormat(NEW_VOLUME_FORMAT);
  const gw = await pickGatewayHost(fp, null, undefined, 1, false);
  const id = newVolumeId();
  const commitId = newCommitId();
  try {
    await copyCommitFiles(s3, platformRootfsDir(s3.cfg, key), commitDir(s3.cfg, orgId, id, commitId));
  } catch (e) {
    if (!isNotFound(e) || !seedTwoPhase()) throw e;
    // The seed's files went under a row that still names them (the reaper
    // deleted a retired seed's files as a create built it again): forget that
    // row, so the retry builds the seed over again.
    await db.delete(regionState).where(and(eq(regionState.key, seedStateKey(fp, key)), sql`${regionState.value}->>'imageSha' = ${seed.imageSha}`)).catch(() => {});
    throw new VolConflict(503, 'unavailable', 'the root volume image for this template is being prepared; retry shortly', { retry_after: 5 });
  }
  void markSeedUsed(fp, key).catch((e) => console.warn(`[rootvol] seed ${key}: usage not recorded: ${e?.message ?? e}`));
  let init: any = null;
  const row = await db.transaction(async (tx: Tx) => {
    const now = new Date();
    // No volume-count check: a root volume belongs to its sandbox (the
    // sandbox limit bounds it) and goes when the sandbox goes.
    const [v] = await tx.insert(volumes).values({
      id, orgId, name: `root-${id.slice(-20).toLowerCase()}`, type: 'vol', driver: 'vold', kind: 'volume', state: 'available',
      sizeGb: Math.ceil(seed.sizeBytes / GIB), maxBytes: seed.sizeBytes, backingType: 'local_nvme', mountPath: ROOT_MOUNT_PATH,
      // A root filesystem is never synced into from head: one writer, explicit pulls only.
      syncMode: 'git',
      storageConfigFingerprint: fp, region: gw?.region ?? null, gatewayHostId: gw?.id ?? null,
      temporary: false, volFormat: format, createdBy: author.userId ?? null, updatedAt: now,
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

type PreparedRootMount = PreparedMount & { ownedRoot: boolean };

/** The prepared root mount of a create: a new volume from the template, or an existing volume nobody mounts. */
export async function prepareRootMount(orgId: string, opt: RootVolumeOpt, tpl: TemplateLike, diskGb: number, author: Author): Promise<PreparedRootMount> {
  let vol: VolumeRecord | null;
  let owned = false;
  let headRead: Promise<CommitRecord | null> | null = null;
  if (opt === true) {
    vol = await createRootVolume(orgId, tpl, Math.max(1, diskGb), author);
    owned = true;
  } else {
    vol = await resolveVolume(orgId, opt.volume);
    if (!vol) throw new VolConflict(404, 'volume_not_found', `volume ${opt.volume} not found`, { volume: opt.volume });
    // The head's row goes out with the mount count (a read, judged after it).
    headRead = vol.headCommitId ? commitById(vol.headCommitId) : null;
    headRead?.catch(() => {});
    if (await volumeMountCount(vol.id)) {
      throw new VolConflict(409, 'root_volume_in_use', `volume ${vol.name} is mounted by another sandbox; a root volume has one writer`);
    }
    owned = !!opt.deleteWithSandbox;
  }
  const head = headRead ? await headRead : vol.headCommitId ? await commitById(vol.headCommitId) : null;
  if (!head) throw new VolConflict(503, 'unavailable', `volume ${vol.name} has no head yet`);
  return { vol, mountPath: ROOT_MOUNT_PATH, readOnly: false, subPath: '', commit: refOf(head), baseCommitId: head.id, ownedRoot: owned };
}

/**
 * Inside the create transaction, after the rows are in: refuse when the
 * volume now has a second mount (two creates raced for one root volume), and
 * refuse a plain mount of a volume some sandbox boots from. Then hand the
 * volumes made for this sandbox to it.
 */
export async function assertSingleWriter(tx: Tx, prepared: PreparedMount[], sandboxId?: string, afterQueued?: () => Promise<void>): Promise<void> {
  const { assertNothingMovesHead, mountedImages, mountedImagesCheck, mountedImagesSql } = await import('./mounts');
  // ONE ROUND TRIP, not one per statement. Everything below is sent before any
  // answer is read: a transaction's one connection runs statements in the order
  // they are sent, so the locks are still taken first and in the same order and
  // every check still reads under them. The answers are judged in the old order,
  // so the same refusal wins; a refusal throws, and the caller's rollback undoes
  // the ownership writes queued behind the checks. Prod 2026-10-30: this was
  // 6-7 round trips in a row inside every create with a mount (w_single_writer
  // p50 67 ms on the CI runners' creates, 84 ms on Kortix's). Each statement is
  // started once (startQuery): a drizzle query awaited after its .catch() ran
  // again, alone, so every check and lock went out two or three times and the
  // batch still cost 8 round trips for a root volume and two mounts.
  const sent: Promise<unknown>[] = [];
  const send = <T>(q: PromiseLike<T>): Promise<T> => {
    const p = startQuery(q);
    sent.push(p);
    p.catch(() => {}); // judged below, or superseded by the first failure
    return p;
  };
  // One lock order for every create: by volume id, each volume once.
  //
  // SHARED for a volume this create mounts only shared, EXCLUSIVE for one it
  // mounts as its root or exclusively. A delete (service.ts deleteVolumeRow)
  // and a root or exclusive mount still exclude every other holder, so each
  // check below still reads under a lock that orders it against them; two
  // shared mounts of one volume have nothing to check against each other.
  // Exclusive for all, every create and attach of a shared drive queued behind
  // the last one's whole transaction: prod 2026-11-03, one tenant's 'Company'
  // drive (1,349 live mounts) took ~350 of these an hour (161 attaches at 717
  // ms p50, 145 detaches, 42 creates at 2.0 s), and the creates' w_mount_rows
  // was 116-160 ms for 3 round trips.
  const ids = [...new Set(prepared.map((p) => p.vol.id))].sort();
  const exclusiveIds = new Set(prepared.filter((p) => p.exclusive || p.mountPath === ROOT_MOUNT_PATH).map((p) => p.vol.id));
  const locks = ids.map((id) => send(tx.execute(exclusiveIds.has(id)
    ? sql`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${id}`}))`
    : sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`rootvol:${id}`}))`)));
  // The volume row of every single-writer mount (exclusive or root), held to
  // the end of the create: the lock a commit moves head under (commits.ts
  // submitCommit, FOR NO KEY UPDATE, which the mount rows' FK KEY SHARE does
  // not block). A commit that locked first is seen below (a queued merge or a
  // moved head refuses the create); one that comes after waits for the create
  // and then meets the new writer's mount. Same order as a delete: advisory, then row.
  // Shared mounts take none, so they never wait on a commit.
  const sole = [...new Set(prepared.filter((p) => p.exclusive || p.mountPath === ROOT_MOUNT_PATH).map((p) => p.vol.id))].sort();
  if (sole.length) {
    locks.push(send(tx.execute(sql`SELECT 1 FROM volumes WHERE id IN (${sql.join(sole.map((id) => sql`${id}`), sql`, `)}) ORDER BY id FOR NO KEY UPDATE`)));
  }
  const live = prepared.map((p) => send(tx.execute(sql`SELECT deleted_at, sync_mode, fs_type, head_commit_id FROM volumes WHERE id = ${p.vol.id}`) as Promise<Array<{ deleted_at: Date | null; sync_mode: string; fs_type: string; head_commit_id: string | null }>>));
  // Whether the volume has a live root or exclusive mount, and whether it has more than one live
  // mount: the two facts the checks below use, not every live row. A shared Kortix drive carries
  // 1,245 live mounts of 17,157 rows (prod 2026-11-04): reading them all was 15.5 ms and 782
  // buffers per mount in every create. Both answers come from partial indexes
  // (migrations/2026-11-04-volume-mounts-live-indexes.sql).
  const mounts = prepared.map((p) => send(tx.execute(sql`
    SELECT (SELECT mount_path FROM volume_mounts
             WHERE volume_id = ${p.vol.id} AND unmounted_at IS NULL AND (mount_path = '/' OR exclusive)
             ORDER BY (mount_path = '/') DESC LIMIT 1) AS sole_path,
           (SELECT bool_or(exclusive) FROM (SELECT exclusive FROM volume_mounts
             WHERE volume_id = ${p.vol.id} AND unmounted_at IS NULL AND (mount_path = '/' OR exclusive)) e) AS has_exclusive,
           (SELECT count(*) FROM (SELECT 1 FROM volume_mounts
             WHERE volume_id = ${p.vol.id} AND unmounted_at IS NULL LIMIT 2) t)::int AS live
  `) as Promise<Array<{ sole_path: string | null; has_exclusive: boolean | null; live: number }>>));
  // An exclusive mount (the work volume) is its volume's only mount, and
  // nothing may still be on its way to that volume's head.
  const heads = prepared.map((p) => (p.exclusive ? send(assertNothingMovesHead(p.vol, tx)) : null));
  for (const p of prepared) {
    if (sandboxId && (p as PreparedRootMount).ownedRoot) {
      send(tx.update(volumes).set({ attachedTo: sandboxId, mountPath: ROOT_MOUNT_PATH, updatedAt: new Date() }).where(eq(volumes.id, p.vol.id)) as unknown as Promise<unknown>);
    } else if (sandboxId && p.exclusive && p.deleteWithSandbox) {
      send(tx.update(volumes).set({ attachedTo: sandboxId, deleteWithSandbox: true, updatedAt: new Date() }).where(eq(volumes.id, p.vol.id)) as unknown as Promise<unknown>);
    } else if ((p.vol as { deleteWithSandbox?: boolean }).deleteWithSandbox !== false) {
      // Only a volume some sandbox owned (or one read before the column):
      // every other create pays no extra statement.
      send(releaseOwnershipQuery(tx, p.vol.id) as unknown as Promise<unknown>);
    }
  }
  // The images the mounts were prepared with, read again FOR SHARE behind
  // every volume row lock above (the single writer's NO KEY UPDATE, the
  // ownership UPDATEs): a redaction's final transaction takes the volume row,
  // then the versions (vol/redact.ts). Read ahead of those locks, a version
  // held FOR SHARE while the create waits for its volume row deadlocked with
  // it. Judged last: a stale one is 409 base_changed (mounts.ts mountedImages).
  const images = mountedImages(prepared);
  const imagesQ = mountedImagesSql(images);
  const imagesRead = imagesQ ? send(tx.execute(imagesQ) as Promise<Array<{ id: string; image_sha: string }>>) : null;
  // A lock that failed (a timeout, a deadlock) fails every statement after it;
  // its own error is the one to report.
  // A create may send its locking mount snapshot behind these checks, on
  // this same connection. Join it even when a lock/check refuses the pass:
  // no work may escape the savepoint that owns it.
  const tail = afterQueued?.();
  tail?.catch(() => {});
  try {
  await Promise.all(locks);
  for (let i = 0; i < prepared.length; i++) {
    const [row] = await live[i];
    if (!row || row.deleted_at) {
      throw new VolConflict(404, 'volume_not_found', `volume ${prepared[i].vol.name} was deleted`, { volume: prepared[i].vol.name });
    }
    if (preparedForAnother(prepared[i].vol, row)) throw volumeChanged(prepared[i].vol.name);
  }
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    const [m] = await mounts[i];
    const many = Number(m?.live ?? 0) > 1;
    if (m?.sole_path === ROOT_MOUNT_PATH && many) {
      throw new VolConflict(409, 'root_volume_in_use', `volume ${p.vol.name} is the root disk of a sandbox; it cannot be mounted elsewhere`);
    }
    if (m?.has_exclusive === true && many) {
      throw new VolConflict(409, 'volume_in_use', `volume ${p.vol.name} is mounted exclusively by a sandbox; it has one writer`);
    }
    if (heads[i]) await heads[i];
    if (exclusiveIds.has(p.vol.id) && (await live[i])[0]!.head_commit_id !== p.baseCommitId) throw headMoved(p.vol.name);
  }
  if (imagesRead) mountedImagesCheck(images, await imagesRead);
  await Promise.all(sent);
  if (tail) await tail;
  } finally {
    await Promise.allSettled([...sent, ...(tail ? [tail] : [])]);
  }
}

/**
 * A mount that did not ask for the volume to go with its sandbox takes it
 * out of any earlier sandbox's ownership (delete_with_sandbox): sandbox A
 * owned it, A was deleted, and before the reaper ran the user mounted it in
 * B. The reaper must not then delete what B mounts. Under the volume's
 * rootvol lock, which the reaper takes too (service.ts deleteVolume).
 * Root volumes (mount_path '/') keep their own rules. The statement, unsent:
 * assertSingleWriter sends it in line with the statements around it.
 */
async function releaseOwnership(tx: Tx, volumeId: string): Promise<void> {
  await releaseOwnershipQuery(tx, volumeId);
}

// Preparation predates the locks. Never send a stale host policy when the
// drain (or rollback) won the lock first, nor a mount made for a block volume
// once it is a shared one (driveToShared.ts), or the other way round: a private
// device on a shared volume saves where nobody else looks.
function preparedForAnother(vol: { syncMode?: string; fsType?: string }, now: { sync_mode: string; fs_type: string }): boolean {
  return now.sync_mode !== (vol.syncMode ?? now.sync_mode) || now.fs_type !== (vol.fsType ?? now.fs_type);
}
function volumeChanged(name: string): VolConflict {
  return new VolConflict(409, 'base_changed', `volume ${name} changed its type or sync mode while the mount was prepared; retry`, { retryable: true, retry_after: 1 });
}

// A volume's one writer saves only onto the head (commits.ts checkRootWriter).
// Opened on the version before it, every save of the sandbox would be refused.
function headMoved(name: string): VolConflict {
  return new VolConflict(409, 'base_changed', `volume ${name} got a new version while the mount was prepared; retry`, { retryable: true, retry_after: 1 });
}

/**
 * The attach of a mount to a running sandbox, inside its insert transaction,
 * under the lock a create takes: refused while the volume has one writer, a
 * sandbox that mounts it exclusively or boots from it (either is only ever
 * made by a create), and the attach takes the volume out of any earlier
 * sandbox's ownership. A mount pinned to a version is allowed beside a root
 * disk, as when it was prepared (prepareMounts).
 */
export async function assertAttachBeside(tx: Tx, vol: { id: string; name: string; syncMode?: string; fsType?: string; deleteWithSandbox?: boolean }, opts: { pinned?: boolean } = {}): Promise<void> {
  const c = attachBesideChecks(vol, opts);
  c.check(await Promise.all(inOrder(tx, c.queries)));
  if (vol.deleteWithSandbox !== false) await releaseOwnership(tx, vol.id);
}

/**
 * assertAttachBeside's reads, for a transaction that sends them in one batch
 * (db/pipeline.ts inOrder): `queries` in this order, then `check` with their
 * answers in the same order, which throws what assertAttachBeside would. The
 * lock is taken before the reads run on the server, as when each was awaited.
 * The ownership release (releaseOwnership) is the caller's, after the check.
 */
export function attachBesideChecks(vol: { id: string; name: string; syncMode?: string; fsType?: string }, opts: { refuseInSql?: boolean; pinned?: boolean } = {}): { queries: SQL[]; check(rows: unknown[][], failed?: unknown): void } {
  const deleted = () => new VolConflict(404, 'volume_not_found', `volume ${vol.name} was deleted`, { volume: vol.name });
  const held = (mountPath: string | null) => (mountPath === ROOT_MOUNT_PATH
    ? new VolConflict(409, 'root_volume_in_use', `volume ${vol.name} is the root disk of a sandbox; it cannot be mounted elsewhere`)
    : new VolConflict(409, 'volume_in_use', `volume ${vol.name} is mounted exclusively by a sandbox; it has one writer`));
  const oneWriter = opts.pinned ? sql`exclusive` : sql`(mount_path = '/' OR exclusive)`;
  return {
    queries: [
      // Shared: an attach is never exclusive (only a create makes one), so it
      // need only exclude a delete and a create's exclusive or root mount,
      // which take this lock exclusively (assertSingleWriter).
      sql`SELECT pg_advisory_xact_lock_shared(hashtext(${`rootvol:${vol.id}`}))`,
      // refuseInSql: each read also fails its statement when it refuses
      // (db/pipeline.ts refuseWhen), so the caller can send its writes and
      // COMMIT behind these in the same batch. The rows and the refusals are
      // the same as without it.
      //
      // KEY SHARE, which the mount row's foreign key takes a moment later: a
      // move that changes the volume's type (driveToShared.ts, FOR UPDATE)
      // either waits for this mount, or is waited for here and its type read.
      opts.refuseInSql
        ? sql`SELECT v.deleted_at, v.sync_mode, v.fs_type,
                 ${refuseWhen(sql`v.id IS NULL OR v.deleted_at IS NOT NULL OR v.sync_mode IS DISTINCT FROM ${vol.syncMode ?? sql`v.sync_mode`}
                     OR v.fs_type IS DISTINCT FROM ${vol.fsType ?? sql`v.fs_type`}`,
                   sql`CASE WHEN v.id IS NULL OR v.deleted_at IS NOT NULL THEN 'deleted' ELSE 'changed' END`)} AS refused
                FROM (SELECT 1) one LEFT JOIN (SELECT id, deleted_at, sync_mode, fs_type FROM volumes WHERE id = ${vol.id} FOR KEY SHARE) v ON true`
        : sql`SELECT deleted_at, sync_mode, fs_type FROM volumes WHERE id = ${vol.id} FOR KEY SHARE`,
      sql`SELECT ${opts.refuseInSql ? refuseWhen(sql`true`, sql`mount_path`) : sql`mount_path`} AS held_at
            FROM volume_mounts WHERE volume_id = ${vol.id} AND unmounted_at IS NULL AND ${oneWriter} LIMIT 1`,
    ],
    check(rows, failed) {
      if (rows.length < 3) {
        // A read that refused by failing (refuseInSql): the refusal its
        // answer would have given. Any other failure is not judged.
        if (refusalDetail(failed) === null) return;
        if (rows.length === 1) throw refusalDetail(failed) === 'changed' ? volumeChanged(vol.name) : deleted();
        if (rows.length === 2) throw held(refusalDetail(failed));
        return;
      }
      const [, live, holder] = rows;
      // Under the volume's rootvol lock, which every delete takes first
      // (service.ts deleteVolumeRow): the volume prepareMounts read outside
      // this transaction may have been deleted since. Refused, so the create
      // or attach rolls back instead of handing a host a mount whose commits
      // the CP answers with volume_not_found forever.
      const row = live?.[0] as { deleted_at: Date | null; sync_mode: string; fs_type: string } | undefined;
      if (!row || row.deleted_at) throw deleted();
      if (preparedForAnother(vol, row)) throw volumeChanged(vol.name);
      if (holder?.length) throw held((holder[0] as { held_at: string }).held_at);
    },
  };
}

/** The statement releaseOwnership sends, for a caller's batch. */
export function releaseOwnershipQuery(tx: Tx, volumeId: string) {
  return tx.update(volumes).set({ deleteWithSandbox: false, attachedTo: null, updatedAt: new Date() })
    .where(and(eq(volumes.id, volumeId), eq(volumes.deleteWithSandbox, true)));
}

/** The root mount row of a sandbox, if it boots from a volume. */
export async function sandboxRootMount(sandboxId: string, ex: Tx = db) {
  const [row] = await ex.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.mountPath, ROOT_MOUNT_PATH), isNull(volumeMounts.unmountedAt))).limit(1);
  return row && row.mountPath === ROOT_MOUNT_PATH ? row : null;
}

/** Does this sandbox boot from a volume? */
export async function isRootSandbox(sandboxId: string, ex: Tx = db): Promise<boolean> {
  const rows = await ex.execute(sql`
    SELECT 1 FROM volume_mounts WHERE sandbox_id = ${sandboxId} AND mount_path = '/' AND unmounted_at IS NULL LIMIT 1
  `) as any[];
  return rows.length > 0;
}


// ── a root disk whose last session could not be saved ─────────────────────
//
// Semantics (docs/internal/root-disk-unsaved.md):
//  1. A stop whose final commit fails keeps the writes on the old host: vold
//     never drops a closed mount's overlay for want of an index (it used to,
//     for a tree too large to index). The host keeps retrying the commit and
//     the mount reads `unflushed`.
//  2. The next start of the sandbox waits for that commit: it never boots
//     the head without the writes. While the cause is a tree too large to
//     index it is refused as root_volume_unsaved (409) with what is unsaved
//     and where, instead of a "retry shortly" that never ends. A fork of the
//     root volume (the last save) is the way to keep working meanwhile.
//  3. A stopped sandbox whose root mount still reads busy long after the
//     stop (the close never reached the control plane) is settled by asking
//     its host (volume.status): a host that holds nothing of the mount lets
//     it go (`parked`, the volume is its last commit, the error says the
//     unsaved writes are gone); a host that still holds it keeps it busy
//     (`unflushed` when it is closed with writes). A host that does not
//     answer changes nothing.

/** The refusal of a start whose last session's writes could not be saved
 *  because the folder tree is too large to index; null for any other row. */
function unsavedRootRefusal(row: {
  state: string; error: string | null; hostId: string | null; dirtyBytes: number | null;
  lastCommitAt: Date | null; lastCommitId: string | null;
}): VolConflict | null {
  if (!['mounted', 'unflushed', 'unmounting'].includes(row.state)) return null;
  if (!row.error || !row.error.startsWith('tree_too_large')) return null;
  const gb = (Number(row.dirtyBytes ?? 0) / 1e9).toFixed(1);
  const since = row.lastCommitAt ? row.lastCommitAt.toISOString() : 'the last save';
  return new VolConflict(409, 'root_volume_unsaved',
    `the last session's changes to this sandbox's root disk (${gb} GB since ${since}) could not be saved: its folder tree is too large to index. ` +
    `They are kept on host ${row.hostId ?? 'unknown'} and the save keeps retrying; the sandbox starts once they are saved. ` +
    `To keep working now, fork the sandbox (it boots from the last save).`,
    { retry_after: 60, host_id: row.hostId, dirty_bytes: Number(row.dirtyBytes ?? 0),
      last_commit_at: row.lastCommitAt ? row.lastCommitAt.toISOString() : null, last_commit_id: row.lastCommitId, detail: ownerError(row.error) });
}

/** How long a stopped sandbox's root mount may read busy after its last
 *  report before its host is asked whether it still holds it. */
export const STRANDED_ROOT_GRACE_MS = 2 * 60_000;

/** volume.status as the host answers it (hosts/host-agent vol_attach.go). */
type HostMountStatus = {
  known: boolean; closed?: boolean; clean?: boolean; unflushed?: boolean; generation?: number;
  dirtyBytes?: number; lastError?: string; onDisk?: string[] | null;
};

async function askHostMountStatus(hostId: string, mountId: string, waitMs: number): Promise<HostMountStatus | null> {
  const id = await enqueueHostCommand({ hostId, sandboxId: null, op: 'volume.status', payload: { mountId } } as any);
  const { wakeHost } = await import('../commandWake');
  wakeHost(hostId);
  const { waitForCommand } = await import('../api/_helpers');
  const cmd = await waitForCommand(id, waitMs);
  if (!cmd || cmd.status !== 'done' || !cmd.result || typeof (cmd.result as any).known !== 'boolean') return null;
  return cmd.result as HostMountStatus;
}

/**
 * Settle a stopped sandbox's root mount that still reads busy long after the
 * stop (semantics 3 above). 'released': the host holds nothing of it and the
 * row is parked; 'held': the host still holds it; 'unknown': no answer;
 * 'skipped': nothing to settle.
 */
type SettleOpts = { now?: number; waitMs?: number; ask?: AskHost };
/** Asks a host what it still holds of a mount (volume.status); null: no answer. */
export type AskHost = (hostId: string, mountId: string) => Promise<HostMountStatus | null>;

export async function settleStrandedRootMount(sandboxId: string, opts: SettleOpts = {}): Promise<'released' | 'held' | 'unknown' | 'skipped'> {
  return settleStrandedMount(sandboxId, await sandboxRootMount(sandboxId), 'root-volume', opts);
}

/**
 * The same for each exclusive mount of a stopped sandbox that still reads
 * busy long after the stop: 'released' when any was released (the caller
 * looks again), else 'held' when any is still held, else 'unknown'/'skipped'.
 */
export async function settleStrandedExclusiveMounts(sandboxId: string, opts: SettleOpts = {}): Promise<'released' | 'held' | 'unknown' | 'skipped'> {
  const rows = await db.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt)));
  const out = await Promise.all(rows.map((m: any) => settleStrandedMount(sandboxId, m, 'exclusive-mount', opts)));
  for (const r of ['released', 'held', 'unknown'] as const) if (out.includes(r)) return r;
  return 'skipped';
}

/** A host silent this long is gone for a settle: its mounts are released without its answer. */
const LOST_HOST_RELEASE_MS = 10 * 60_000;

/**
 * Why a mount may be released without its host's word: its sandbox's restart
 * fenced it off a host that could not stop it (boxRestart.ts FENCE), or its
 * host has been silent past LOST_HOST_RELEASE_MS. Either way the generation
 * the start opens next fences any later commit from that host, and what it
 * had not saved is reported lost, never silently merged.
 */
function fencedRelease(f: { restartFenced: boolean; hostState: string | null; hostLastHeartbeat: Date | null }, now = Date.now()):
  null | 'fenced' | 'host_lost' {
  // A dead host is never asked (the ask would only wait out its timeout).
  const silent = !f.hostLastHeartbeat || now - f.hostLastHeartbeat.getTime() > LOST_HOST_RELEASE_MS;
  if ((f.hostState === 'lost' || f.hostState === 'gone') && silent) return 'host_lost';
  if (f.restartFenced) return 'fenced';
  return null;
}

/** Commands the platform sends about a stopped sandbox's files, for up to half an hour: none starts its machine. */
const OPENS_NO_MOUNT = ['sandbox.backup', 'sandbox.push_snap', 'sandbox.warm_chunks', 'sandbox.egress_policy'];

async function settleStrandedMount(sandboxId: string, m: typeof volumeMounts.$inferSelect | null, what: string, opts: SettleOpts): Promise<'released' | 'held' | 'unknown' | 'skipped'> {
  const now = opts.now ?? Date.now();
  if (!m || !m.hostId || !['mounted', 'unmounting', 'unflushed', 'pending'].includes(m.state)) return 'skipped';
  const [sbx] = await db.select({ state: sandboxes.state, metadata: sandboxes.metadata }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  // Stopped, or claimed by the start that asks (sandboxes.ts sets 'starting',
  // or 'unarchiving' for an archived one, before it re-points the root mount):
  // never a sandbox that runs.
  if (!sbx || !['stopped', 'starting', 'unarchiving', 'failed-start'].includes(sbx.state)) return 'skipped';
  const rs = (sbx.metadata as any)?.restart;
  const [h] = await db.execute(sql`SELECT state, last_heartbeat AS "lastHeartbeat" FROM hosts WHERE id = ${m.hostId}`) as any[];
  const force = fencedRelease({
    restartFenced: !!rs?.fenced && (rs.phase === 'starting' || rs.phase === 'stopping'),
    hostState: h?.state ?? 'gone',
    hostLastHeartbeat: h?.lastHeartbeat ? new Date(h.lastHeartbeat) : null,
  }, now);
  if (!force && m.updatedAt && now - new Date(m.updatedAt).getTime() < STRANDED_ROOT_GRACE_MS) return 'skipped';
  let st: HostMountStatus | null = null;
  if (force !== 'host_lost') {
    try {
      st = await (opts.ask ?? ((hid, id) => askHostMountStatus(hid, id, opts.waitMs ?? (force ? 5_000 : 20_000))))(m.hostId, m.id);
    } catch (e: any) {
      console.warn(`[${what}] ${sandboxId}: ask ${m.hostId} about ${m.id}: ${e?.message ?? e}`);
    }
  }
  const same = and(eq(volumeMounts.id, m.id), eq(volumeMounts.generation, m.generation), eq(volumeMounts.state, m.state), isNull(volumeMounts.unmountedAt),
    // Pending: a start pointed it at its next opening. Its command, while open, may yet open it.
    m.state === 'pending' ? sql`NOT EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = ${sandboxId} AND c.status IN ('pending', 'in_progress')
      AND c.op NOT IN (${sql.join(OPENS_NO_MOUNT.map((op) => sql`${op}`), sql`, `)}))` : undefined);
  if (force) {
    // A fenced host that answers with the mount closed and its writes still
    // uploading is saving them: those are kept (a start waits for them, as
    // after any stop). Anything else (no answer, a dead host, a mount still
    // open under a CH that cannot exit) is released at its last commit.
    const draining = !!st?.known && !!st.closed && st.clean === false;
    if (draining) return 'held';
    // A pending mount names the host of a later start, not always the one the
    // restart was fenced off: what that host says of it is not overruled.
    if (force === 'fenced' && m.state === 'pending') {
      if (st ? (st.known ? !st.closed : !!st.onDisk?.length) : false) return 'held';
      if (!st && m.hostId !== rs.host_from) return 'unknown';
    }
    return await releaseLost(sandboxId, m, what, same,
      force === 'host_lost'
        ? `lost: host ${m.hostId} stopped reporting; changes not saved by then are gone and the volume is at its last commit${m.lastCommitId ? ` ${m.lastCommitId}` : ''}`
        : `lost: host ${m.hostId} could not stop the machine and it was moved off it; changes not saved by then are gone and the volume is at its last commit${m.lastCommitId ? ` ${m.lastCommitId}` : ''}`);
  }
  if (!st) return 'unknown';
  if (await stillHeld(m, st, same)) return 'held';
  const lost = `lost: host ${m.hostId} no longer holds this mount (its close never reached the control plane); ` +
    `changes not saved by then are gone and the volume is at its last commit${m.lastCommitId ? ` ${m.lastCommitId}` : ''}`;
  return await releaseLost(sandboxId, m, what, same, lost);
}

/** Whether the host that answered `st` still holds the mount. Closed with writes it has not saved, it reads `unflushed` from here on. */
async function stillHeld(m: typeof volumeMounts.$inferSelect, st: HostMountStatus, same: SQL | undefined): Promise<boolean> {
  if (!st.known && !st.onDisk?.length) return false;
  if (st.known && st.closed && st.clean === false && m.state !== 'unflushed') {
    await db.update(volumeMounts).set({
      state: 'unflushed', dirtyBytes: Math.max(0, Number(st.dirtyBytes ?? m.dirtyBytes ?? 0)),
      error: st.lastError ? (m.error?.startsWith('tree_too_large') && !st.lastError.startsWith('tree_too_large') ? m.error : st.lastError).slice(0, 1000) : m.error,
      updatedAt: new Date(),
    }).where(same);
    notifyVol(mountKey(m.id));
  }
  return true;
}

/** The most mounts of deleted sandboxes one pass asks about, and how many of them at once. */
const DELETED_ASK_MAX = 100;
const DELETED_ASK_AT_ONCE = 16;

/**
 * Ends the root disks and exclusive mounts of deleted sandboxes that no report
 * ended (the delete failed, or its completion was lost), on their host's word:
 * one that holds nothing of the mount lets it go; one that still holds it, or
 * does not answer, keeps every other writer off the volume, however long ago
 * the delete was. Not while a command of the sandbox is open: it may yet open
 * the mount, or end it itself. An unflushed mount is not asked about: it ends
 * by its host's report, or by its absence there (endGhostUnflushed). Nor is a
 * silent host: a lost one's mounts end with it (endSoleMountsOnLostHosts).
 * `full`: every open mount of this kind, those of purged sandboxes too, not
 * only of the sandboxes deleted in the last 3 hours (gc.ts reapDeletedSandboxMounts).
 */
export async function endDeletedSoleMounts(opts: SettleOpts & { full?: boolean } = {}): Promise<number> {
  const settled = sql`now() - make_interval(secs => ${STRANDED_ROOT_GRACE_MS / 1000})`;
  const due = await db.execute(sql`
    ${opts.full ? sql`` : sql`WITH s AS MATERIALIZED (
      SELECT id, deleted_at FROM sandboxes WHERE deleted_at > now() - interval '3 hours')`}
    SELECT m.id, (s.id IS NULL OR s.deleted_at < now() - interval '1 hour') AS overdue
      FROM volume_mounts m ${opts.full ? sql`LEFT JOIN sandboxes` : sql`JOIN`} s ON s.id = m.sandbox_id LEFT JOIN hosts h ON h.id = m.host_id
     WHERE m.unmounted_at IS NULL AND (m.mount_path = '/' OR m.exclusive) AND m.state <> 'unflushed'
       AND m.updated_at < ${settled} AND (s.id IS NULL OR s.deleted_at < ${settled})
       AND (m.host_id IS NULL OR h.last_heartbeat > now() - interval '1 minute')
       AND NOT EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = m.sandbox_id AND c.status IN ('pending', 'in_progress'))
     ORDER BY random() LIMIT ${DELETED_ASK_MAX}`) as unknown as Array<{ id: string; overdue: boolean }>;
  if (!due.length) return 0;
  const { GHOST_UNFLUSHED_ERROR } = await import('./mounts');
  const overdue = new Set(due.filter((r) => r.overdue).map((r) => r.id));
  const rows = await db.select().from(volumeMounts).where(inArray(volumeMounts.id, due.map((r) => r.id)));
  let ended = 0;
  await eachLimit(rows as Array<typeof volumeMounts.$inferSelect>, DELETED_ASK_AT_ONCE, async (m) => {
    const same = and(eq(volumeMounts.id, m.id), eq(volumeMounts.generation, m.generation), eq(volumeMounts.state, m.state), isNull(volumeMounts.unmountedAt),
      sql`NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = ${m.sandboxId} AND s.deleted_at IS NULL)`);
    try {
      if (m.hostId) {
        const st = await (opts.ask ?? ((hid, id) => askHostMountStatus(hid, id, opts.waitMs ?? 5_000)))(m.hostId, m.id);
        if (!st || await stillHeld(m, st, same)) {
          if (opts.full && overdue.has(m.id)) {
            captureMessage('volume mount of a deleted sandbox is still held by its host', 'warning', {
              alertKey: 'vol_mount_deleted_still_held', mountId: m.id, hostId: m.hostId, volumeId: m.volumeId, sandboxId: m.sandboxId, answered: !!st,
            });
          }
          return;
        }
      }
      // A mount that was parked, or never opened, had no writes to lose.
      const error = m.state === 'parked' || m.state === 'pending' ? m.error : GHOST_UNFLUSHED_ERROR;
      const done = await db.update(volumeMounts).set({ state: 'unmounted', unmountedAt: new Date(), updatedAt: new Date(), dirtyBytes: 0, unsavedSince: null, backpressure: false, error })
        .where(same).returning({ id: volumeMounts.id });
      if (!done.length) return; // it moved meanwhile: the next pass looks again
      ended++;
      console.warn(`[vol] mount ${m.id} (${m.mountPath}, volume ${m.volumeId}, deleted sandbox ${m.sandboxId}) ended from ${m.state}: ${m.hostId ? `host ${m.hostId} holds nothing of it` : 'it has no host'}`);
      notifyVol(mountKey(m.id));
      notifyVol(headKey(m.volumeId));
    } catch (e: any) {
      console.warn(`[vol] deleted sandbox ${m.sandboxId}: settle mount ${m.id}: ${e?.message ?? e}`);
    }
  });
  return ended;
}

/**
 * Parks a mount at its last commit with a `lost:` error, and records the loss on the sandbox's restart. A pending one whose
 * boot no host was ever handed was never opened, and lost nothing. One that was handed over may have been opened and
 * written to, whatever became of the command: only its report is missing (or its host's row, and the commands with it).
 * Ended commands are deleted after 7 days (reconciler.ts): one that waited longer may have been handed over too.
 */
async function releaseLost(sandboxId: string, m: typeof volumeMounts.$inferSelect, what: string, same: SQL | undefined, lost: string): Promise<'released' | 'skipped'> {
  const opened = m.state !== 'pending' ? sql<boolean>`true` : sql<boolean>`(NOT EXISTS (SELECT 1 FROM hosts h WHERE h.id = ${m.hostId})
    OR ${new Date(m.updatedAt).toISOString()}::timestamptz < now() - interval '7 days'
    OR EXISTS (SELECT 1 FROM host_commands c WHERE c.sandbox_id = ${sandboxId} AND (c.picked_at IS NOT NULL OR c.attempts > 0)
      AND c.payload->'volMounts' @> ${JSON.stringify([{ mountId: m.id, generation: Number(m.generation) }])}::jsonb))`;
  const [done] = await db.update(volumeMounts).set({ state: 'parked', dirtyBytes: 0, error: sql`CASE WHEN ${opened} THEN ${lost} ELSE ${volumeMounts.error} END`, updatedAt: new Date() })
    .where(same).returning({ opened });
  if (!done) return 'skipped'; // it moved meanwhile: the caller looks again
  notifyVol(mountKey(m.id));
  if (!done.opened) {
    console.warn(`[${what}] ${sandboxId}: mount ${m.id} released: no host was handed the start that was to open it`);
    return 'released';
  }
  // The start's repoint clears the mount's error a moment later; the restart
  // record keeps what was lost, for its data statement (boxRestart.ts).
  const loss = { mount_path: m.mountPath, saved_at: m.lastCommitAt ? new Date(m.lastCommitAt).toISOString() : null };
  await db.execute(sql`
    UPDATE sandboxes SET metadata = jsonb_set(metadata, '{restart,losses}',
           COALESCE(metadata->'restart'->'losses', '[]'::jsonb) || jsonb_build_array(${JSON.stringify(loss)}::jsonb))
     WHERE id = ${sandboxId} AND metadata->'restart'->>'phase' IN ('stopping', 'starting')`);
  console.warn(`[${what}] ${sandboxId}: mount ${m.id} released: ${lost}`);
  return 'released';
}

/**
 * Point a stopped sandbox's root mount at its volume's head on `hostId` (next
 * generation), for the sandbox.create that boots it there. Refused while the
 * last session's final commit is still draining on the old host: its overlay
 * holds data the head does not have yet. Takes the volume row lock first, the
 * lock every commit takes: a commit of the old generation either lands before
 * this (and the boot reads it) or is fenced after it. FOR NO KEY UPDATE, as
 * they take it: FOR UPDATE also waits for every mount row being inserted (its
 * foreign key), and deadlocked with a create whose row was in and a delete of
 * the volume, which held the lock that create asks for next.
 */
export async function repointRootMount(tx: Tx, sandboxId: string, hostId: string): Promise<void> {
  const pre = await sandboxRootMount(sandboxId, tx);
  if (!pre) throw new VolConflict(409, 'conflict', 'sandbox has no root volume');
  const [vol] = await tx.select().from(volumes).where(eq(volumes.id, pre.volumeId)).limit(1).for('no key update');
  const [row] = await tx.select().from(volumeMounts).where(eq(volumeMounts.id, pre.id)).limit(1).for('update');
  if (!row || row.unmountedAt) throw new VolConflict(409, 'conflict', 'sandbox has no root volume');
  const unsaved = unsavedRootRefusal(row);
  if (unsaved) throw unsaved;
  if (row.state === 'unflushed') {
    throw new VolConflict(409, 'root_volume_flushing', 'the last session of this sandbox is still being saved; retry shortly', { retry_after: 5 });
  }
  // Still attached to a device on its last host (the close has not been
  // reported yet): a second generation must never be opened next to it.
  if ((DEVICE_HELD_STATES as readonly string[]).includes(row.state)) {
    throw new VolConflict(409, 'root_volume_busy', 'the last session of this sandbox still holds its root disk; retry shortly', { retry_after: 5 });
  }
  if (!vol || vol.deletedAt) throw new VolConflict(409, 'root_volume_deleted', 'the root volume of this sandbox was deleted');
  if (!vol.headCommitId) throw new VolConflict(503, 'unavailable', 'root volume has no head');
  await tx.update(volumeMounts).set({
    state: 'pending', hostId, generation: sql`${volumeMounts.generation} + 1`, baseCommitId: vol.headCommitId,
    mountedCommitId: vol.headCommitId, subCurrentCommitId: null, error: null, updatedAt: new Date(),
  }).where(eq(volumeMounts.id, row.id));
}

/**
 * Point each exclusive mount of a stopped root-volume sandbox at its volume's
 * head on `hostId` (next generation), in the transaction that re-points the
 * root disk and queues the boot. The same rules as the root disk
 * (repointRootMount): never while the last session's writes are still
 * draining on the old host, never next to a generation still attached.
 * sandbox.create then opens it as written here (volMountsForCommand).
 */
export async function repointExclusiveMounts(tx: Tx, sandboxId: string, hostId: string): Promise<number> {
  const pre = await tx.select({ id: volumeMounts.id, volumeId: volumeMounts.volumeId }).from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt)));
  // One lock order for every writer: volumes by id, then their mount rows.
  pre.sort((a: { volumeId: string }, b: { volumeId: string }) => (a.volumeId < b.volumeId ? -1 : a.volumeId > b.volumeId ? 1 : 0));
  for (const p of pre) {
    const [vol] = await tx.select().from(volumes).where(eq(volumes.id, p.volumeId)).limit(1).for('no key update');
    const [row] = await tx.select().from(volumeMounts).where(eq(volumeMounts.id, p.id)).limit(1).for('update');
    if (!row || row.unmountedAt) continue;
    const extra = { mount_id: row.id, mount_path: row.mountPath, host_id: row.hostId };
    if (['mounted', 'unflushed', 'unmounting'].includes(row.state) && row.error?.startsWith('tree_too_large')) {
      throw new VolConflict(409, 'exclusive_volume_unsaved',
        `the last session's changes to ${row.mountPath} (${(Number(row.dirtyBytes ?? 0) / 1e9).toFixed(1)} GB) could not be saved yet; ` +
        `they are kept on host ${row.hostId ?? 'unknown'} and the save keeps retrying; the sandbox starts once they are saved`,
        { ...extra, retry_after: 60, dirty_bytes: Number(row.dirtyBytes ?? 0), detail: ownerError(row.error) });
    }
    if (row.state === 'unflushed') {
      throw new VolConflict(409, 'exclusive_volume_flushing', `the last session's writes to ${row.mountPath} are still being saved; retry shortly`, { ...extra, retry_after: 5 });
    }
    if ((DEVICE_HELD_STATES as readonly string[]).includes(row.state)) {
      throw new VolConflict(409, 'exclusive_volume_busy', `the last session of this sandbox still holds ${row.mountPath}; retry shortly`, { ...extra, retry_after: 5 });
    }
    if (!vol || vol.deletedAt) throw new VolConflict(409, 'volume_deleted', `the volume mounted at ${row.mountPath} was deleted`, extra);
    if (!vol.headCommitId) throw new VolConflict(503, 'unavailable', `the volume mounted at ${row.mountPath} has no head`);
    await tx.update(volumeMounts).set({
      state: 'pending', hostId, generation: sql`${volumeMounts.generation} + 1`, baseCommitId: vol.headCommitId,
      mountedCommitId: vol.headCommitId, subCurrentCommitId: null, error: null, updatedAt: new Date(),
    }).where(eq(volumeMounts.id, row.id));
  }
  return pre.length;
}

// ── an exclusive mount of a sandbox that boots from its template ──────────
//
// A sandbox with no root volume may mount one volume exclusively too (its
// work volume). It is fenced like any single writer (commits.ts
// assertRootWriter), but its boots are not a root-volume start's cold boot of
// the head:
//  - /start and /resume resume its memory image. The host reopens the
//    generation the stop saved, at the commit its final save landed
//    (host-agent vol_attach.go volPrepareForRestore), and reports that
//    generation back (mounts.ts reportMount). That device is the writer again
//    only while the head is still that final save. Nothing else moves the
//    head of a live exclusive mount (the restore of such a volume is refused,
//    assertRootRestorable; merges park), but a fast-ack rewind can, and such a
//    resume would have every save refused: the start is refused instead.
//  - A memory image from another time (a snapshot restore, a backup restore,
//    a clone) holds the volume as it was then: never paired with it.
//  - A cold boot (resize) opens the next generation at head, as a root-volume
//    start does.
// Every one of them waits, or is refused, while the last session's device or
// writes are still held, exactly as repointExclusiveMounts does. The boot
// checks under the rows' locks (mounts.ts volMountsForCommand); the routes
// check first (awaitExclusiveResume), before anything is reserved, and wait
// for a stop's close as a root-volume start does.

/** Boot ops that restore a memory image other than the sandbox's own last stop. */
const FOREIGN_MEMORY_BOOT_OPS = new Set(['sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.clone']);

/** The refusal of a lifecycle operation that would pair a memory image with a volume mounted exclusively. */
export function exclusiveMountRefusal(op: string, hint: string, extra: Record<string, unknown> = {}): VolConflict {
  return new VolConflict(409, 'exclusive_volume', `${op} is not available for a sandbox that mounts a volume exclusively: ${hint}`, extra);
}

/**
 * Why a boot (`op`, on `hostId`) of a sandbox without a root volume must not
 * open this exclusive mount now, or null. `headCommitId` is its volume's head.
 * A cold boot's own pending row (sandbox.create) is not asked.
 */
export function exclusiveBootRefusal(row: {
  id: string; mountPath: string; state: string; error: string | null; hostId: string | null; dirtyBytes: number | null; baseCommitId: string | null;
}, headCommitId: string | null | undefined, op: string, hostId: string | null): VolConflict | null {
  const extra = { mount_id: row.id, mount_path: row.mountPath, host_id: row.hostId };
  if (FOREIGN_MEMORY_BOOT_OPS.has(op)) {
    return exclusiveMountRefusal(op, `its memory image holds ${row.mountPath} as it was when the image was taken, and only the last session may write the volume`, extra);
  }
  if (['mounted', 'unflushed', 'unmounting'].includes(row.state) && row.error?.startsWith('tree_too_large')) {
    return new VolConflict(409, 'exclusive_volume_unsaved',
      `the last session's changes to ${row.mountPath} (${(Number(row.dirtyBytes ?? 0) / 1e9).toFixed(1)} GB) could not be saved yet; ` +
      `they are kept on host ${row.hostId ?? 'unknown'} and the save keeps retrying; the sandbox starts once they are saved`,
      { ...extra, retry_after: 60, dirty_bytes: Number(row.dirtyBytes ?? 0), detail: ownerError(row.error) });
  }
  // On its own host an unflushed generation is reopened, overlays and all.
  if (row.state === 'unflushed' && row.hostId !== hostId) {
    return new VolConflict(409, 'exclusive_volume_flushing', `the last session's writes to ${row.mountPath} are still being saved on host ${row.hostId ?? 'unknown'}; retry shortly`,
      { ...extra, retry_after: 5, dirty_bytes: Number(row.dirtyBytes ?? 0) });
  }
  if ((DEVICE_HELD_STATES as readonly string[]).includes(row.state)) {
    return new VolConflict(409, 'exclusive_volume_busy', `the last session of this sandbox still holds ${row.mountPath}; retry shortly`, { ...extra, retry_after: 5 });
  }
  if (op === 'sandbox.start' && headCommitId && row.baseCommitId !== headCommitId) {
    return new VolConflict(409, 'exclusive_volume_moved',
      `the volume at ${row.mountPath} moved past the last save of this sandbox (${row.baseCommitId ?? 'none'}, head ${headCommitId}) while it was stopped; ` +
      `its memory image holds the older files and could never save again. Delete the sandbox and create a new one on the volume`,
      { ...extra, base_commit_id: row.baseCommitId, head_commit_id: headCommitId });
  }
  return null;
}

/** How long a start waits for the last session to let go of an exclusive mount (a root-volume start waits as long). */
export const EXCLUSIVE_START_WAIT_MS = 15_000;

/**
 * Before a /start or /resume of a sandbox without a root volume reserves
 * anything: wait while its exclusive mounts are still held by the last session
 * (settling one a lost close left busy, once, as a root-volume start does),
 * and throw the refusal when they are not free in time or never will be.
 * `hostId` is the host the sandbox resumes on, as far as is known: an
 * unflushed mount reopens there. A no-op for a sandbox with none.
 */
export async function awaitExclusiveResume(sandboxId: string, hostId: string | null, opts: { waitMs?: number; pollMs?: number; settle?: SettleOpts } = {}): Promise<void> {
  const by = Date.now() + (opts.waitMs ?? EXCLUSIVE_START_WAIT_MS);
  let settled = false;
  for (;;) {
    const rows = await db.execute(sql`
      SELECT m.id, m.mount_path, m.state, m.error, m.host_id, m.dirty_bytes, m.base_commit_id, v.head_commit_id, v.deleted_at
        FROM volume_mounts m JOIN volumes v ON v.id = m.volume_id
       WHERE m.sandbox_id = ${sandboxId} AND m.exclusive AND m.unmounted_at IS NULL AND m.mount_path <> ${ROOT_MOUNT_PATH}
       ORDER BY m.volume_id`) as Array<{ id: string; mount_path: string; state: string; error: string | null; host_id: string | null;
        dirty_bytes: string | number | null; base_commit_id: string | null; head_commit_id: string | null; deleted_at: Date | null }>;
    let refusal: VolConflict | null = null;
    for (const r of rows) {
      if (r.deleted_at) {
        refusal = new VolConflict(409, 'volume_deleted', `the volume mounted at ${r.mount_path} was deleted`, { mount_id: r.id, mount_path: r.mount_path });
        break;
      }
      refusal = exclusiveBootRefusal({ id: r.id, mountPath: r.mount_path, state: r.state, error: r.error, hostId: r.host_id,
        dirtyBytes: r.dirty_bytes == null ? null : Number(r.dirty_bytes), baseCommitId: r.base_commit_id }, r.head_commit_id, 'sandbox.start', hostId);
      if (refusal) break;
    }
    if (!refusal) return;
    if (!settled && ['exclusive_volume_busy', 'exclusive_volume_flushing', 'exclusive_volume_unsaved'].includes(refusal.code)) {
      settled = true;
      if (await settleStrandedExclusiveMounts(sandboxId, opts.settle) === 'released') continue;
    }
    if (!['exclusive_volume_busy', 'exclusive_volume_flushing'].includes(refusal.code) || Date.now() >= by) throw refusal;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 500));
  }
}

/** A live exclusive mount of a sandbox, if any (not its root disk). */
export async function liveExclusiveMount(sandboxId: string, ex: Tx = db): Promise<{ id: string; mountPath: string; volumeId: string } | null> {
  const [m] = await ex.select({ id: volumeMounts.id, mountPath: volumeMounts.mountPath, volumeId: volumeMounts.volumeId }).from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt))).limit(1);
  return m ?? null;
}

// ── a fork behind a stop ──────────────────────────────────────────────────
//
// A stop answers once the VM is down; the final commit of its root disk (or
// work volume) reaches the control plane with the device's close, and one
// that fails keeps retrying on the host (`unflushed`). A fork at `head`
// taken in that window copies the save before the last one, and `ptxp save`
// then deleted the box whose writes were still draining: they were gone.
// So a fork at head of a single-writer volume whose writer is going away
// waits for its close, like a start does (sandboxes.ts closeBy), and is
// refused while the writes are still being saved.

/** Sandbox states in which a single-writer mount's writer is leaving or gone. */
const WRITER_LEAVING_STATES = ['stopping', 'stopped', 'paused', 'archiving', 'archived', 'failed-start', 'deleting', 'deleted'];

type WriterSettle = 'settled' | 'closing' | 'flushing';

/**
 * Where the single writer (root disk or exclusive mount) of a volume stands
 * for a fork at head: 'settled' when the head is everything it wrote (no
 * writer, a parked one, or a live one whose caller commits first), 'closing'
 * while a stopped writer's close has not reached the control plane,
 * 'flushing' while its last writes are still being saved. A tree too large
 * to index throws its root_volume_unsaved refusal at once.
 */
export async function singleWriterState(volumeId: string): Promise<WriterSettle> {
  const rows = await db.execute(sql`
    SELECT m.state, m.error, m.host_id, m.dirty_bytes, m.last_commit_at, m.last_commit_id,
           CASE WHEN s.id IS NULL OR s.deleted_at IS NOT NULL THEN 'deleted' ELSE s.state END AS sbx_state
      FROM volume_mounts m LEFT JOIN sandboxes s ON s.id = m.sandbox_id
     WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL
       AND (m.mount_path = ${ROOT_MOUNT_PATH} OR m.exclusive)
     ORDER BY m.created_at DESC LIMIT 1
  `) as Array<{ state: string; error: string | null; host_id: string | null; dirty_bytes: string | number | null;
    last_commit_at: Date | string | null; last_commit_id: string | null; sbx_state: string }>;
  const m = rows[0];
  if (!m) return 'settled';
  const unsaved = unsavedRootRefusal({ state: m.state, error: m.error, hostId: m.host_id, dirtyBytes: Number(m.dirty_bytes ?? 0),
    lastCommitAt: m.last_commit_at ? new Date(m.last_commit_at) : null, lastCommitId: m.last_commit_id });
  if (unsaved) throw unsaved;
  if (m.state === 'unflushed') return 'flushing';
  if (['mounted', 'unmounting', 'pulling'].includes(m.state) && WRITER_LEAVING_STATES.includes(m.sbx_state)) return 'closing';
  return 'settled';
}

/** How long a fork at head waits for a stopped writer's last save (a start waits as long). */
const FORK_SETTLE_WAIT_MS = 15_000;

/**
 * Wait until a fork at `head` of this volume sees everything its single
 * writer wrote; refused (409, retry_after) when it does not settle in time.
 */
export async function awaitSingleWriterSettled(volumeId: string, opts: { waitMs?: number; pollMs?: number } = {}): Promise<void> {
  const by = Date.now() + (opts.waitMs ?? FORK_SETTLE_WAIT_MS);
  for (;;) {
    const st = await singleWriterState(volumeId);
    if (st === 'settled') return;
    if (Date.now() >= by) {
      if (st === 'flushing') {
        throw new VolConflict(409, 'root_volume_flushing', 'the last session of this volume\'s sandbox is still being saved; a fork now would miss its last writes. Retry shortly', { retry_after: 5 });
      }
      throw new VolConflict(409, 'root_volume_busy', 'the sandbox that wrote this volume is still closing it; a fork now would miss its last writes. Retry shortly', { retry_after: 5 });
    }
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 500));
  }
}

/**
 * The volume restore of a root volume is only for a stopped sandbox: the
 * next start boots the restored head. While it runs the head belongs to it.
 */
export async function assertRootRestorable(tx: Tx, volumeId: string): Promise<void> {
  const [m] = await tx.select({ state: volumeMounts.state, mountPath: volumeMounts.mountPath,
    // Whether the holder boots from a volume (cold, at the head) or from its
    // template (it resumes a memory image of the head its last stop saved).
    rootBoot: sql<boolean>`EXISTS (SELECT 1 FROM volume_mounts r WHERE r.sandbox_id = volume_mounts.sandbox_id AND r.mount_path = '/' AND r.unmounted_at IS NULL)` })
    .from(volumeMounts)
    .where(and(eq(volumeMounts.volumeId, volumeId), or(eq(volumeMounts.mountPath, ROOT_MOUNT_PATH), eq(volumeMounts.exclusive, true)), isNull(volumeMounts.unmountedAt))).limit(1);
  if (m && m.mountPath !== ROOT_MOUNT_PATH && !m.rootBoot) {
    // Stopped is not enough: its next start resumes the memory image, which
    // holds the files as they were, and would never save again (exclusiveBootRefusal).
    throw new VolConflict(409, 'volume_in_use', 'this volume is mounted exclusively by a sandbox that resumes from memory; delete that sandbox, then restore the volume');
  }
  if (m && (BUSY_MOUNT_STATES as readonly string[]).includes(m.state) && m.state !== 'parked') {
    if (m.mountPath !== ROOT_MOUNT_PATH) {
      throw new VolConflict(409, 'volume_in_use', 'this volume is mounted exclusively by a running sandbox; stop the sandbox, restore, then start it');
    }
    throw new VolConflict(409, 'root_volume_in_use', 'this volume is the root disk of a running sandbox; stop the sandbox, restore, then start it');
  }
}

/**
 * A new root volume for a fork or clone of a root-volume sandbox: a fork of
 * the source's head, owned by the sandbox it is about to boot. The caller
 * commits a running source first.
 */
export async function forkRootVolume(sandboxId: string, author: Author): Promise<VolumeRecord> {
  const m = await sandboxRootMount(sandboxId);
  if (!m) throw new VolConflict(409, 'conflict', 'sandbox has no root volume');
  // A stopped source's last save lands with its close: the copy waits for it.
  await awaitSingleWriterSettled(m.volumeId);
  const [vol] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
  if (!vol || vol.deletedAt) throw new VolConflict(409, 'root_volume_deleted', 'the root volume of this sandbox was deleted');
  const head: CommitRecord | null = vol.headCommitId ? await commitById(vol.headCommitId) : null;
  if (!head) throw new VolConflict(503, 'unavailable', 'root volume has no head');
  return forkVolume(vol as VolumeRecord, head, `root-${newVolumeId().slice(-20).toLowerCase()}`, author, { root: true });
}

/**
 * Copies of a source sandbox's exclusive mounts (the work volume) for a fork
 * or clone of it: each a fork of the volume's head, mounted exclusively by
 * the new sandbox and owned by it. Two boxes never write one work volume
 * (docs/internal/ptxp-v2.md §4.5), so the copy never shares the source's. The
 * caller commits a running source first. Each copy is marked
 * delete_with_sandbox before any sandbox holds it: a create that fails leaves
 * it to the reaper (reapRootVolumes, attached_to unset), like a root fork.
 */
export async function forkExclusiveMounts(sandboxId: string, author: Author): Promise<Array<{ mountPath: string; volume: VolumeRecord }>> {
  const rows = await db.select().from(volumeMounts)
    .where(and(eq(volumeMounts.sandboxId, sandboxId), eq(volumeMounts.exclusive, true), isNull(volumeMounts.unmountedAt)));
  const out: Array<{ mountPath: string; volume: VolumeRecord }> = [];
  for (const m of rows) {
    await awaitSingleWriterSettled(m.volumeId);
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, m.volumeId)).limit(1);
    if (!vol || vol.deletedAt) throw new VolConflict(409, 'volume_deleted', `the volume mounted at ${m.mountPath} was deleted`);
    const head: CommitRecord | null = vol.headCommitId ? await commitById(vol.headCommitId) : null;
    if (!head) throw new VolConflict(503, 'unavailable', `the volume mounted at ${m.mountPath} has no head`);
    const slug = (m.mountPath.split('/').filter(Boolean).pop() ?? 'vol').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 24) || 'vol';
    const fork = await forkVolume(vol as VolumeRecord, head, `${slug}-${newVolumeId().slice(-20).toLowerCase()}`, author);
    await db.update(volumes).set({ deleteWithSandbox: true, updatedAt: new Date() }).where(eq(volumes.id, fork.id));
    out.push({ mountPath: m.mountPath, volume: fork });
  }
  return out;
}

// ── garbage collection ────────────────────────────────────────────────────

/**
 * Volumes that belong to a sandbox (attached_to, and mount_path '/' for a
 * root volume or delete_with_sandbox for an exclusive mount's) whose sandbox
 * is gone, and ones a create or fork made but never handed to a sandbox (the
 * create failed after the volume was made). Deleted like a user delete: never
 * while a mount still holds them.
 *
 * `volumeIds`: only these (the volumes of mounts that just ended), run the
 * moment a sandbox's delete lands or its last mount ends (mounts.ts
 * onSandboxState, reportMount): a primary-key probe, not a scan. Left
 * to the minute reaper alone, a fork booted with delete_with_sandbox outlived
 * its sandbox by a reaper pass or more (prod 2026-11-01: 140 s p50, 287 s
 * max), still listed and still counted. The minute pass stays, for whatever
 * this one missed.
 */
export async function reapRootVolumes(opts: { volumeIds?: string[] } = {}): Promise<number> {
  if (opts.volumeIds && !opts.volumeIds.length) return 0;
  // One text parameter: drizzle spreads a JS array into a row constructor.
  const only = opts.volumeIds ? sql`AND v.id = ANY(string_to_array(${opts.volumeIds.join(',')}::text, ','))` : sql``;
  // In volumes_vold_owned_live_idx order (migrations/2026-11-12-volumes-reaper-live-indexes.sql),
  // so the minute pass reads the live owned volumes only. Unordered, the planner
  // took a sequential scan of every volume ever made: it judges live and root
  // apart, and most root volumes are deleted ones, so it expects ten times the
  // rows the index holds and a LIMIT it would meet early in the heap.
  const rows = await db.execute(sql`
    SELECT v.* FROM volumes v
      LEFT JOIN sandboxes s ON s.id = v.attached_to
     WHERE v.driver = 'vold' AND v.deleted_at IS NULL AND (v.mount_path = '/' OR v.delete_with_sandbox) ${only}
       AND (s.deleted_at IS NOT NULL
            OR (v.attached_to IS NULL AND v.created_at < now() - interval '15 minutes'))
       AND NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = v.id AND m.unmounted_at IS NULL)
     ORDER BY v.attached_to
     LIMIT 200
  `) as any[];
  let n = 0;
  for (const r of rows) {
    const [vol] = await db.select().from(volumes).where(eq(volumes.id, r.id)).limit(1);
    if (!vol) continue;
    const res = await deleteVolume(vol as VolumeRecord, { ownerReap: true }).catch((e) => { console.warn(`[rootvol] reap ${r.id}: ${e?.message ?? e}`); return null; });
    if (res && 'ok' in res) n++;
  }
  return n;
}

const SEED_PAGE = 1000;
/** Retired seeds whose files go in one reaper cycle (two S3 deletes each). */
const SEED_DELETE_MAX = 200;

/**
 * Retires the seeds no root volume will be made from: their template is
 * gone, failed or deprecated, or was rebuilt (the key moved on). Under
 * vol.root_seed_policy = lazy also a seed no create used within seedIdleMs
 * (built more than that long ago, and used never or not since), and a seed
 * from before templateId was recorded once it is idle. Retiring is always
 * safe for the volumes made from a seed: their commits hold copies of its
 * image.json and index.bin, and the _platform sweep keeps every block a
 * retained commit of any volume names. It only costs the next create of that
 * template a build.
 *
 * Two steps when seedTwoPhase (lazy, or the _platform sweep not off): the
 * row is marked reapedAt (rootSeed serves it to no new create), and
 * seedGraceMs later the seed's image.json and index.bin go, then the row.
 * Only then does the _platform sweep (platformSweep.ts) stop rooting the seed
 * and reclaim the blocks no volume names. Otherwise (the defaults) exactly
 * the reaper before the policy existed: its first page of rows only, the row
 * then the files in one cycle, a legacy seed left alone.
 */
export async function reapRootSeeds(now = Date.now()): Promise<{ retired: number; deleted: number }> {
  const out = { retired: 0, deleted: 0 };
  const s3 = volS3();
  if (!s3) return out;
  const fp = volStorageFingerprint(s3.cfg);
  const prefix = `${SEED_PREFIX}${fp}.`;
  const lazy = rootSeedPolicy() === 'lazy';
  const twoPhase = seedTwoPhase();
  const idleMs = lazy ? seedIdleMs() : null;
  const graceMs = seedGraceMs();
  const retire: Array<{ rowKey: string; key: string }> = [];
  const expired: Array<{ rowKey: string; key: string; reapedAt: string }> = [];
  for (let after = ''; ;) {
    const rows = twoPhase
      ? await db.select({ key: regionState.key, value: regionState.value }).from(regionState)
        .where(and(sql`${regionState.key} LIKE ${prefix + '%'}`, after ? sql`${regionState.key} > ${after}` : undefined))
        .orderBy(regionState.key).limit(SEED_PAGE)
      : await db.select({ key: regionState.key, value: regionState.value }).from(regionState).where(sql`${regionState.key} LIKE ${prefix + '%'}`).limit(SEED_PAGE);
    if (!rows.length) break;
    after = rows[rows.length - 1]!.key;
    // Every seed's template in ONE read, and only the columns the liveness
    // test below uses (state + rootSeedKey's inputs). This ran every vol GC
    // cycle as one full-row read per seed: prod 2026-11-05 had ~850 seeds,
    // so ~850 sequential round trips a minute, each shipping the template's
    // build_logs (~27 KB a row), ~340 KB/s of PlanetScale egress (~0.9 TB a
    // month) for a check that needs ~100 bytes a template.
    const templateIds = [...new Set(rows.map((r) => (r.value as any)?.templateId).filter((v): v is string => typeof v === 'string' && v !== ''))];
    const tplRows = templateIds.length
      ? await db.select(SEED_TEMPLATE_COLUMNS).from(templates).where(inArray(templates.id, templateIds))
      : [];
    const byId = new Map<string, SeedTemplate>(tplRows.map((t) => [t.id, t as SeedTemplate] as const));
    for (const row of rows) {
      const key = row.key.slice(prefix.length);
      const v = row.value as any;
      const reapedAt = Date.parse(v?.reapedAt ?? '');
      if (Number.isFinite(reapedAt)) {
        // Retired earlier: its files go once the grace is over (at once if
        // two steps are no longer asked for).
        if (!twoPhase || now - reapedAt >= graceMs) expired.push({ rowKey: row.key, key, reapedAt: String(v.reapedAt) });
        continue;
      }
      if (seedRetires(key, v, byId, now, idleMs)) retire.push({ rowKey: row.key, key });
    }
    if (!twoPhase || rows.length < SEED_PAGE) break;
  }
  if (!twoPhase) {
    // Before the policy existed, and still the default: the row, then the
    // seed's image.json and index.bin, in the same cycle.
    for (const r of retire) {
      await db.delete(regionState).where(eq(regionState.key, r.rowKey));
      const dir = platformRootfsDir(s3.cfg, r.key);
      await Promise.all([deleteObject(s3, `${dir}image.json`), deleteObject(s3, `${dir}index.bin`)]).catch(() => {});
      out.retired++;
      out.deleted++;
    }
  } else if (retire.length) {
    // One statement for every seed retired this cycle (the first lazy cycle
    // retires most of prod's); a seed a create built again since it was read
    // keeps its new row.
    const marked = await db.update(regionState)
      .set({ value: sql`${regionState.value} || ${JSON.stringify({ reapedAt: new Date(now).toISOString() })}::jsonb`, updatedAt: new Date(now) })
      .where(and(inArray(regionState.key, retire.map((r) => r.rowKey)), sql`${regionState.value}->>'reapedAt' IS NULL`))
      .returning({ key: regionState.key });
    out.retired = marked.length;
  }
  for (const e of expired.slice(0, SEED_DELETE_MAX)) {
    const dir = platformRootfsDir(s3.cfg, e.key);
    try {
      // The row only once both are gone, so a failed delete is tried again
      // next cycle and no seed dir outlives its row unnoticed.
      await deleteObject(s3, `${dir}index.bin`);
      await deleteObject(s3, `${dir}image.json`);
    } catch (err: any) {
      console.warn(`[rootvol] retired seed ${e.key}: files not deleted: ${err?.message ?? err}`);
      continue;
    }
    // Unless a create built the seed again since it was read (a new row, no
    // reapedAt): that row names files just deleted, and the create that
    // copies them forgets it (createRootVolume) so the next one rebuilds.
    await db.delete(regionState).where(and(eq(regionState.key, e.rowKey), sql`${regionState.value}->>'reapedAt' = ${e.reapedAt}`));
    out.deleted++;
  }
  return out;
}

type SeedTemplate = { id: string; state: string; rootfsPath: string; contentHash: string | null; manifestS3Key: string | null; totalSizeBytes: number | null; manifestSha256: string | null };

/**
 * Whether reapRootSeeds retires a seed now (pure). `v` is its region_state
 * value; `idleMs` is null under the eager policy.
 * - Its template is gone, not ready, or keys to another seed: retired once
 *   it is an hour old (a just-built seed of a template mid-update stays).
 * - Its template still keys to it: kept; under lazy, retired once idle, no
 *   create having used it (usedAt) or built it (at) within idleMs.
 * - From before templateId was recorded: kept; under lazy, retired once idle.
 */
function seedRetires(key: string, v: any, templatesById: Map<string, SeedTemplate>, now: number, idleMs: number | null): boolean {
  const at = Date.parse(v?.at ?? '');
  const used = Date.parse(v?.usedAt ?? '');
  const lastUse = Math.max(Number.isFinite(at) ? at : 0, Number.isFinite(used) ? used : 0);
  const idle = idleMs !== null && now - lastUse >= idleMs;
  const m = key.match(/-(\d+)$/);
  const templateId: string | null = typeof v?.templateId === 'string' && v.templateId ? v.templateId : null;
  if (!templateId || !m) return idle;
  const tpl = templatesById.get(templateId);
  const current = !!tpl && tpl.state === 'ready' && rootSeedKey(tpl, Number(m[1])) === key;
  if (current) return idle;
  return !(Number.isFinite(at) && now - at < HOUR);
}
