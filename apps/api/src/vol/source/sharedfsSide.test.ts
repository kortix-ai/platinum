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

  private cur(): Map<string, F> { return this.states.length ? this.states[this.states.length - 1]! : new Map(); }
  private at(at?: string): Map<string, F> {
    if (!at) return this.cur();
    const s = this.states[parseInt(at, 16) - 1];
    if (!s) throw new VolConflict(409, 'read_point_gone', 'no such stamp');
    return s;
  }
  private commit(m: Map<string, F>) { this.states.push(m); }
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
  async list(_vol: string, q: { at?: string; max?: number }) {
    const es = this.entries(this.at(q.at));
    if (q.max !== undefined && es.length > q.max) throw new VolConflict(413, 'too_many_entries', 'too many');
    return { stamp: q.at ?? await this.head(), entries: es, next_cursor: null };
  }
  async stat(_vol: string, path: string, at?: string) {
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
  const total: Required<Progress> = { copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] };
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

  test('history collected at the watermark: every synced file counts as changed, nothing is lost', async () => {
    const r = rig();
    r.sfs.edit('a.txt', 'alpha');
    await runExport(r.deps);
    r.records.watermark = 'ffffffffffffffffffff'; // a stamp metad no longer reads
    r.bucket.set('data/a.txt', 'bucket edit');
    r.reset();
    await runImport(r.fresh());
    expect(r.sfs.text('a.txt')).toBe('alpha');
    expect(r.total.conflicts).toBe(1);
  });
});
