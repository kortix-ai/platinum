// The shared-volume side of a sync over an in-memory file API that keeps
// every state by stamp, as metad's history does: the same mover, rules and
// records as a block volume, with stamps for commits and fingerprints for
// the diff.
import { describe, expect, test } from 'bun:test';
import { runExport, runImport, type MoverDeps, type Progress } from './mover';
import { MemBucket, MemRecords } from './testDoubles';
import { EMPTY_HEAD, sharedfsVolumeSide } from './sharedfsSide';
import { VolConflict } from '../volConflict';
import type { SfsEntry, SfsFiles } from '../sharedfsFiles';

type F = { bytes: Uint8Array; mtime: number; ino: number; ver: number };
const enc = (s: string) => new TextEncoder().encode(s);
const stampOf = (n: number) => n.toString(16).padStart(20, '0');

/** A shared volume's file API in memory: every write makes a new stamp; old stamps stay readable. */
class MemSfs implements SfsFiles {
  states: Map<string, F>[] = [];
  nextIno = 100;
  puts = 0;
  /** Runs right before the next put is checked (another writer). */
  interfere: (() => void) | null = null;
  /** Runs right after the next put lands (another writer, before the run reads the head). */
  afterPut: (() => void) | null = null;
  /** Many files in one new state (a volume that already holds them). */
  seed(paths: string[], body = 'v') {
    const m = new Map(this.cur());
    for (const p of paths) m.set(p, { bytes: enc(body), mtime: 1, ino: this.nextIno++, ver: 1 });
    this.commit(m);
  }

  private cur(): Map<string, F> { return this.states.length ? this.states[this.states.length - 1]! : new Map(); }
  private at(at?: string): Map<string, F> {
    if (!at) return this.cur();
    const s = this.states[parseInt(at, 16) - 1];
    if (!s) throw new VolConflict(409, 'read_point_gone', 'no such stamp');
    return s;
  }
  /** Keep only the last N states (older stamps read as collected history), to bound a large test's memory. */
  keep = Infinity;
  private commit(m: Map<string, F>) {
    this.states.push(m);
    const drop = this.states.length - 1 - this.keep;
    if (drop >= 0) (this.states as any)[drop] = undefined;
  }
  /** A sandbox edits a file (a new version, or a new file). */
  edit(path: string, body: string, mtime = Date.now()) {
    const m = new Map(this.cur());
    const old = m.get(path);
    m.set(path, { bytes: enc(body), mtime, ino: old?.ino ?? this.nextIno++, ver: (old?.ver ?? 0) + 1 });
    this.commit(m);
  }
  text(path: string) { const f = this.cur().get(path); return f ? new TextDecoder().decode(f.bytes) : undefined; }
  file(path: string) { return this.cur().get(path); }

