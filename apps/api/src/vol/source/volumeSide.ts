// The volume side of a sync, behind one interface so the mover does not
// care where the bytes go. v1 is the control plane's own file API to the
// volume's gateway host (vol/files.ts): listing and diff on one commit's
// index, reads streamed from one commit, and writes as ONE upload-plan
// commit per batch that must land with the listed commit as its parent
// (baseId), so nothing the decisions did not see can be overwritten.

import { VolConflict, commitById, type CommitRecord, type VolumeRecord } from '../commits';
import { cancelUpload, commitUpload, diffCommits, listFiles, planUpload, putUploadBlock, readFile, uploadCommitId } from '../files';
import { withVolumeWriteSlot } from '../writeSlots';
import { assertPlanFits } from '../folderUsage';
import { db } from '../../db/client';
import { volumes } from '../../db/schema';
import { eq } from 'drizzle-orm';
import type { Author } from '../service';
import { SourceError } from './providers';

export type VolEntry = {
  path: string; type: string; size: number; mtime: number;
  /** Permission bits and link target, where the side lists them (a block volume's index does). */
  mode?: number; nlink?: number; target?: string;
  /** The content fingerprint, where the side keeps one (a shared volume: "<ino>.<ver>"). */
  fp?: string;
};

/**
 * One file to write. A block side (`streams` unset) takes its 1 MiB block
 * hashes and reads the blocks it lacks; a streaming side (`streams`) opens
 * the bytes once and writes them as they arrive.
 */
export type WriteItem = {
  path: string; size: number; mtime: number;
  /** Permission bits for a block side (0o644 when absent: a bucket object has none). */
  mode?: number;
  blocks?: string[];
  /** Block k's bytes (1 MiB blocks), fetched again when not held. */
  block?: (k: number) => Promise<Uint8Array>;
  /** The bytes, once, exactly `size` of them (the stream errors otherwise). */
  open?: () => Promise<ReadableStream<Uint8Array>>;
  /**
   * What the path held when the run decided to write it: the file's
   * fingerprint, or null for nothing. A streaming side writes only while
   * that is still true. Undefined: the side looks it up at `base`.
   */
  was?: string | null;
  /** Set by the item's own stream when the source failed it (not the volume). */
  failure?: unknown;
};

/** What one write did: the commit (or stamp), each file as written, and the items the source failed. */
export type WriteDone = { commitId: string; files?: Map<string, VolEntry>; failed?: Array<{ path: string; error: unknown }> };

