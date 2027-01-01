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
//   lookup    the entries of one page's paths (and the folders above them)
//             as of a stamp: a folder listing from just before the page's
//             first name to its last one, or a stat for a few names, so
//             the cost follows the page and never the volume's size
//   list(at)  every entry as of that stamp (one consistent state; export)
//   changed   the paths whose fingerprint differs between two stamps, or
//             null past `max` (or when metad no longer keeps the history):
//             everything counts as changed, as a reaped commit does on a
//             block volume. Only records written before fingerprints were
//             kept need it: a record's own fingerprint decides "changed in
//             the volume" exactly.
//   read(at)  the bytes as of that stamp
//   write     each file streamed straight from the bucket into its put,
//             conditionally: only while it is still what the run decided
//             on (absent, or the same fingerprint); a file that moved
//             answers 'head_moved' and the mover re-plans the page. Each
//             written file's fingerprint comes back with the stamp after
//             the batch, and the run records it with the file.
//
// Writes go through the file API's own client of the volume, so a sandbox
// with the volume mounted sees each file appear live.

import { SourceError } from './providers';
import { STAMP_RE, sfsFiles, type SfsEntry, type SfsFiles } from '../sharedfsFiles';
import { VolConflict } from '../volConflict';
import type { VolEntry, VolumeSide, WriteItem } from './volumeSide';

/** The head of a shared volume nothing has written to yet. */
export const EMPTY_HEAD = 'empty';
/** Files written (and folders looked up) at once, by default; the run passes its knob. */
const WRITE_CONCURRENCY = 4;
/** Listings kept for the run (the base and the head are asked for again). */
const KEEP_LISTINGS = 3;
/** A folder with at most this many of a page's names is asked by stat, name by name. */
const STAT_MAX_NAMES = 4;
/** One folder listing page of a lookup. */
const LOOKUP_PAGE = 1000;

const rel = (p: string) => p.replace(/^\/+/, '');
const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
/** metad orders a folder's names by their bytes (Go strings). */
export const byteCmp = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

const isMoved = (e: unknown) => e instanceof VolConflict
  && ['precondition_failed', 'path_exists', 'not_a_directory', 'is_a_directory'].includes(e.code);
const isAbsent = (e: unknown) => e instanceof VolConflict && (e.code === 'path_not_found' || e.code === 'not_a_directory');

const entryOf = (path: string, e: SfsEntry): VolEntry => ({ path, type: e.type, size: Number(e.size), mtime: Number(e.mtime), fp: e.fp });

async function eachLimited<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  const q = [...items];
  let failed = false;
  const runs = await Promise.allSettled(Array.from({ length: Math.min(n, q.length) }, async () => {
    for (let x = q.shift(); x !== undefined && !failed; x = failed ? undefined : q.shift()) {
      try { await fn(x); } catch (e) { failed = true; throw e; }
    }
  }));
  const bad = runs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad) throw bad.reason;
}

/**
 * `check` runs before each call that reads the head or writes: it throws
 * when the volume was deleted or changed hands (the run then fails).
 */
