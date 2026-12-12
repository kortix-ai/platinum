// blockPass: one pass of a shared volume's tree onto a block head (the move
// to block, rollbackDrive), against fake sides: what it removes and makes,
// the files it writes (blocks, mode, mtime, batches), what a block volume
// cannot take, and a later pass that rewrites only what changed. classFor:
// the block size class a conversion picks.
import { describe, expect, test } from 'bun:test';
import { blockPass, type BlockSides } from './driveToShared';
import { classFor } from './grow';
import type { SfsEntry } from './sharedfsFiles';
import type { VolEntry, WriteItem } from './source/volumeSide';

const MIB = 1024 * 1024;
const sha = (b: Uint8Array) => new Bun.CryptoHasher('sha256').update(b).digest('hex');
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

type SFile = { path: string; type: 'file' | 'dir' | 'symlink'; body?: Uint8Array; mtime?: number; mode?: number; ino?: number; fp?: string; target?: string };

/** A shared side holding `tree` and a block side that keeps what is written to it, by commit. */
function fakes(tree: SFile[], block: VolEntry[] = []) {
  let ino = 100;
  const shared = new Map(tree.map((e) => {
    const id = e.ino ?? ino++;
    return [e.path, { ...e, ino: id, fp: e.fp ?? `${id}.1` }] as const;
  }));
  const writes: WriteItem[][] = [];
  const ops: any[][] = [];
  const reads: Array<{ path: string; off?: number }> = [];
  let blockTree = new Map(block.map((e) => [e.path, e]));
  let n = 0;
  let moved = false;
  const head = () => `vc_${n}`;
  const sides: BlockSides = {
    files: {
      async list() {
        const entries: SfsEntry[] = [...shared.values()].map((e) => ({
          path: `/${e.path}`, type: e.type, size: e.body?.byteLength ?? 0, mtime: e.mtime ?? 1000,
          mode: e.mode ?? (e.type === 'dir' ? 0o40755 : 0o100644), ino: e.ino, ver: 1, fp: e.fp, ...(e.target ? { symlink_target: e.target } : {}),
        }));
        return { stamp: 'a'.repeat(20), entries, next_cursor: null };
      },
      async read(_v, path, q = {}) {
        const e = shared.get(path.replace(/^\//, ''))!;
        reads.push({ path: e.path, off: q.off });
        const b = e.body!;
        return new Response(q.off !== undefined ? b.subarray(q.off, q.off + (q.len ?? b.byteLength)) : b);
      },
    },
    block: {
      async list() { return [...blockTree.values()]; },
      async write(base, items) {
        if (moved || base !== head()) return 'head_moved';
        // As the gateway does: ask for every block (the fake store holds none).
        for (const it of items) for (let k = 0; k < it.blocks!.length; k++) expect(sha(await it.block!(k))).toBe(it.blocks![k]!);
        writes.push(items);
        for (const it of items) blockTree.set(it.path, { path: it.path, type: 'file', size: it.size, mtime: it.mtime, mode: 0o100000 | it.mode! });
        n++;
        return { commitId: head() };
      },
    },
    async mutate(o) {
      ops.push(o);
      for (const x of o) {
        if (x.op === 'remove') blockTree = new Map([...blockTree].filter(([p]) => p !== x.path && !p.startsWith(`${x.path}/`)));
        if (x.op === 'mkdirs') blockTree.set(x.path, { path: x.path, type: 'dir', size: 0, mtime: 1, mode: 0o40755 });
      }
      n++;
      return head();
    },
  };
  return { sides, shared, writes, ops, reads, head, moveHead: () => { moved = true; } };
}

const never = () => false;

describe('blockPass', () => {
  test('a new block history gets every file with its blocks, mode and mtime; links and attributes are restored after children', async () => {
    const big = bytes(9 * MIB + 5, 1); // past the held size: its blocks are read again by range
    const f = fakes([
      { path: 'a', type: 'dir', mode: 0o40700 },
      { path: 'a/run.sh', type: 'file', body: bytes(3 * MIB + 1, 2), mode: 0o100755, mtime: 1_700_000_000_123 },
      { path: 'big.bin', type: 'file', body: big },
      { path: 'empty', type: 'file', body: new Uint8Array(0), mode: 0o100000 },
      { path: 'a/link', type: 'symlink', target: 'run.sh' },
    ]);
    const s = await blockPass('vol_x', f.sides, f.head(), 'a'.repeat(20), never, 4);
    expect(f.ops).toEqual([[{ op: 'mkdirs', path: 'a' }], [
      { op: 'restore_symlink', path: 'a/link', target: 'run.sh', mtime: 1000 },
      { op: 'restore_attrs', path: 'empty', mode: 0, mtime: 1000 },
      { op: 'restore_attrs', path: 'a', mode: 0o700, mtime: 1000 },
    ]]);
    expect(f.writes).toHaveLength(1);
    const items = new Map(f.writes[0]!.map((i) => [i.path, i]));
    expect([...items.keys()].sort()).toEqual(['a/run.sh', 'big.bin', 'empty']);
    const run = items.get('a/run.sh')!;
    expect([run.size, run.mode, run.mtime, run.blocks!.length]).toEqual([3 * MIB + 1, 0o755, 1_700_000_000_123, 4]);
    expect(run.blocks![0]).toBe(sha(f.shared.get('a/run.sh')!.body!.subarray(0, MIB)));
    expect(items.get('empty')!.blocks).toEqual([]);
    expect(items.get('big.bin')!.blocks).toHaveLength(10);
    expect(f.reads.filter((r) => r.path === 'big.bin' && r.off !== undefined)).toHaveLength(10);
    expect(s.links).toBe(1);
    expect(items.get('empty')!.mode).toBe(0);
    expect(s.head).toBe(f.head());
    expect(s.fps.size).toBe(3);
  });

  test('replaces a changed symlink and removes stale links before restoring the parent', async () => {
    const f = fakes([
      { path: 'a', type: 'dir' },
      { path: 'a/link', type: 'symlink', target: '../new' },
    ], [
      { path: 'a', type: 'dir', size: 0, mtime: 1000, mode: 0o755 },
      { path: 'a/link', type: 'symlink', target: '../old', size: 6, mtime: 1000 },
      { path: 'a/stale', type: 'symlink', target: 'old', size: 3, mtime: 1000 },
    ]);
    await blockPass('vol_x', f.sides, f.head(), undefined, never, 2);
    expect(f.ops).toEqual([[{ op: 'remove', path: 'a/stale', recursive: true }], [
      { op: 'restore_symlink', path: 'a/link', target: '../new', mtime: 1000 },
      { op: 'restore_attrs', path: 'a', mode: 0o755, mtime: 1000 },
    ]]);
  });

  test('a hard link introduced on the last pass refuses the move before any writes', async () => {
    const f = fakes([
      { path: 'h1', type: 'file', body: bytes(10, 3), ino: 7, fp: '7.2' },
      { path: 'h2', type: 'file', body: bytes(10, 3), ino: 7, fp: '7.2' },
    ]);
    await expect(blockPass('vol_x', f.sides, f.head(), undefined, never, 2)).rejects.toThrow('hard-linked');
    expect(f.writes).toHaveLength(0);
    expect(f.ops).toHaveLength(0);
  });

  test('a later pass writes only what changed since the last one read it, and removes what the shared side removed', async () => {
    const f = fakes([
      { path: 'keep', type: 'file', body: bytes(100, 1) },
      { path: 'same-size', type: 'file', body: bytes(100, 2), mtime: 5000 },
      { path: 'gone', type: 'file', body: bytes(100, 3) },
    ]);
    const first = await blockPass('vol_x', f.sides, f.head(), undefined, never, 4);
    expect(f.writes[0]).toHaveLength(3);
    // Rewritten with the same size and time (only its fingerprint shows it), one removed.
    f.shared.set('same-size', { ...f.shared.get('same-size')!, body: bytes(100, 9), fp: 'new.2' });
    f.shared.delete('gone');
    const prev = first.fps;
    const second = await blockPass('vol_x', f.sides, first.head, undefined, (p, fp) => prev.get(p) !== fp, 4);
    expect(f.ops.at(-1)).toEqual([{ op: 'remove', path: 'gone', recursive: true }]);
    expect(f.writes[1]!.map((i) => i.path)).toEqual(['same-size']);
    expect(second.files).toBe(1);
    // Nothing changed: a third pass writes nothing.
    const third = await blockPass('vol_x', f.sides, second.head, undefined, (p, fp) => second.fps.get(p) !== fp, 4);
    expect([third.files, third.removed, f.writes.length]).toEqual([0, 0, 2]);
  });

  test('first pass replaces a same-size, old-mtime file by pinned names and fetches only the missing block', async () => {
    const body = new Uint8Array(9 * MIB + 3).fill(7);
    body[4 * MIB] = 33;
    const f = fakes([{ path: 'old', type: 'file', body, mtime: 10 }],
      [{ path: 'old', type: 'file', size: body.length, mode: 0o100644, mtime: 10 }]);
    const at = 'a'.repeat(20);
    const entry = (await f.sides.files.list('vol_x', { path: '/' })).entries[0]!;
    const blocks = Array.from({ length: 10 }, (_, k) => sha(body.subarray(k * MIB, (k + 1) * MIB)));
    f.sides.manifest = async (_, path, stamp) => {
      expect([path, stamp]).toEqual(['/old', at]);
      return { entry, blocks, block_size: MIB };
    };
    f.sides.block.write = async (_, items) => {
      expect(items[0]!.blocks).toEqual(blocks);
      expect(sha(await items[0]!.block!(4))).toBe(blocks[4]!);
      return { commitId: 'vc_changed' };
    };
    const pass = await blockPass('vol_x', f.sides, f.head(), at, null, 4);
    expect(pass.head).toBe('vc_changed');
    expect(f.reads).toEqual([{ path: 'old', off: 4 * MIB }]);
  });

  test('many files go in batches of at most 500, each on the head the last one made', async () => {
    const f = fakes(Array.from({ length: 1200 }, (_, i) => ({ path: `f${String(i).padStart(4, '0')}`, type: 'file' as const, body: bytes(1, i) })));
    const s = await blockPass('vol_x', f.sides, f.head(), undefined, never, 8);
    expect(f.writes.map((w) => w.length)).toEqual([500, 500, 200]);
    expect(s.head).toBe('vc_3');
  });

  test('a block head that moved under the pass stops it', async () => {
    const f = fakes([{ path: 'x', type: 'file', body: bytes(5, 1) }]);
    f.moveHead();
    await expect(blockPass('vol_x', f.sides, f.head(), undefined, never, 2)).rejects.toThrow('block head moved');
  });

  test('a lost lease stops the pass before it writes', async () => {
    const f = fakes([{ path: 'x', type: 'file', body: bytes(5, 1) }]);
    const guard = { check() { throw new Error('lease lost'); } };
    await expect(blockPass('vol_x', f.sides, f.head(), undefined, never, 2, guard)).rejects.toThrow('lease lost');
    expect(f.writes).toHaveLength(0);
  });
});

describe('classFor', () => {
  const GIB = 1024 ** 3;
  test('the first class a mount would not grow out of at once, from the new-volume class up', () => {
    expect(classFor(0, 0, 10, 1024)).toBe(10);
    expect(classFor(4 * GIB, 10, 10, 1024)).toBe(10);
    expect(classFor(6 * GIB, 10, 10, 1024)).toBe(50);
    expect(classFor(60 * GIB, 10, 10, 1024)).toBe(250);
    // Many small files: inodes, not bytes, pick it (16 KiB of image per inode).
    expect(classFor(1, 400_000, 10, 1024)).toBe(50);
  });
  test('past half of every class: the ceiling while it is below 90% full, else too large', () => {
    expect(classFor(600 * GIB, 10, 10, 1024)).toBe(1024);
    expect(classFor(950 * GIB, 10, 10, 1024)).toBeNull();
  });
});
