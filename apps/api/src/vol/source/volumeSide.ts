// The volume side of a sync, behind one interface so the mover does not
// care where the bytes go. v1 is the control plane's own file API to the
// volume's gateway host (vol/files.ts): listing and diff on one commit's
// index, reads streamed from one commit, and writes as ONE upload-plan
// commit per batch that must land with the listed commit as its parent
// (baseId), so nothing the decisions did not see can be overwritten.

import { VolConflict, commitById, type CommitRecord, type VolumeRecord } from '../commits';
import { commitUpload, diffCommits, listFiles, planUpload, putUploadBlock, readFile, uploadCommitId } from '../files';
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
  mode?: number; target?: string;
};

export type WriteItem = {
  path: string; size: number; mtime: number; blocks: string[];
  /** Block k's bytes (1 MiB blocks), fetched again when not held. */
  block: (k: number) => Promise<Uint8Array>;
};

export interface VolumeSide {
  /** The commit the head names now. */
  head(): Promise<string>;
  /** Every entry at `at` (relative paths), refused past `max` entries. */
  list(at: string, max: number): Promise<VolEntry[]>;
  /** Paths that differ between two commits, or null past `max` changes. */
  changed(from: string, to: string, max: number): Promise<Set<string> | null>;
  /** One file's bytes at a commit. */
  read(at: string, path: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Write `items` as one commit whose parent is `base`. 'head_moved' when
   * the head is no longer `base` (nothing written). `onCommitId` runs with the
   * commit's id before it can land, so a restart can tell whether it did.
   */
  write(base: string, items: WriteItem[], onCommitId: (commitId: string) => Promise<void>): Promise<{ commitId: string } | 'head_moved'>;
  /** True when the commit exists on this volume (a restarted run's pending batch). */
  landed(commitId: string): Promise<boolean>;
}

const isHeadMoved = (e: unknown) => e instanceof VolConflict && e.code === 'head_moved';
const BLOCK = 1_048_576;
/** Blocks sent to the gateway at once for one batch. */
const BLOCK_CONCURRENCY = 4;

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
  return {
    async head() {
      const v = await load();
      if (!v.headCommitId) throw new SourceError(503, 'unavailable', 'the volume has no head yet');
      return v.headCommitId;
    },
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
            ...(e.mode !== undefined ? { mode: Number(e.mode) } : {}), ...(typeof e.symlink_target === 'string' ? { target: e.symlink_target } : {}),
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
      const plan = { overwrite: true, dirs: [], removes: [], files: items.map((i) => ({ path: `/${i.path}`, size: i.size, mtime: i.mtime, mode: 0o644, blocks: i.blocks })) };
      const release = await assertPlanFits(vol, plan);
      try {
        let r: Awaited<ReturnType<typeof planUpload>>;
        try { r = await planUpload(vol, plan, { baseId: base }); } catch (e) { if (isHeadMoved(e)) return 'head_moved'; throw e; }
        const where = new Map<string, [WriteItem, number]>();
        items.forEach((it) => it.blocks.forEach((sha, k) => { if (!where.has(sha)) where.set(sha, [it, k]); }));
        const queue = [...r.missing];
        await Promise.all(Array.from({ length: BLOCK_CONCURRENCY }, async () => {
          for (let sha = queue.shift(); sha !== undefined; sha = queue.shift()) {
            const hit = where.get(sha);
            if (!hit) throw new SourceError(502, 'unavailable', 'the gateway asked for a block the batch does not hold');
            const bytes = await hit[0].block(hit[1]);
            if (bytes.byteLength > BLOCK) throw new SourceError(502, 'unavailable', 'a block is larger than 1 MiB');
            await putUploadBlock(vol, r.upload_id, sha, bytes);
          }
        }));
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
}
