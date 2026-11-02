// A commit whose stored index.bin no longer hashes to the sha its row
// recorded. The key is the commit's alone, and a retry of a commit the
// control plane had already taken, run by another host-agent build (vold
// handed over mid-commit on a host roll), stored its own index of the same
// image over the recorded one. Every load of the commit's index then failed
// ("index.bin sha mismatch"), and every merge based on it was parked for good.
// Hosts no longer write over a recorded index (vold lookupLanded); this heals
// the commits that were.
//
// The stored bytes are the better index to keep: the mount that wrote them
// went on from them (its next commits are deltas of them), and the sweep keeps
// their pages (it marks from the stored root, gc.ts readRoot). So the row
// takes their sha when they index the same image (image.json still hashes to
// the row's image), the root parses, and every page it names is stored. A
// commit whose index the control plane still holds inline is flushed instead:
// those are the recorded bytes. Anything else is left as it is.
//
// The root names no image, so "of the same image" rests on image.json and on
// this: nothing stores an index.bin of another image under a recorded commit.
// Its writers are a commit's own tries (a retry of a recorded commit writes
// no commit file at all unless it composed the recorded image: vold
// commitEpochFinish, keepRecorded), the late index (built from the recorded
// ref's image, and ended without a write once the row has an index:
// asyncindex.go endIfIndexed), the host's flush of a try's inline metadata
// (saved only by a try that passed the same check), and this control plane's
// own flush (the held bytes, verified against the row). The gateway's commits
// and the fork, restore and seed copies each write a new commit id's files.
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeCommits } from '../db/schema';
import { captureMessage } from '../observability';
import { commitById, writeCommitJson } from './commits';
import { parseIndexRoot } from './format';
import { flushCommitMeta, loadMetaBody, readWithMetaFallback } from './meta';
import { commitDir, getObject, objKey, platformObjKey, statObject, volS3 } from './s3';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** The commits a merge failure names as "<dir>/index.bin sha mismatch". */
export function mismatchedIndexCommits(error: string | null | undefined): string[] {
  const out = new Set<string>();
  for (const m of (error ?? '').matchAll(/commits\/(vc_[0-9A-Za-z]+)\/index\.bin sha mismatch/g)) out.add(m[1]!);
  return [...out];
}

export type IndexRepair = 'repaired' | 'flushed' | 'ok' | 'skipped';

/** How long a commit found sound or left as it is is not scanned again. */
export const REPAIR_COOLDOWN_MS = 5 * 60_000;
const inFlight = new Map<string, Promise<IndexRepair>>();
const settled = new Map<string, { at: number; r: IndexRepair }>();

/**
 * repairIndexSha once per commit at a time, and not again for
 * REPAIR_COOLDOWN_MS after it found the commit sound or could not repair it:
 * every failed read and every retry of a mount asks (gatewayCall, the
 * lookup's verify), and a scan reads the root and the image and stats every
 * page. A commit it refused (pages missing, another image) would otherwise
 * be scanned on each of them, for good.
 */
export function repairIndexSha(commitId: string): Promise<IndexRepair> {
  const now = Date.now();
  const last = settled.get(commitId);
  if (last && now - last.at < REPAIR_COOLDOWN_MS) return Promise.resolve(last.r);
  const running = inFlight.get(commitId);
  if (running) return running;
  const p = scanAndRepair(commitId).then((r) => {
    if (r === 'ok' || r === 'skipped') {
      settled.set(commitId, { at: Date.now(), r });
      if (settled.size > 10_000) for (const [k, v] of settled) if (Date.now() - v.at >= REPAIR_COOLDOWN_MS) settled.delete(k);
    }
    return r;
  }).finally(() => inFlight.delete(commitId));
  inFlight.set(commitId, p);
  return p;
}

async function scanAndRepair(commitId: string): Promise<IndexRepair> {
  const s3 = volS3();
  const c = await commitById(commitId);
  if (!s3 || !c || !c.indexSha || c.subPath) return 'skipped';
  if (c.metaFlushed === false) {
    // The recorded bytes are still held: they go back over whatever is stored.
    return (await flushCommitMeta(c)) ? 'flushed' : 'skipped';
  }
  const dir = commitDir(s3.cfg, c.orgId, c.volumeId, c.id);
  const stored = await getObject(s3, `${dir}index.bin`);
  if (!stored) return 'skipped';
  const storedSha = sha256(stored);
  if (storedSha === c.indexSha) return 'ok';
  const why = (s: string): IndexRepair => {
    console.warn(`[vol] index repair ${c.id}: stored ${storedSha} is not the recorded ${c.indexSha}, left as it is: ${s}`);
    return 'skipped';
  };
  const img = await readWithMetaFallback(s3, `${dir}image.json`, c.orgId, 'image', c.imageSha, c.id);
  if (!img || sha256(img) !== c.imageSha) return why('image.json is not the recorded image');
  let pages: string[];
  try {
    const root = parseIndexRoot(stored);
    pages = [...new Set([...root.pages, ...root.inoPages])];
  } catch (e: any) {
    return why(`the stored root does not parse (${e?.message ?? e})`);
  }
  let missing = 0;
  for (let i = 0; i < pages.length && missing === 0; i += 32) {
    const found = await Promise.all(pages.slice(i, i + 32).map(async (p) =>
      !!(await statObject(s3, objKey(s3.cfg, c.orgId, 'idx', p)))
      || !!(await statObject(s3, platformObjKey(s3.cfg, 'idx', p)))
      || !!(await loadMetaBody(c.orgId, 'idx', p))));
    missing += found.filter((f) => !f).length;
  }
  if (missing) return why(`${missing} of its pages are not stored`);
  const stats = { from: c.indexSha, at: new Date().toISOString() };
  const [row] = await db.update(volumeCommits)
    .set({ indexSha: storedSha, stats: sql`jsonb_set(COALESCE(${volumeCommits.stats}, '{}'::jsonb), '{index_repaired}', ${JSON.stringify(stats)}::jsonb)` })
    .where(and(eq(volumeCommits.id, c.id), eq(volumeCommits.indexSha, c.indexSha))).returning();
  if (!row) return 'skipped'; // moved meanwhile: the next failure looks again
  void writeCommitJson(row);
  console.warn(`[vol] index repair ${c.id}: the row now names the stored index ${storedSha} (was ${c.indexSha})`);
  captureMessage('volume commit index repaired to its stored bytes', 'warning', {
    alertKey: 'vol_index_repaired', volumeId: c.volumeId, commitId: c.id, from: c.indexSha, to: storedSha,
  });
  return 'repaired';
}

/**
 * Repair every commit a merge failure names (repairIndexSha). True when one
 * of them was repaired or flushed: the failure was the stored index's, not
 * the job's, and the merge is worth sending again at once.
 */
export async function repairMismatchedIndexes(error: string | null | undefined): Promise<boolean> {
  let healed = false;
  for (const id of mismatchedIndexCommits(error)) {
    try {
      const r = await repairIndexSha(id);
      healed ||= r === 'repaired' || r === 'flushed';
    } catch (e: any) {
      console.warn(`[vol] index repair ${id}: ${e?.message ?? e}`);
    }
  }
  return healed;
}
