// Folder sizes against the folder cap (sub_path_max_bytes).
//
// The cap is the most the file API puts into a folder a sandbox mounts by
// sub_path. It does not decide whether a folder can be mounted: a derivation
// takes anything its volume can hold (limits.ts subPathImageMaxBytes), so a
// folder past the cap, however it got there (a guest writes to its own disk,
// or the folder was filled before it was mounted), still mounts. So:
//
//   - measureFolder: the folder's size at one commit, summed exactly as the
//     derivation sums it (regular files' sizes under the folder), from the
//     commit's index through the gateway's recursive listing, or from the
//     derived image when one exists for that commit. Commits are immutable,
//     so a measurement is cached by commit id and never goes stale.
//   - assertFolderFits: the one owner of the cap. A file-API write that would
//     take a mounted folder past it is refused 422 sub_path_too_large. The
//     write holds its bytes against the folder until it has landed, so
//     concurrent writes that fit alone cannot pass together on this replica.
//     When the size cannot be read (gateway unreachable, index still pending)
//     the folder's last derived size answers; with none, the write gets a
//     retryable 503.
//
// Not covered, because the cap does not need them: a sandbox writing through
// its own mount (its guest's filesystem is the volume's size), a folder no
// sandbox mounts, and in-flight writes on another replica. A folder that ends
// up past the cap this way still mounts; the file API then refuses more.
import { and, eq, gt, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts, volumeSubimages } from '../db/schema';
import { commitById, VolConflict, type CommitRecord, type VolumeRecord } from './commits';
import { GatewayError } from './gateway';
import { listFiles, statFile } from './files';
import { limitRefusal, subPathMaxBytes } from './limits';

/** Entries one measurement reads at most (pages of 10,000). Past it the size is a lower bound. */
const MEASURE_MAX_ENTRIES = 200_000;
const PAGE = 10_000;
/** A folder whose derived image was used within this long counts as mounted. */
const MOUNTED_FOLDER_WINDOW_DAYS = 7;

type FolderUsage = {
  bytes: number; files: number; dirs: number;
  /** false: the walk stopped early (`stopped` says why), and bytes is a lower bound. */
  complete: boolean; stopped: 'cap' | 'entries' | null;
  /** What the path is at this commit: a missing one holds 0 bytes (a sub_path mount of it starts empty). */
  kind: 'dir' | 'file' | 'missing';
};

// replica-local: measurements keyed by immutable commit id; a miss re-reads the index.
const cache = new Map<string, FolderUsage & { stopAbove: number }>();
const CACHE_MAX = 2_000;
function remember(key: string, u: FolderUsage, stopAbove: number): void {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, { ...u, stopAbove });
}

/**
 * The size of folder `rel` ('' = the whole volume) at commit `at`. With
 * `stopAbove` the walk ends as soon as the sum passes it (enough to know a
 * folder does not fit); MEASURE_MAX_ENTRIES ends it in any case.
 */