  private entries(m: Map<string, F>): SfsEntry[] {
    const out: SfsEntry[] = [];
    const dirs = new Set<string>();
    for (const [p, f] of m) {
      const segs = p.split('/');
      for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
      out.push({ path: `/${p}`, type: 'file', size: f.bytes.byteLength, mtime: f.mtime, mode: 0o644, ino: f.ino, ver: f.ver, fp: `${f.ino}.${f.ver}` });
    }
    for (const d of dirs) out.push({ path: `/${d}`, type: 'dir', size: 0, mtime: 0, mode: 0o755, ino: 1, ver: 0, fp: '1.0' });
    return out;
  }
  async head() { return this.states.length ? stampOf(this.states.length) : null; }
  lists: Array<{ path: string; recursive: boolean; n: number }> = [];
  stats = 0;
  async list(_vol: string, q: { path: string; at?: string; recursive?: boolean; max?: number; limit?: number; cursor?: string }) {
    const all = this.entries(this.at(q.at));
    if (q.recursive) {
      if (q.max !== undefined && all.length > q.max) throw new VolConflict(413, 'too_many_entries', 'too many');
      this.lists.push({ path: q.path, recursive: true, n: all.length });
      return { stamp: q.at ?? await this.head(), entries: all, next_cursor: null };
    }
    // one folder, its names in byte order, after the cursor (exclusive), `limit` at a time: as metad answers
    const dir = q.path === '/' ? '' : q.path;
    if (dir && !all.some((e) => e.path === dir && e.type === 'dir')) {
      throw all.some((e) => e.path === dir) ? new VolConflict(409, 'not_a_directory', 'not a folder') : new VolConflict(404, 'path_not_found', 'not found');
    }
    const kids = all.filter((e) => e.path.startsWith(`${dir}/`) && !e.path.slice(dir.length + 1).includes('/'))
      .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
      .filter((e) => q.cursor === undefined || Buffer.compare(Buffer.from(e.path.slice(dir.length + 1)), Buffer.from(q.cursor)) > 0);
    const page = kids.slice(0, q.limit ?? 1000);
    this.lists.push({ path: q.path, recursive: false, n: page.length });
    return { stamp: q.at ?? await this.head(), entries: page, next_cursor: kids.length > page.length ? page.at(-1)!.path.slice(dir.length + 1) : null };
  }
  async stat(_vol: string, path: string, at?: string) {
    this.stats++;
    const e = this.entries(this.at(at)).find((x) => x.path === path);
    if (!e) throw new VolConflict(404, 'path_not_found', 'not found');
    return { stamp: at ?? null, entry: e };
  }
  async read(_vol: string, path: string, q: { at?: string } = {}) {
    const f = this.at(q.at).get(path.slice(1));
    if (!f) throw new VolConflict(404, 'path_not_found', 'not found');
    return new Response(f.bytes);
  }
  async put(_vol: string, path: string, body: ReadableStream<Uint8Array> | Uint8Array, o: { if?: string; mtimeMs?: number; size?: number } = {}) {
    if (this.interfere) { const f = this.interfere; this.interfere = null; f(); }
    const p = path.slice(1);
    const cur = this.cur().get(p);
    if (o.if === 'absent' && cur) throw new VolConflict(412, 'precondition_failed', 'exists');
    if (o.if && o.if !== 'absent' && (!cur || `${cur.ino}.${cur.ver}` !== o.if)) throw new VolConflict(412, 'precondition_failed', 'changed');
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
    if (o.size !== undefined && bytes.byteLength !== o.size) throw new Error('size mismatch');
    const m = new Map(this.cur());
    // a write replaces the file (temporary name renamed over it): a new inode
    const f = { bytes, mtime: o.mtimeMs ?? Date.now(), ino: this.nextIno++, ver: 1 };
    m.set(p, f);
    this.commit(m);
    this.puts++;
    if (this.afterPut) { const g = this.afterPut; this.afterPut = null; g(); }
    return { entry: this.entries(m).find((x) => x.path === path)!, stamp: await this.head() };
  }
  async mkdir(): Promise<never> { throw new Error('unused'); }
  async symlink(): Promise<never> { throw new Error('unused'); }
  async move(): Promise<never> { throw new Error('unused'); }
  async setattr(): Promise<never> { throw new Error('unused'); }
  async remove(): Promise<never> { throw new Error('unused'); }
}

function rig(prefix = 'data/') {
  const bucket = new MemBucket();
  const sfs = new MemSfs();
  const volume = sharedfsVolumeSide('vol_test', async () => {}, sfs);
  const records = new MemRecords();
  const total: Required<Omit<Progress, 'checkpoint' | 'summary'>> = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
  const deps: MoverDeps = {
    bucket, volume, records, prefix,
    progress: async (p) => {
      for (const k of ['copied', 'copiedBytes', 'unchanged', 'skipped', 'conflicts', 'failed'] as const) total[k] += p[k] ?? 0;
      total.problems.push(...(p.problems ?? []));
    },
  };
  const reset = () => { for (const k of ['copied', 'copiedBytes', 'unchanged', 'skipped', 'conflicts', 'failed'] as const) total[k] = 0; total.problems = []; };
  // a fresh side per run, as the service makes one per run
  const fresh = () => ({ ...deps, volume: sharedfsVolumeSide('vol_test', async () => {}, sfs) });
  return { bucket, sfs, records, deps, total, reset, fresh, volume };
}