export function sharedfsVolumeSide(volumeId: string, check: () => Promise<void> = async () => {}, files: SfsFiles = sfsFiles, opts: { concurrency?: number } = {}): VolumeSide {
  const width = Math.max(1, Math.min(32, Math.floor(opts.concurrency ?? WRITE_CONCURRENCY)));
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

  const statAt = async (at: string, path: string): Promise<VolEntry | null> => {
    try { return entryOf(path, (await files.stat(volumeId, `/${path}`, at)).entry); } catch (e) {
      if (isAbsent(e)) return null;
      throw e;
    }
  };

  /**
   * The entries of `names` (sorted by bytes) in folder `dir` at `at`: one
   * folder listing from just before the first name until past the last.
   * The cursor is exclusive and names order by bytes, so starting after a
   * proper prefix of the first name skips nothing the page needs. A listing
   * that has to step over many entries the page does not name (files only
   * in the volume) stops, and the names left are asked by stat. Returns
   * the names still to stat.
   */
  const rangeOf = async (at: string, dir: string, names: string[], out: Map<string, VolEntry>): Promise<string[]> => {
    const want = new Set(names);
    const last = names[names.length - 1]!;
    let cursor: string | undefined = names[0]!.slice(0, -1) || undefined;
    let budget = names.length * 4 + 2 * LOOKUP_PAGE;
    for (;;) {
      let r;
      try {
        r = await files.list(volumeId, { path: `/${dir}`, at, limit: LOOKUP_PAGE, cursor });
      } catch (e) {
        if (isAbsent(e)) return [];
        throw e;
      }
      let past = false;
      for (const e of r.entries) {
        const name = baseName(rel(e.path));
        const p = dir ? `${dir}/${name}` : name;
        if (want.delete(name)) out.set(p, entryOf(p, e));
        if (byteCmp(name, last) > 0) past = true;
      }
      budget -= r.entries.length;
      if (!want.size || past || !r.next_cursor) return [];
      if (budget <= 0) return [...want];
      cursor = r.next_cursor;
    }
  };

  const side: VolumeSide = {
    streams: true,
    fingerprints: true,
    async head() {
      await check();
      return (await files.head(volumeId)) ?? EMPTY_HEAD;
    },
    async lookup(at, paths) {
      const out = new Map<string, VolEntry>();
      if (at === EMPTY_HEAD || !paths.length) return out;
      if (!STAMP_RE.test(at)) throw new SourceError(409, 'volume_changed', 'the point the sync started from is not a shared-volume stamp');
      // Every name to resolve (the paths and the folders above them), by folder.
      const byDir = new Map<string, Set<string>>();
      for (const p of paths) {
        const segs = p.split('/');
        for (let i = 0; i < segs.length; i++) {
          const d = segs.slice(0, i).join('/');
          let s = byDir.get(d);
          if (!s) byDir.set(d, s = new Set());
          s.add(segs[i]!);
        }
      }
      // Shallow folders first: a folder that is absent or not a folder has nothing under it.
      const depth = (d: string) => (d ? d.split('/').length : 0);
      const levels = new Map<number, string[]>();
      for (const d of byDir.keys()) { const k = depth(d); levels.set(k, [...(levels.get(k) ?? []), d]); }
      for (const k of [...levels.keys()].sort((a, b) => a - b)) {
        const dirs = levels.get(k)!.filter((d) => d === '' || out.get(d)?.type === 'dir');
        await eachLimited(dirs, width, async (d) => {
          const names = [...byDir.get(d)!].sort(byteCmp);
          const left = names.length <= STAT_MAX_NAMES ? names : await rangeOf(at, d, names, out);
          await eachLimited(left, width, async (n) => {
            const p = d ? `${d}/${n}` : n;
            const e = await statAt(at, p);
            if (e) out.set(p, e);
          });
        });
      }
      return out;
    },
    async list(at, max) {
      const m = await listAt(at, max);
      return [...m].map(([path, e]): VolEntry => entryOf(path, e));
    },
    async changed(from, to, max) {
      if (from === to) return new Set();
      let a: Map<string, SfsEntry>;
      let b: Map<string, SfsEntry>;
      try {
        a = await listAt(from, max);
        b = await listAt(to, max);
      } catch (e) {
        // history at `from` was collected, it is not a stamp of this volume,
        // or the volume holds more than `max` entries: everything counts as changed
        if ((e instanceof VolConflict && e.code === 'read_point_gone')
          || (e instanceof SourceError && (e.code === 'volume_changed' || e.code === 'source_too_large'))) return null;
        throw e;
      }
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
    async write(baseAt, items, onCommitId) {
      await check();
      // What each path was at `base` when the item does not say: the
      // listing the decisions came from (cached), else a stat as of base.
      const known = listings.get(baseAt);
      const before = async (it: WriteItem): Promise<{ type: string; fp?: string } | null> => {
        if (it.was !== undefined) return it.was === null ? null : { type: 'file', fp: it.was };
        if (baseAt === EMPTY_HEAD) return null;
        if (known) return known.get(it.path) ?? null;
        return statAt(baseAt, it.path);
      };
      let moved = false;
      const written = new Map<string, VolEntry>();
      const failed: Array<{ path: string; error: unknown }> = [];
      const queue = [...items];
      // The first failure stops every worker taking another file, and the
      // write returns only once each has finished the one it holds: nothing
      // keeps writing behind a run that stopped.
      let stop = false;
      const runs = await Promise.allSettled(Array.from({ length: Math.min(width, queue.length) }, async () => {
        for (let it = queue.shift(); it !== undefined && !moved && !stop; it = queue.shift()) {
          try {
            await one(it);
          } catch (e) {
            stop = true;
            throw e;
          }
        }
      }));
      const bad = runs.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (bad) throw bad.reason;
      async function one(it: WriteItem): Promise<void> {
          const was = await before(it);
          if (was && was.type !== 'file') { moved = true; return; }
          let body: ReadableStream<Uint8Array>;
          try {
            body = it.open ? await it.open() : blockStream(it);
          } catch (e) {
            // the bucket's object changed or is gone: that item, not the run
            if (e instanceof SourceError && (e.code === 'source_changed' || e.code === 'source_object_gone')) { failed.push({ path: it.path, error: e }); return; }
            throw e;
          }
          try {
            const r = await files.put(volumeId, `/${it.path}`, body, {
              if: was ? was.fp : 'absent', mtimeMs: it.mtime, mkdirs: true, size: it.size,
            });
            written.set(it.path, entryOf(it.path, r.entry));
          } catch (e) {
            // The source failed the stream mid-put: with `size` declared,
            // metad refused the short body and published nothing.
            if (it.failure) { failed.push({ path: it.path, error: it.failure }); return; }
            if (isMoved(e)) { moved = true; return; }
            throw e;
          }
      }
      if (moved) return 'head_moved';
      if (!written.size) return { commitId: baseAt, files: written, failed };
      const stamp = await files.head(volumeId);
      if (!stamp) throw new SourceError(502, 'unavailable', 'the volume has no head after a write');
      await onCommitId(stamp, written);
      return { commitId: stamp, files: written, failed };
    },
  };
  return side;
}

/** A block item's bytes as one stream (an item built for a block side). */
function blockStream(it: WriteItem): ReadableStream<Uint8Array> {
  let k = 0;
  const n = it.blocks?.length ?? 0;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (k >= n) { ctl.close(); return; }
      ctl.enqueue(await it.block!(k++));
    },
  });
}