export async function measureFolder(vol: VolumeRecord, at: CommitRecord, rel: string, stopAbove = Infinity): Promise<FolderUsage> {
  const key = `${vol.id}\0${at.id}\0${rel}`;
  const hit = cache.get(key);
  // A complete walk answers any question; one cut at a cap answers any
  // question about a cap it already passed.
  if (hit && (hit.complete || (hit.stopped === 'cap' && hit.bytes > stopAbove))) return hit;
  // From the guard only (a cap given): the derivation's own sum, with no counts.
  if (rel && stopAbove !== Infinity) {
    const [img] = await db.select({ contentBytes: volumeSubimages.contentBytes }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, vol.id), eq(volumeSubimages.commitId, at.id), eq(volumeSubimages.subPath, rel))).limit(1);
    // The derivation summed exactly this, over the same commit.
    if (img && Number(img.contentBytes) > 0) {
      const bytes = Number(img.contentBytes);
      return { bytes, files: 0, dirs: 0, complete: true, stopped: bytes > stopAbove ? 'cap' : null, kind: 'dir' };
    }
  }
  const u: FolderUsage = { bytes: 0, files: 0, dirs: 0, complete: true, stopped: null, kind: 'dir' };
  let cursor: string | undefined;
  let read = 0;
  try {
    for (;;) {
      const page = await listFiles(vol, at, { path: rel, recursive: true, limit: PAGE, cursor });
      for (const e of page.entries) {
        if (e.type === 'file') { u.bytes += e.size; u.files++; } else if (e.type === 'dir') u.dirs++;
      }
      read += page.entries.length;
      if (!page.next_cursor) break;
      if (u.bytes > stopAbove) { u.complete = false; u.stopped = 'cap'; break; }
      if (read >= MEASURE_MAX_ENTRIES) { u.complete = false; u.stopped = 'entries'; break; }
      cursor = page.next_cursor;
    }
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    if (e.code === 'path_not_found') u.kind = 'missing';
    else if (e.code === 'not_a_directory') {
      const st = await statFile(vol, at, rel);
      u.kind = 'file';
      if (st.type === 'file') { u.bytes = st.size; u.files = 1; }
    } else throw e;
  }
  if (u.complete && u.bytes > stopAbove) u.stopped = 'cap';
  remember(key, u, stopAbove);
  return u;
}

/** How long one volume's list of mounted folders is reused by the write guard. */
const MOUNTED_TTL_MS = 5_000;
// replica-local: a 5 s read-through cache, so a busy volume's writes cost no extra queries.
const mountedCache = new Map<string, { at: number; folders: string[] }>();

/** Folders of a volume that sandboxes mount by sub_path: live mounts, and derived images used lately. */
async function mountedFolders(volumeId: string, maxAgeMs = 0): Promise<string[]> {
  const hit = mountedCache.get(volumeId);
  if (maxAgeMs > 0 && hit && Date.now() - hit.at < maxAgeMs) return hit.folders;
  const folders = await readMountedFolders(volumeId);
  if (mountedCache.size >= CACHE_MAX) mountedCache.delete(mountedCache.keys().next().value!);
  mountedCache.set(volumeId, { at: Date.now(), folders });
  return folders;
}

async function readMountedFolders(volumeId: string): Promise<string[]> {
  const [live, derived] = await Promise.all([
    db.selectDistinct({ p: volumeMounts.subPath }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt), ne(volumeMounts.subPath, ''))),
    db.selectDistinct({ p: volumeSubimages.subPath }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, volumeId),
        or(gt(volumeSubimages.lastUsedAt, sql`now() - make_interval(days => ${MOUNTED_FOLDER_WINDOW_DAYS})`), gt(volumeSubimages.createdAt, sql`now() - make_interval(days => ${MOUNTED_FOLDER_WINDOW_DAYS})`)))),
  ]);
  return [...new Set([...live, ...derived].map((r) => r.p).filter(Boolean))].sort();
}

/** The latest measured size of a mounted folder (GET /v1/volumes/:v `folders`): from derived images, no gateway call. */
export type MountedFolderSize = { path: string; bytes: number | null; commit_id: string | null; measured_at: string | null; max_bytes: number; mountable: boolean | null };

/**
 * The folders of the volume `volumeId` names that sandboxes mount by sub_path
 * (readMountedFolders' two sets), each with its newest derived image, as one
 * json array (a column of an outer query may be the id: vol/volumeView.ts).
 */
export function mountedFolderSizesSql(volumeId: SQL): SQL {
  const recent = sql`now() - make_interval(days => ${MOUNTED_FOLDER_WINDOW_DAYS})`;
  return sql`(SELECT COALESCE(json_agg(json_build_object('p', f.p, 'commit_id', s.commit_id, 'bytes', s.content_bytes, 'at', s.created_at)), '[]'::json)
                FROM (SELECT m.sub_path AS p FROM volume_mounts m
                       WHERE m.volume_id = ${volumeId} AND m.unmounted_at IS NULL AND m.sub_path <> ''
                      UNION
                      SELECT i.sub_path FROM volume_subimages i
                       WHERE i.volume_id = ${volumeId} AND (i.last_used_at > ${recent} OR i.created_at > ${recent})) f
                LEFT JOIN LATERAL (SELECT i.commit_id, i.content_bytes, i.created_at FROM volume_subimages i
                                    WHERE i.volume_id = ${volumeId} AND i.sub_path = f.p
                                    ORDER BY i.created_at DESC LIMIT 1) s ON true
               WHERE f.p <> '')`;
}