describe('sharedfs import', () => {
  test('a volume metad never saw imports as files with the object time as mtime; a second run copies nothing', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'alpha');
    r.bucket.set('data/dir/b.txt', 'bravo');
    expect(await r.volume.head()).toBe(EMPTY_HEAD);
    await runImport(r.deps);
    expect(r.sfs.text('a.txt')).toBe('alpha');
    expect(r.sfs.text('dir/b.txt')).toBe('bravo');
    expect(r.sfs.file('a.txt')!.mtime).toBe(r.bucket.objects.get('data/a.txt')!.lastModified.getTime());
    expect(r.total.copied).toBe(2);
    expect(r.records.watermark).toBe((await r.sfs.head())!);
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.puts).toBe(2);
    expect(r.total).toMatchObject({ copied: 0, unchanged: 2, conflicts: 0 });
  });

  test('a bucket change replaces a file left alone; a file edited in a sandbox is never overwritten', async () => {
    const r = rig();
    r.bucket.set('data/keep.txt', 'v1');
    r.bucket.set('data/mine.txt', 'v1');
    r.bucket.set('data/both.txt', 'v1');
    await runImport(r.deps);
    r.bucket.set('data/keep.txt', 'v2-bucket');
    r.sfs.edit('mine.txt', 'v2-volume');
    r.bucket.set('data/both.txt', 'v2-bucket');
    r.sfs.edit('both.txt', 'v2-volume');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('keep.txt')).toBe('v2-bucket');
    expect(r.sfs.text('mine.txt')).toBe('v2-volume');
    expect(r.sfs.text('both.txt')).toBe('v2-volume');
    expect(r.total).toMatchObject({ copied: 1, conflicts: 1 });
  });

  test('an edit that puts size and mtime back is still seen (the fingerprint)', async () => {
    const r = rig();
    r.bucket.set('data/same.txt', 'aaaa');
    await runImport(r.deps);
    const before = r.sfs.file('same.txt')!;
    r.sfs.edit('same.txt', 'bbbb', before.mtime);
    expect(r.sfs.file('same.txt')!.mtime).toBe(before.mtime);
    r.bucket.set('data/same.txt', 'cccc');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('same.txt')).toBe('bbbb');
    expect(r.total.conflicts).toBe(1);
  });

  test('another writer taking a path mid-batch re-plans, and nothing it wrote is overwritten', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'from bucket');
    r.bucket.set('data/b.txt', 'from bucket');
    r.sfs.interfere = () => r.sfs.edit('a.txt', 'from a sandbox');
    await runImport(r.deps);
    expect(r.sfs.text('a.txt')).toBe('from a sandbox');
    expect(r.sfs.text('b.txt')).toBe('from bucket');
    // the re-plan does not report again (mover.ts); the next run names it
    r.reset();
    await runImport(r.fresh());
    expect(r.total).toMatchObject({ copied: 0, unchanged: 1, conflicts: 1 });
    expect(r.total.problems.map((p) => p.path)).toEqual(['/a.txt']);
  });

  test('a restart after the batch landed but before its records were saved finishes it', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'alpha');
    const save = r.records.save.bind(r.records);
    let crashed = false;
    r.records.save = async (rows, opts) => {
      if (!crashed && opts?.watermark) { crashed = true; throw new Error('crash before the records were saved'); }
      return save(rows, opts);
    };
    await expect(runImport(r.deps)).rejects.toThrow('crash');
    expect(r.records.pending?.commitId).toBe((await r.sfs.head())!);
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.puts).toBe(1);
    expect(r.records.pending).toBeNull();
    expect(r.total).toMatchObject({ copied: 0, unchanged: 1, conflicts: 0 });
  });

  test('a crash after the files were written keeps their source Content-Type: the adopted files and a finished pending batch reach the S3 meta sink at their fingerprints', async () => {
    type Meta = Parameters<NonNullable<MoverDeps['meta']>>[0];
    // Files written, nothing recorded (the run died inside the commit callback): the next run adopts them.
    const r = rig();
    r.bucket.set('data/a.png', 'png').contentType = 'image/png';
    r.bucket.set('data/b', 'csv').contentType = 'text/csv';
    const pend = r.records.setPending.bind(r.records);
    let died = false;
    r.records.setPending = async (p) => { if (!died && p) { died = true; throw new Error('died before recording'); } return pend(p); };
    await expect(runImport(r.deps)).rejects.toThrow('died');
    const seen: Meta = [];
    r.reset();
    await runImport({ ...r.fresh(), meta: async (rows) => { seen.push(...rows); } });
    expect(r.total).toMatchObject({ copied: 0, unchanged: 2 });
    const fps = new Map([...(await r.fresh().volume.lookup((await r.sfs.head())!, ['a.png', 'b']))].map(([k, e]) => [k, e.fp]));
    expect(seen.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: 'a.png', fp: fps.get('a.png')!, contentType: 'image/png', contentDisposition: null },
      { path: 'b', fp: fps.get('b')!, contentType: 'text/csv', contentDisposition: null },
    ]);

    // The batch's pending record landed, its records did not: finishing it records the headers too.
    const q = rig();
    q.bucket.set('data/c.json', '{}').contentType = 'application/json';
    const save = q.records.save.bind(q.records);
    let crashed = false;
    q.records.save = async (rows, opts) => {
      if (!crashed && opts?.watermark) { crashed = true; throw new Error('crash before the records were saved'); }
      return save(rows, opts);
    };
    await expect(runImport(q.deps)).rejects.toThrow('crash');
    const seen2: Meta = [];
    await runImport({ ...q.fresh(), meta: async (rows) => { seen2.push(...rows); } });
    expect(seen2.map((m) => [m.path, m.contentType, !!m.fp])).toEqual([['c.json', 'application/json', true]]);
  });
});

