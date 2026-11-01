// Folder sizes against the folder-mount cap (sub_path).
//
// A sub_path mount derives an image of one folder, and the derivation refuses
// a folder whose files sum past the cap (subPathMaxBytes) with 422
// sub_path_too_large. Prod 2026-11-01: a folder of media was accepted through
// the file API, and every sandbox that mounted it then failed. So:
//
//   - measureFolder: the folder's size at one commit, summed exactly as the
//     derivation sums it (regular files' sizes under the folder), from the
//     commit's index through the gateway's recursive listing, or from the
//     derived image when one exists for that commit. Commits are immutable,
//     so a measurement is cached by commit id and never goes stale.
//   - assertFolderFits: a file-API write into a folder some sandbox mounts
//     is refused with the same 422 when it would take that folder past the
//     cap. A folder nobody mounts is not capped here: mounting it later gets
//     the 422 with its size. The check never makes a write less available:
//     when the size cannot be read (index pending, gateway down) the write
//     goes ahead and the derivation stays the backstop.
//
// Not covered: writes a sandbox makes through its own mount (its guest's
// filesystem is the volume's size), and concurrent writes that each fit alone
// (at most the in-flight writes of one volume over). Both still meet the 422
// at the next derivation.
import { and, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts, volumeSubimages } from '../db/schema';
import { commitById, type CommitRecord, type VolumeRecord } from './commits';
import { GatewayError } from './gateway';
import { listFiles, statFile } from './files';
import { limitRefusal, subPathMaxBytes } from './limits';

/** Entries one measurement reads at most (pages of 10,000). Past it the size is a lower bound. */
export const MEASURE_MAX_ENTRIES = 200_000;
const PAGE = 10_000;
/** A folder whose derived image was used within this long counts as mounted. */
export const MOUNTED_FOLDER_WINDOW_DAYS = 7;

export type FolderUsage = {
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
export async function mountedFolders(volumeId: string, maxAgeMs = 0): Promise<string[]> {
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

/** The latest measured size of each mounted folder (GET /v1/volumes/:v `folders`): from derived images, no gateway call. */
export async function mountedFolderSizes(vol: VolumeRecord): Promise<Array<{ path: string; bytes: number | null; commit_id: string | null; measured_at: string | null; max_bytes: number; mountable: boolean | null }>> {
  const folders = await mountedFolders(vol.id);
  if (!folders.length) return [];
  const cap = subPathMaxBytes(vol);
  const rows = await db.execute(sql`
    SELECT DISTINCT ON (sub_path) sub_path, commit_id, content_bytes, created_at FROM volume_subimages
     WHERE volume_id = ${vol.id} AND sub_path IN (${sql.join(folders.map((f) => sql`${f}`), sql`, `)})
     ORDER BY sub_path, created_at DESC
  `) as any[];
  const by = new Map(rows.map((r: any) => [String(r.sub_path), r]));
  return folders.map((f) => {
    const r: any = by.get(f);
    const bytes = r ? Number(r.content_bytes) : null;
    return {
      path: `/${f}`, bytes, commit_id: r?.commit_id ?? null, measured_at: r ? new Date(r.created_at).toISOString() : null,
      max_bytes: cap, mountable: bytes === null ? null : bytes <= cap,
    };
  });
}

const covers = (folder: string, rel: string) => rel === folder || rel.startsWith(`${folder}/`);

/**
 * Refuse a file-API write that would take a mounted folder past the folder
 * cap. `requested` is what the write adds under one folder (a number, or a
 * function of the folder, for a move within it that adds nothing).
 * `reclaim` is asked only when a write does not fit: what it would replace
 * (an overwritten file's size). Fails open when a size cannot be read.
 */
export async function assertFolderFits(vol: VolumeRecord, rel: string, requested: number | ((folder: string) => Promise<number>), reclaim?: () => Promise<number>): Promise<void> {
  if (!vol.headCommitId) return;
  const folders = (await mountedFolders(vol.id, MOUNTED_TTL_MS)).filter((f) => covers(f, rel));
  await checkFolders(vol, folders, requested, reclaim);
}

/** The same for an upload plan: what its files add under each mounted folder (an overwrite counted in full). */
export async function assertPlanFits(vol: VolumeRecord, plan: { files: Array<{ path: string; size: number }> }): Promise<void> {
  if (!vol.headCommitId || !plan.files.length) return;
  const rels = plan.files.map((f) => ({ rel: f.path.replace(/^\/+/, ''), size: f.size }));
  const folders = (await mountedFolders(vol.id, MOUNTED_TTL_MS)).filter((f) => rels.some((x) => covers(f, x.rel)));
  await checkFolders(vol, folders, async (f) => rels.reduce((a, x) => (covers(f, x.rel) ? a + x.size : a), 0));
}

async function checkFolders(vol: VolumeRecord, folders: string[], requested: number | ((folder: string) => Promise<number>), reclaim?: () => Promise<number>): Promise<void> {
  if (!folders.length || !vol.headCommitId) return;
  const cap = subPathMaxBytes(vol);
  try {
    const head = await commitById(vol.headCommitId);
    if (!head) return;
    for (const f of folders) {
      const want = typeof requested === 'number' ? requested : await requested(f);
      if (want <= 0) continue;
      const used = (await measureFolder(vol, head, f, cap)).bytes;
      if (used + want <= cap) continue;
      if (reclaim && used + want - (await reclaim()) <= cap) continue;
      throw limitRefusal(422, 'sub_path_too_large', 'sub_path_bytes', { max: cap, used, requested: want },
        `folder /${f} is mounted by sub_path and holds ${used} bytes; this write adds ${want} and a mounted folder holds at most ${cap}. Write elsewhere, or remove files from /${f} first`,
        { path: `/${f}` });
    }
  } catch (e) {
    if (!(e instanceof GatewayError)) throw e;
    // The cap is a mountability guard, not a reason to lose a write.
    console.warn(`[vol] folder-cap check skipped for ${vol.id} ${folders.join(',')}: ${e.code} ${e.message}`);
  }
}

/** For tests. */
export function resetFolderUsageCache(): void { cache.clear(); mountedCache.clear(); }