/** The API's `folders` from what mountedFolderSizesSql read (the json, or its text), by path. */
export function mountedFolderSizesOf(vol: Pick<VolumeRecord, 'orgId' | 'maxBytes' | 'sizeGb'>, raw: unknown): MountedFolderSize[] {
  const rows = (typeof raw === 'string' ? JSON.parse(raw) : raw ?? []) as Array<{ p: string; commit_id: string | null; bytes: number | string | null; at: string | null }>;
  if (!rows.length) return [];
  const cap = subPathMaxBytes(vol);
  return rows.map((r) => ({ ...r, p: String(r.p) })).sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0)).map((r) => {
    const measured = r.at != null;
    return {
      path: `/${r.p}`, bytes: measured ? Number(r.bytes) : null, commit_id: measured ? r.commit_id ?? null : null,
      measured_at: measured ? new Date(r.at!).toISOString() : null, max_bytes: cap, mountable: true,
    };
  });
}

const covers = (folder: string, rel: string) => rel === folder || rel.startsWith(`${folder}/`);

/**
 * Refuse a file-API write that would take a mounted folder past the folder
 * cap, and hold what it adds until the write has landed: call the returned
 * function when it has. `requested` is what the write adds under one folder
 * (a number, or a function of the folder, for a move within it that adds
 * nothing). `reclaim` is asked only when a write does not fit: what it would
 * replace (an overwritten file's size).
 */
export async function assertFolderFits(vol: VolumeRecord, rel: string, requested: number | ((folder: string) => Promise<number>), reclaim?: () => Promise<number>): Promise<() => void> {
  if (!vol.headCommitId) return NOTHING_HELD;
  const folders = (await mountedFolders(vol.id, MOUNTED_TTL_MS)).filter((f) => covers(f, rel));
  return checkFolders(vol, folders, requested, reclaim);
}

/** The same for an upload plan: what its files add under each mounted folder (an overwrite counted in full). */
export async function assertPlanFits(vol: VolumeRecord, plan: { files: Array<{ path: string; size: number }> }): Promise<() => void> {
  if (!vol.headCommitId || !plan.files.length) return NOTHING_HELD;
  const rels = plan.files.map((f) => ({ rel: f.path.replace(/^\/+/, ''), size: f.size }));
  const folders = (await mountedFolders(vol.id)).filter((f) => rels.some((x) => covers(f, x.rel)));
  return checkFolders(vol, folders, async (f) => rels.reduce((a, x) => (covers(f, x.rel) ? a + x.size : a), 0));
}

/**
 * The same for a copy or move of `src` onto `dst`: what it adds to the mounted
 * folders around dst, and what it puts in place of the mounted folders under
 * dst (`dst/x` becomes `src/x`, so such a folder is judged by what arrives).
 * A move within one mounted folder adds nothing to it. `sizeAt` is the size
 * of a path at head (a missing path is 0).
 */
export async function assertTreeFits(vol: VolumeRecord, dst: string, src: string, o: { move: boolean }, sizeAt: (path: string) => Promise<number>): Promise<() => void> {
  if (!vol.headCommitId) return NOTHING_HELD;
  const all = await mountedFolders(vol.id);
  const under = (f: string) => f.startsWith(`${dst}/`);
  const folders = all.filter((f) => covers(f, dst) || under(f));
  return checkFolders(vol, folders, async (f) => {
    if (under(f)) return sizeAt(src + f.slice(dst.length));
    return o.move && covers(f, src) ? 0 : sizeAt(src);
  }, undefined, under);
}