export interface VolumeSide {
  /** write() takes items with open() (streamed once), not blocks. */
  readonly streams?: boolean;
  /** Entries carry `fp`, and a record's fingerprint decides "changed in the volume" exactly. */
  readonly fingerprints?: boolean;
  /** The commit the head names now. */
  head(): Promise<string>;
  /** Every entry at `at` (relative paths), refused past `max` entries. */
  list(at: string, max: number): Promise<VolEntry[]>;
  /**
   * The entries at `at` of `paths` and of every folder above them (relative
   * paths); a path with nothing there has no key. One page of an import asks
   * this, so its cost follows the page, not the volume.
   */
  lookup(at: string, paths: string[]): Promise<Map<string, VolEntry>>;
  /** Paths that differ between two commits, or null past `max` changes. */
  changed(from: string, to: string, max: number): Promise<Set<string> | null>;
  /** One file's bytes at a commit. */
  read(at: string, path: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Write `items` as one commit whose parent is `base`. 'head_moved' when
   * the head is no longer `base` (nothing written). `onCommitId` runs with the
   * commit's id before it can land, so a restart can tell whether it did.
   */
  write(base: string, items: WriteItem[], onCommitId: (commitId: string, files?: Map<string, VolEntry>) => Promise<void>): Promise<WriteDone | 'head_moved'>;
  /** True when the commit exists on this volume (a restarted run's pending batch). */
  landed(commitId: string): Promise<boolean>;
}

const isHeadMoved = (e: unknown) => e instanceof VolConflict && e.code === 'head_moved';
const BLOCK = 1_048_576;
/** Blocks sent to the gateway at once for one batch. */
const BLOCK_CONCURRENCY = 4;

/** A block volume's lookups list its whole index once per commit, so it keeps v1's bound on entries. */
export const BLOCK_LOOKUP_MAX_ENTRIES = 50_000;

/** `lookup` answered from whole listings (kept for the last two commits). */
export function lookupFromListings(list: (at: string, max: number) => Promise<VolEntry[]>, max = BLOCK_LOOKUP_MAX_ENTRIES) {
  const kept = new Map<string, Map<string, VolEntry>>();
  return async (at: string, paths: string[]): Promise<Map<string, VolEntry>> => {
    let m = kept.get(at);
    if (!m) {
      m = new Map((await list(at, max)).map((e) => [e.path, e] as const));
      kept.set(at, m);
      while (kept.size > 2) kept.delete(kept.keys().next().value!);
    }
    const out = new Map<string, VolEntry>();
    for (const p of paths) {
      const segs = p.split('/');
      for (let i = 1; i <= segs.length; i++) {
        const q = segs.slice(0, i).join('/');
        const e = m.get(q);
        if (e) out.set(q, e);
      }
    }
    return out;
  };
}

export function gatewayVolumeSide(volumeId: string, orgId: string, author: Author): VolumeSide {
  const load = async (): Promise<VolumeRecord> => {
    const [v] = await db.select().from(volumes).where(eq(volumes.id, volumeId)).limit(1);
    if (!v || v.deletedAt || v.orgId !== orgId) throw new SourceError(404, 'volume_not_found', 'the volume was deleted');
    return v;
  };
  const commit = async (vol: VolumeRecord, id: string): Promise<CommitRecord> => {
    const c = await commitById(id);
    if (!c || c.volumeId !== vol.id) throw new SourceError(409, 'volume_changed', 'the commit the sync started from is gone');
    return c;
  };
  const side: VolumeSide = {
    async head() {
      const v = await load();
      if (!v.headCommitId) throw new SourceError(503, 'unavailable', 'the volume has no head yet');
      return v.headCommitId;
    },
    lookup: (at, paths) => lookup(at, paths),
    async list(at, max) {
      const vol = await load();
      const c = await commit(vol, at);
      const out: VolEntry[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await listFiles(vol, c, { path: '', recursive: true, limit: 10_000, cursor });
        for (const e of page.entries as any[]) {
          out.push({
            path: String(e.path).replace(/^\//, ''), type: e.type, size: Number(e.size), mtime: Number(e.mtime),
            ...(e.nlink !== undefined ? { nlink: Number(e.nlink) } : {}), ...(e.mode !== undefined ? { mode: Number(e.mode) } : {}), ...(typeof e.symlink_target === 'string' ? { target: e.symlink_target } : {}),
          });
        }
        if (out.length > max) throw new SourceError(413, 'source_too_large', `the volume holds more than ${max} files and folders; a sync handles at most that many`);
        if (!page.next_cursor) return out;
        cursor = page.next_cursor;
      }
    },
    async changed(from, to, max) {
      if (from === to) return new Set();
      const vol = await load();
      const [a, b] = [await commitById(from), await commit(vol, to)];
      // The commit both sides agreed at was reaped: everything counts as changed.
      if (!a || a.volumeId !== vol.id) return null;
      const out = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const page = await diffCommits(vol, a, b, { path: '', limit: 10_000, cursor });
        for (const ch of page.changes) {
          out.add(ch.path.replace(/^\//, ''));
          if (ch.old_path) out.add(ch.old_path.replace(/^\//, ''));
        }
        if (out.size > max) return null;
        if (!page.next_cursor) return out;
        cursor = page.next_cursor;
      }
    },
    async read(at, path) {
      const vol = await load();
      const res = await readFile(vol, await commit(vol, at), path, undefined);
      if (!res.body) throw new SourceError(502, 'unavailable', 'the volume sent no body');
      return res.body;
    },
    async landed(commitId) {
      const c = await commitById(commitId);
      return !!c && c.volumeId === volumeId;
    },
    async write(base, items, onCommitId) {
      const vol = await load();
      if (vol.headCommitId !== base) return 'head_moved';
      const plan = { overwrite: true, dirs: [], removes: [], files: items.map((i) => ({ path: `/${i.path}`, size: i.size, mtime: i.mtime, mode: i.mode ?? 0o644, modeSet: i.mode !== undefined, blocks: i.blocks! })) };
      const release = await assertPlanFits(vol, plan);
      try {
        let r: Awaited<ReturnType<typeof planUpload>>;
        try { r = await planUpload(vol, plan, { baseId: base }); } catch (e) { if (isHeadMoved(e)) return 'head_moved'; throw e; }
        const where = new Map<string, [WriteItem, number]>();
        items.forEach((it) => it.blocks!.forEach((sha, k) => { if (!where.has(sha)) where.set(sha, [it, k]); }));
        const queue = [...r.missing];
        const stage = async () => {
          for (let sha = queue.shift(); sha !== undefined; sha = queue.shift()) {
            const hit = where.get(sha);
            if (!hit) throw new SourceError(502, 'unavailable', 'the gateway asked for a block the batch does not hold');
            const bytes = await hit[0].block!(hit[1]);
            if (bytes.byteLength > BLOCK) throw new SourceError(502, 'unavailable', 'a block is larger than 1 MiB');
            await putUploadBlock(vol, r.upload_id, sha, bytes);
          }
        };
        const staged = await Promise.allSettled(Array.from({ length: BLOCK_CONCURRENCY }, () => stage().catch((err) => {
          queue.length = 0;
          throw err;
        })));
        const failure = staged.find((r) => r.status === 'rejected');
        if (failure?.status === 'rejected') {
          // No commit attempted. Retire the upload and its reservation
          // before the caller can replan with corrected block lengths.
          await cancelUpload(vol, r.upload_id).catch(() => {});
          throw failure.reason;
        }
        const commitId = await uploadCommitId(vol, r.upload_id);
        if (commitId) await onCommitId(commitId);
        try {
          const done = await withVolumeWriteSlot(vol.id, () => commitUpload(vol, author, r.upload_id, { baseId: base }));
          return { commitId: done.commit_id };
        } catch (e) {
          if (isHeadMoved(e)) return 'head_moved';
          throw e;
        }
      } finally {
        release();
      }
    },
  };
  const lookup = lookupFromListings((at, max) => side.list(at, max));
  return side;
}
