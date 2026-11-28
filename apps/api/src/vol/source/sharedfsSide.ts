// The volume side of a sync for a shared volume (fs_type 'sharedfs'),
// behind the same VolumeSide interface as the block side (volumeSide.ts), so
// the rules (sync.ts), the limits, the conflicts and the run records
// (mover.ts) are the same code for both.
//
// A shared volume has no commits; it has a versionstamped log, and the
// file API reads it as of any stamp (vol/sharedfsFiles.ts). So a "commit"
// here is a stamp:
//
//   head      the volume's stamp now ('empty' while metad has never seen it)
//   list(at)  every entry as of that stamp (one consistent state)
//   changed   the paths whose fingerprint differs between two stamps. A
//             fingerprint is "<ino>.<ver>" plus size, mtime and type: a
//             publish or truncate moves ver, a replace moves ino, so a file
//             edited in a sandbox shows as changed even when its size and
//             mtime are put back. A stamp metad no longer keeps history for
//             answers null (everything counts as changed), as a reaped
//             commit does on a block volume.
//   read(at)  the bytes as of that stamp
//   write     each file conditionally: only while it is still what it was
//             at `base` (absent, or the same fingerprint); a file that moved
//             answers 'head_moved' and the mover re-plans. Files written
//             before that are found again by the re-plan as the bucket's
//             version (size and mtime equal: adopted). The new head stamp is
//             the batch's "commit": recorded (onCommitId) before the run
//             saves its records, so a restart finishes the batch.
//
// Writes go through the file API's own client of the volume, so a sandbox
// with the volume mounted sees each file appear live.

import { SourceError } from './providers';
import { STAMP_RE, sfsFiles, type SfsEntry, type SfsFiles } from '../sharedfsFiles';
import { VolConflict } from '../volConflict';
import type { VolEntry, VolumeSide, WriteItem } from './volumeSide';

/** The head of a shared volume nothing has written to yet. */
export const EMPTY_HEAD = 'empty';
/** Files written at once for one batch. */
const WRITE_CONCURRENCY = 4;
/** Listings kept for the run (the base and the head are asked for again). */
const KEEP_LISTINGS = 3;

const rel = (p: string) => p.replace(/^\/+/, '');

/** The bytes of a write item, block by block, as one stream. */
function itemStream(it: WriteItem): ReadableStream<Uint8Array> {
  let k = 0;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (k >= it.blocks.length) { ctl.close(); return; }
      ctl.enqueue(await it.block(k++));
    },
  });
}

const isMoved = (e: unknown) => e instanceof VolConflict
  && ['precondition_failed', 'path_exists', 'not_a_directory', 'is_a_directory'].includes(e.code);

/**
 * `check` runs before each call that reads the head or writes: it throws
 * when the volume was deleted or changed hands (the run then fails).
 */
export function sharedfsVolumeSide(volumeId: string, check: () => Promise<void> = async () => {}, files: SfsFiles = sfsFiles): VolumeSide {
  const listings = new Map<string, Map<string, SfsEntry>>();
  const listAt = async (at: string, max: number): Promise<Map<string, SfsEntry>> => {
    if (at === EMPTY_HEAD) return new Map();
    if (!STAMP_RE.test(at)) throw new SourceError(409, 'volume_changed', 'the point the sync started from is not a shared-volume stamp');
    const hit = listings.get(at);
    if (hit) return hit;
    let r;
    try {
      r = await files.list(volumeId, { path: '/', at, recursive: true, max });
    } catch (e) {
      if (e instanceof VolConflict && e.code === 'too_many_entries') {
        throw new SourceError(413, 'source_too_large', `the volume holds more than ${max} files and folders; a sync handles at most that many`);
      }
      throw e;
    }
    const m = new Map(r.entries.map((e) => [rel(e.path), e] as const));
    listings.set(at, m);
    while (listings.size > KEEP_LISTINGS) listings.delete(listings.keys().next().value!);
    return m;
  };
  const differs = (a: SfsEntry | undefined, b: SfsEntry | undefined) =>
    !a || !b || a.type !== b.type || (a.type !== 'dir' && (a.fp !== b.fp || a.size !== b.size || a.mtime !== b.mtime));

  return {
    async head() {
      await check();
      return (await files.head(volumeId)) ?? EMPTY_HEAD;
    },
    async list(at, max) {
      const m = await listAt(at, max);
      return [...m].map(([path, e]): VolEntry => ({ path, type: e.type, size: Number(e.size), mtime: Number(e.mtime) }));
    },
    async changed(from, to, max) {
      if (from === to) return new Set();
      let a: Map<string, SfsEntry>;
      try {
        a = await listAt(from, max);
      } catch (e) {
        // history at `from` was collected, or it is not a stamp of this volume
        if ((e instanceof VolConflict && e.code === 'read_point_gone') || (e instanceof SourceError && e.code === 'volume_changed')) return null;
        throw e;
      }
      const b = await listAt(to, max);
      const out = new Set<string>();
      for (const p of new Set([...a.keys(), ...b.keys()])) {
        if (differs(a.get(p), b.get(p))) out.add(p);
        if (out.size > max) return null;
      }
      return out;
    },
    async read(at, path) {
      if (at === EMPTY_HEAD) throw new SourceError(409, 'volume_changed', 'the file is gone from the volume');
      const res = await files.read(volumeId, `/${path}`, { at });
      if (!res.body) throw new SourceError(502, 'unavailable', 'the volume sent no body');
      return res.body;
    },
    async landed(commitId) {
      if (!STAMP_RE.test(commitId)) return false;
      const head = await files.head(volumeId);
      // stamps are fixed-width hex: string order is version order
      return !!head && head >= commitId;
    },
    async write(base, items, onCommitId) {
      await check();
      // What each path was at `base`: the listing the decisions came from
      // (cached), else a stat as of base.
      const known = listings.get(base);
      const before = async (path: string): Promise<SfsEntry | null> => {
        if (base === EMPTY_HEAD) return null;
        if (known) return known.get(path) ?? null;
        try { return (await files.stat(volumeId, `/${path}`, base)).entry; } catch (e) {
          if (e instanceof VolConflict && (e.code === 'path_not_found' || e.code === 'not_a_directory')) return null;
          throw e;
        }
      };
      let moved = false;
      const queue = [...items];
      await Promise.all(Array.from({ length: Math.min(WRITE_CONCURRENCY, queue.length) }, async () => {
        for (let it = queue.shift(); it !== undefined && !moved; it = queue.shift()) {
          const was = await before(it.path);
          if (was && was.type !== 'file') { moved = true; return; }
          try {
            await files.put(volumeId, `/${it.path}`, itemStream(it), {
              if: was ? was.fp : 'absent', mtimeMs: it.mtime, mkdirs: true, size: it.size,
            });
          } catch (e) {
            if (isMoved(e)) { moved = true; return; }
            throw e;
          }
        }
      }));
      if (moved) return 'head_moved';
      const stamp = await files.head(volumeId);
      if (!stamp) throw new SourceError(502, 'unavailable', 'the volume has no head after a write');
      await onCommitId(stamp);
      return { commitId: stamp };
    },
  };
}