const NOTHING_HELD = () => {};
// replica-local: bytes of writes on their way into a folder, against the cap.
const inFlight = new Map<string, number>();
// replica-local: an upload's hold, from its plan to its commit, cancel or lease end.
const planHolds = new Map<string, { release: () => void; until: number }>();

// Keyed by volume AND upload id: the commit/cancel routes release before (or
// whether or not) the upload is found on that volume, so an id alone let any
// caller who knew another org's upload id drop that org's in-flight hold
// through a volume of their own, and the owner's next writes could pass the
// folder cap.
const holdKey = (volumeId: string, uploadId: string) => `${volumeId}\u0000${uploadId}`;

/** Keep a plan's hold until its upload ends (`releasePlan`) or its lease does. */
export function holdPlan(volumeId: string, uploadId: string, release: () => void, expiresAt: string | Date): void {
  const now = Date.now();
  for (const [id, h] of planHolds) if (h.until <= now) { h.release(); planHolds.delete(id); }
  planHolds.set(holdKey(volumeId, uploadId), { release, until: new Date(expiresAt).getTime() });
}
export function releasePlan(volumeId: string, uploadId: string): void {
  const k = holdKey(volumeId, uploadId);
  planHolds.get(k)?.release();
  planHolds.delete(k);
}

/** What a folder holds at `head`: measured, or its last derived size when it cannot be read. */
async function folderBytes(vol: VolumeRecord, head: CommitRecord, f: string, cap: number): Promise<number> {
  try {
    return (await measureFolder(vol, head, f, cap)).bytes;
  } catch (e) {
    if (!(e instanceof GatewayError) && !(e instanceof VolConflict && e.code === 'index_pending')) throw e;
    const [last] = await db.select({ b: volumeSubimages.contentBytes }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, vol.id), eq(volumeSubimages.subPath, f), gt(volumeSubimages.contentBytes, 0)))
      .orderBy(sql`${volumeSubimages.createdAt} DESC`).limit(1);
    if (last) return Number(last.b);
    throw new VolConflict(503, 'unavailable', `the size of folder /${f} cannot be read right now, and the write was not taken; retry shortly`, { retryable: true, retry_after: 2, path: `/${f}` });
  }
}

async function checkFolders(vol: VolumeRecord, folders: string[], requested: number | ((folder: string) => Promise<number>), reclaim?: () => Promise<number>, replaced?: (folder: string) => boolean): Promise<() => void> {
  if (!folders.length || !vol.headCommitId) return NOTHING_HELD;
  const head = await commitById(vol.headCommitId);
  if (!head) return NOTHING_HELD;
  const cap = subPathMaxBytes(vol);
  const held: Array<[string, number]> = [];
  const release = () => {
    for (const [k, n] of held.splice(0)) {
      const left = (inFlight.get(k) ?? 0) - n;
      if (left > 0) inFlight.set(k, left); else inFlight.delete(k);
    }
  };
  try {
    for (const f of folders) {
      const want = typeof requested === 'number' ? requested : await requested(f);
      if (want <= 0) continue;
      // A folder the write replaces starts from nothing.
      const measured = replaced?.(f) ? 0 : await folderBytes(vol, head, f, cap);
      const key = `${vol.id}\0${f}`;
      const over = () => measured + (inFlight.get(key) ?? 0) + want - cap;
      const freed = over() > 0 && reclaim ? await reclaim() : 0;
      // No await from this reading to the hold below: two writes cannot both pass on it.
      if (over() - freed > 0) {
        const used = measured + (inFlight.get(key) ?? 0);
        throw limitRefusal(422, 'sub_path_too_large', 'sub_path_bytes', { max: cap, used, requested: want },
          `folder /${f} is mounted by sub_path and holds ${used} bytes; this write adds ${want} and the file API puts at most ${cap} into a mounted folder. Write elsewhere, or remove files from /${f} first`,
          { path: `/${f}` });
      }
      inFlight.set(key, (inFlight.get(key) ?? 0) + want);
      held.push([key, want]);
    }
    return release;
  } catch (e) {
    release();
    throw e;
  }
}