describe('sharedfs export', () => {
  test('exports files, then only what changed in the volume; an object changed in the bucket is never overwritten', async () => {
    const r = rig();
    r.sfs.edit('a.txt', 'alpha');
    r.sfs.edit('dir/b.txt', 'bravo');
    await runExport(r.deps);
    expect(r.bucket.text('data/a.txt')).toBe('alpha');
    expect(r.bucket.text('data/dir/b.txt')).toBe('bravo');
    expect(r.total.copied).toBe(2);
    r.reset();
    await runExport(r.fresh());
    expect(r.total).toMatchObject({ copied: 0, unchanged: 2 });

    r.sfs.edit('a.txt', 'alpha 2');
    r.bucket.set('data/dir/b.txt', 'changed in the bucket');
    r.sfs.edit('dir/b.txt', 'bravo 2');
    r.reset();
    await runExport(r.fresh());
    expect(r.bucket.text('data/a.txt')).toBe('alpha 2');
    expect(r.bucket.text('data/dir/b.txt')).toBe('changed in the bucket');
    expect(r.total).toMatchObject({ copied: 1, conflicts: 1 });
  });

  test('history collected at the watermark: a record with the file\'s fingerprint still knows the file is unchanged', async () => {
    const r = rig();
    r.sfs.edit('a.txt', 'alpha');
    await runExport(r.deps);
    expect(r.records.records.get('data/a.txt')!.fileFp).toBe(r.sfs.file('a.txt') && `${r.sfs.file('a.txt')!.ino}.${r.sfs.file('a.txt')!.ver}`);
    r.records.watermark = 'ffffffffffffffffffff'; // a stamp metad no longer reads
    r.bucket.set('data/a.txt', 'bucket edit');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('a.txt')).toBe('bucket edit');
    expect(r.total).toMatchObject({ copied: 1, conflicts: 0 });
  });

  test('history collected at the watermark: a record without a fingerprint (written before they were kept) counts as changed, nothing is lost', async () => {
    const r = rig();
    r.sfs.edit('a.txt', 'alpha');
    await runExport(r.deps);
    r.records.records.get('data/a.txt')!.fileFp = null;
    r.records.watermark = 'ffffffffffffffffffff';
    r.bucket.set('data/a.txt', 'bucket edit');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('a.txt')).toBe('alpha');
    expect(r.total.conflicts).toBe(1);
  });
});

describe('records from before fingerprints', () => {
  test('get one on the first run, after its diff: later runs skip the whole-volume diff, and a file changed before still counts as changed', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a');
    r.bucket.set('data/b.txt', 'b');
    await runImport(r.deps);
    for (const k of ['data/a.txt', 'data/b.txt']) r.records.records.get(k)!.fileFp = null;
    r.sfs.edit('b.txt', 'b, edited in a mount');
    const counted = () => {
      const x = r.fresh();
      const changed = x.volume.changed.bind(x.volume);
      const out = { deps: x, diffs: 0 };
      x.volume.changed = async (...a: Parameters<typeof changed>) => { out.diffs++; return changed(...a); };
      return out;
    };
    const first = counted();
    await runImport(first.deps);
    expect(first.diffs).toBe(1);
    const head = (await r.sfs.head())!;
    const fp = async (p: string) => (await r.fresh().volume.lookup(head, [p])).get(p)!.fp;
    expect(r.records.records.get('data/a.txt')!.fileFp).toBe(await fp('a.txt'));
    expect(r.records.records.get('data/b.txt')!.fileFp).toBe(`!${await fp('b.txt')}`);
    // Before: every later run diffed the whole volume again for these records.
    r.sfs.edit('elsewhere.txt', 'moves the head');
    const second = counted();
    await runImport(second.deps);
    expect(second.diffs).toBe(0);
    // b changed in the volume before it had a fingerprint: a bucket edit is still a conflict, never written over it.
    r.bucket.set('data/b.txt', 'b, edited in the bucket');
    r.reset();
    await runImport(r.fresh());
    expect([r.sfs.text('b.txt'), r.total.conflicts]).toEqual(['b, edited in a mount', 1]);
  });
});

describe('sharedfs at scale', () => {
  test('a volume of more than 50,000 entries imports: each page asks only for its own paths, never the whole tree', async () => {
    const r = rig();
    r.sfs.keep = 3;
    r.sfs.seed(Array.from({ length: 50_001 }, (_, i) => `old/${Math.floor(i / 1000)}/f${i}`));
    r.bucket.pageSize = 100;
    for (let i = 0; i < 300; i++) r.bucket.set(`data/new/n${String(i).padStart(5, '0')}`, `x${i}`);
    expect(await runImport(r.deps)).toBe('done');
    expect(r.total.copied).toBe(300);
    expect(r.sfs.lists.filter((l) => l.recursive)).toEqual([]);
    // the old tree is never listed: only the root, data/ and data/new are asked
    expect(r.sfs.lists.every((l) => !l.path.startsWith('/old'))).toBe(true);
    expect(r.sfs.lists.reduce((a, l) => a + l.n, 0)).toBeLessThan(4 * 300);
  }, 120_000);

  test('a page whose folder holds many files only the volume has is answered by ranged listings and stats, correctly', async () => {
    const r = rig('');
    // the bucket's keys are spread among 3,000 files that only the volume holds
    r.sfs.seed(Array.from({ length: 3000 }, (_, i) => `flat/m${String(i).padStart(5, '0')}`));
    r.bucket.pageSize = 1000;
    for (let i = 0; i < 30; i++) r.bucket.set(`flat/m${String(i * 100).padStart(5, '0')}x`, `b${i}`);
    r.bucket.set('flat/m00100', 'same name as a volume file');
    expect(await runImport(r.deps)).toBe('done');
    expect(r.total.copied).toBe(30);
    // the volume's own file of that name is not this object: a conflict, never overwritten
    expect(r.total.conflicts).toBe(1);
    expect(r.sfs.text('flat/m00100')).toBe('v');
  });

  test('each object is read from the bucket once, streamed into its put (no hashing pass, no range re-reads)', async () => {
    const r = rig();
    const big = new Uint8Array(5 * 1024 * 1024 + 123).map((_, i) => (i * 7) & 255);
    r.bucket.set('data/big.bin', big);
    r.bucket.set('data/small.txt', 'small');
    await runImport(r.deps);
    expect(r.bucket.gets).toBe(2);
    expect(Buffer.compare(Buffer.from(r.sfs.file('big.bin')!.bytes), Buffer.from(big))).toBe(0);
  });

  test('a change by another writer right after the batch lands (before the run reads the head) is still seen: the record holds the file\'s fingerprint', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'v1');
    const mtime = r.bucket.objects.get('data/a.txt')!.lastModified.getTime();
    // same size and mtime as the import wrote: only the fingerprint tells them apart
    r.sfs.afterPut = () => r.sfs.edit('a.txt', 'v2', mtime);
    await runImport(r.deps);
    expect(r.sfs.text('a.txt')).toBe('v2');
    r.bucket.set('data/a.txt', 'v3');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('a.txt')).toBe('v2');
    expect(r.total).toMatchObject({ copied: 0, conflicts: 1 });
  });
});
