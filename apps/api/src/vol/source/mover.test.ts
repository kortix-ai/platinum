// A sync run end to end over in-memory sides: import, edit, export,
// conflicts, deletes never copied, restarts, a head that moves, the caps.
import { describe, expect, test } from 'bun:test';
import { GONE_REASON, PAGE_KEYS, runExport, runImport, runVerify, RUN_MAX_OBJECTS, type Checkpoint, type MoverDeps, type Progress } from './mover';
import { mappedName } from '../s3MappedKeys';
import { keyMapping } from './sync';
import { MemBucket, MemRecords, MemVolume } from './testDoubles';

function rig(prefix = 'data/') {
  const bucket = new MemBucket();
  const volume = new MemVolume();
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
  return { bucket, volume, records, deps, total, reset };
}

describe('import', () => {
  test('copies objects in as files with the object time as mtime, in one commit, and a second run copies nothing', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'alpha');
    r.bucket.set('data/dir/b.txt', 'bravo');
    r.bucket.set('data/dir/', '');             // a folder marker: not a file
    r.bucket.set('other/c.txt', 'outside');     // outside the prefix
    await runImport(r.deps);
    expect(r.volume.text('a.txt')).toBe('alpha');
    expect(r.volume.text('dir/b.txt')).toBe('bravo');
    expect(r.volume.text('c.txt')).toBeUndefined();
    expect(r.volume.file('a.txt')!.mtime).toBe(r.bucket.objects.get('data/a.txt')!.lastModified.getTime());
    expect(r.volume.writes).toBe(1);
    expect(r.total.copied).toBe(2);
    expect(r.records.watermark).toBe(r.volume.headId);
    r.reset();
    await runImport(r.deps);
    expect(r.volume.writes).toBe(1);
    expect(r.total).toMatchObject({ copied: 0, unchanged: 2, conflicts: 0 });
  });

  test('mapped keys round-trip under a source prefix without exposing the backing files', async () => {
    const r = rig();
    const slash = 'images/';
    const long = slash + 'é'.repeat(127) + '.jpg';
    r.deps.mapped = keyMapping([slash, long]);
    r.bucket.pageSize = 1;
    r.bucket.set('data/' + slash, 'png');
    r.bucket.set('data/' + long, 'jpeg');
    r.bucket.set('data/images/x', 'normal');
    r.bucket.set('data/' + mappedName(slash), 'collision');
    r.bucket.set('data/' + mappedName(long) + '/child', 'shadow');
    await runImport(r.deps);
    expect(r.volume.text(mappedName(slash))).toBe('png');
    expect(r.volume.text(mappedName(long))).toBe('jpeg');
    expect(r.volume.text('images/x')).toBe('normal');
    expect(r.total).toMatchObject({ copied: 3, skipped: 2 });
    r.reset();
    await runVerify(r.deps);
    expect(r.total).toMatchObject({ unchanged: 3, skipped: 2, failed: 0 });
    r.volume.edit(mappedName(slash), 'PNG', r.volume.file(mappedName(slash))!.mtime);
    r.volume.edit(mappedName(long), 'JPEG', r.volume.file(mappedName(long))!.mtime);
    await runExport(r.deps);
    expect(r.bucket.text('data/' + slash)).toBe('PNG');
    expect(r.bucket.text('data/' + long)).toBe('JPEG');
    expect(r.bucket.text('data/' + mappedName(slash))).toBe('collision');
    expect(r.bucket.text('data/' + mappedName(long))).toBeUndefined();
    r.reset();
    await runImport(r.deps);
    expect(r.total).toMatchObject({ copied: 0, unchanged: 3, skipped: 2 });
  });

  test('reserved storage names never leak on export, including before registration', async () => {
    const r = rig('source/');
    const key = 'picture/';
    const backing = mappedName(key);
    const ordinary = mappedName('another/');
    r.deps.mapped = keyMapping([key]);
    r.volume.edit(backing, 'png');
    r.volume.edit(ordinary, 'file');
    r.volume.edit('nested/' + ordinary, 'nested');
    await runExport(r.deps);
    expect(r.bucket.text('source/' + key)).toBe('png');
    expect(r.bucket.text('source/' + ordinary)).toBeUndefined();
    expect(r.bucket.text('source/nested/' + ordinary)).toBe('nested');
    expect(r.total.skipped).toBe(1);
    expect(r.bucket.text('source/' + backing)).toBeUndefined();

    const plain = rig('source/');
    plain.volume.edit(backing, 'literal');
    await runExport(plain.deps);
    expect(plain.bucket.text('source/' + backing)).toBeUndefined();
    expect(plain.total.skipped).toBe(1);
    expect(plain.bucket.text('source/' + key)).toBeUndefined();
  });

  test('refuses unsafe keys instead of rewriting them', async () => {
    const r = rig('');
    r.bucket.set('ok.txt', '1');
    r.bucket.set('../escape', 'x');
    r.bucket.set('a/../b', 'x');
    r.bucket.set('a//b', 'x');
    r.bucket.set('/abs', 'x');
    r.bucket.set('nul\u0000name', 'x');
    r.bucket.set('lost+found/x', 'x');
    r.bucket.set(`${'n'.repeat(300)}`, 'x');
    await runImport(r.deps);
    expect([...r.volume.commits.get(r.volume.headId)!.keys()]).toEqual(['ok.txt']);
    expect(r.total.skipped).toBe(7);
  });

  test('an object changed in the bucket replaces a file left alone; a file changed in the volume is never overwritten', async () => {
    const r = rig();
    r.bucket.set('data/keep.txt', 'v1');
    r.bucket.set('data/mine.txt', 'v1');
    r.bucket.set('data/both.txt', 'v1');
    await runImport(r.deps);
    r.bucket.set('data/keep.txt', 'v2-bucket');
    r.volume.edit('mine.txt', 'v2-volume');
    r.bucket.set('data/both.txt', 'v2-bucket');
    r.volume.edit('both.txt', 'v2-volume');
    r.reset();
    await runImport(r.deps);
    expect(r.volume.text('keep.txt')).toBe('v2-bucket');
    expect(r.volume.text('mine.txt')).toBe('v2-volume');
    expect(r.volume.text('both.txt')).toBe('v2-volume');
    expect(r.total.copied).toBe(1);
    expect(r.total.conflicts).toBe(1);
    expect(r.total.problems.map((p) => p.path)).toEqual(expect.arrayContaining(['/both.txt', '/mine.txt']));
  });

  test('a same-size, same-mtime edit in the volume is still seen (the commit diff)', async () => {
    const r = rig();
    r.bucket.set('data/f.txt', 'aaaa');
    await runImport(r.deps);
    const mtime = r.volume.file('f.txt')!.mtime;
    r.volume.edit('f.txt', 'bbbb', mtime);
    r.bucket.set('data/f.txt', 'cccc');
    r.reset();
    await runImport(r.deps);
    expect(r.volume.text('f.txt')).toBe('bbbb');
    expect(r.total.conflicts).toBe(1);
  });

  test('deletes are never copied: a file removed in the volume is not brought back, an object removed is not deleted', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a');
    r.bucket.set('data/b.txt', 'b');
    await runImport(r.deps);
    r.volume.edit('a.txt', null);
    r.bucket.objects.delete('data/b.txt');
    r.reset();
    await runImport(r.deps);
    expect(r.volume.text('a.txt')).toBeUndefined();
    expect(r.volume.text('b.txt')).toBe('b');
    expect(r.total.copied).toBe(0);
  });

  test('a file already in the volume that is not this object is a conflict, not overwritten', async () => {
    const r = rig();
    r.volume.edit('x.txt', 'the volume had this');
    r.bucket.set('data/x.txt', 'the bucket has this');
    await runImport(r.deps);
    expect(r.volume.text('x.txt')).toBe('the volume had this');
    expect(r.total.conflicts).toBe(1);
  });

  test('a restart after the commit landed but before its records were saved adopts the batch: no conflicts, no second copy', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a');
    r.bucket.set('data/b.txt', 'b');
    r.volume.crashAfterCommit = true;
    await expect(runImport(r.deps)).rejects.toThrow('crash after the commit landed');
    expect(r.records.pending).not.toBeNull();
    r.reset();
    await runImport(r.deps);
    expect(r.records.pending).toBeNull();
    expect(r.volume.writes).toBe(1);
    expect(r.total).toMatchObject({ copied: 0, conflicts: 0, unchanged: 2 });
    expect(r.records.watermark).toBe(r.volume.headId);
  });

  test('a head that moves under a batch re-plans: the batch lands on the new head and the other writer\'s file is kept', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'from bucket');
    r.bucket.set('data/b.txt', 'from bucket');
    r.volume.interfere = () => r.volume.edit('b.txt', 'from a mount');
    await runImport(r.deps);
    expect(r.volume.text('a.txt')).toBe('from bucket');
    expect(r.volume.text('b.txt')).toBe('from a mount');
    expect(r.total.conflicts).toBe(0);
  });

  test('a path that is a folder in the volume, or a key used as both file and folder, is skipped', async () => {
    const r = rig();
    r.volume.mkdir('d');
    r.bucket.set('data/d', 'file where a folder is');
    r.bucket.set('data/e', 'file');
    r.bucket.set('data/e/f', 'file under it');
    await runImport(r.deps);
    expect(r.volume.text('e/f')).toBe('file under it');
    expect(r.volume.text('e')).toBeUndefined();
    expect(r.total.skipped).toBe(2);
  });

  test('large objects are hashed and their blocks fetched by range, bytes intact', async () => {
    const r = rig();
    const big = new Uint8Array(5 * 1024 * 1024 + 123).map((_, i) => (i * 7) & 255);
    r.bucket.set('data/big.bin', big);
    await runImport(r.deps);
    expect(Buffer.compare(Buffer.from(r.volume.file('big.bin')!.bytes), Buffer.from(big))).toBe(0);
  });

  test('a source that ignores Range is cut off at the block: its whole-object 200 is never buffered', async () => {
    const r = rig();
    const big = new Uint8Array(6 * 1024 * 1024).map((_, i) => (i * 13) & 255);
    r.bucket.set('data/big.bin', big);
    let pulled = 0;
    const get = r.bucket.get.bind(r.bucket);
    r.bucket.get = async (key, opts = {}) => {
      if (!opts.range) return get(key, opts);
      // A hostile endpoint: 200 and an endless body, whatever the range.
      return new Response(new ReadableStream<Uint8Array>({ pull(c) { pulled += 1 << 20; c.enqueue(new Uint8Array(1 << 20)); if (pulled >= 256 << 20) c.close(); } }));
    };
    const err = await runImport(r.deps).then(() => null, (e) => e);
    expect(err?.code).toBe('source_unreachable');
    expect(pulled).toBeLessThanOrEqual(8 << 20);
  });

  test('a ranged read must be the range asked: wrong Content-Range, long Content-Length and long bodies are refused', async () => {
    const { readRange } = await import('./mover');
    const body = (n: number) => new Uint8Array(n);
    const code = (p: Promise<unknown>) => p.then(() => null, (e) => e.code);
    expect(await code(readRange(new Response(body(10), { status: 206, headers: { 'content-range': 'bytes 0-9/100' } }), 10, 19, 100))).toBe('source_unreachable');
    expect(await code(readRange(new Response(body(10), { status: 200 }), 10, 19, 100))).toBe('source_unreachable');
    expect(await code(readRange(new Response(body(20), { status: 206, headers: { 'content-range': 'bytes 10-19/100' } }), 10, 19, 100))).toBe('source_unreachable');
    expect((await readRange(new Response(body(10), { status: 206, headers: { 'content-range': 'bytes 10-19/100' } }), 10, 19, 100)).byteLength).toBe(10);
    expect((await readRange(new Response(body(100), { status: 200 }), 0, 99, 100)).byteLength).toBe(100);
  });

  test('a large bucket is imported page by page: records and volume state are read per page, never whole', async () => {
    const r = rig('');
    r.bucket.pageSize = PAGE_KEYS;
    const n = 2 * PAGE_KEYS + 37;
    for (let i = 0; i < n; i++) r.bucket.set(`d${i % 7}/k${String(i).padStart(6, '0')}`, `v${i}`);
    const cps: Checkpoint[] = [];
    const progress = r.deps.progress;
    r.deps.progress = async (p) => { if (p.checkpoint) cps.push(p.checkpoint); await progress(p); };
    expect(await runImport(r.deps)).toBe('done');
    expect(r.total.copied).toBe(n);
    expect(Math.max(...r.records.gets)).toBeLessThanOrEqual(PAGE_KEYS);
    expect(r.volume.lookups).toBe(3);
    expect(cps.map((c) => c.scanned)).toEqual([PAGE_KEYS, 2 * PAGE_KEYS, n]);
    expect(cps.at(-1)).toMatchObject({ token: null, lastKey: [...r.bucket.objects.keys()].sort().at(-1) });
    // far more than the old 10,000-object cap is no longer refused: nothing in the run is bounded by the bucket's size
    expect(RUN_MAX_OBJECTS).toBe(10_000);
  });

  test('a run yields after its time slice at a checkpoint, and the next run resumes there: every object once', async () => {
    const r = rig('');
    r.bucket.pageSize = 10;
    for (let i = 0; i < 95; i++) r.bucket.set(`k${String(i).padStart(3, '0')}`, `v${i}`);
    let cp: Checkpoint | null = null;
    let t = 0;
    const progress = r.deps.progress;
    const deps = (): MoverDeps => ({
      ...r.deps, sliceMs: 25, now: () => (t += 10), checkpoint: cp,
      progress: async (p) => { if (p.checkpoint) cp = p.checkpoint; await progress(p); },
    });
    const ends: string[] = [];
    for (let i = 0; i < 20; i++) { const e = await runImport(deps()); ends.push(e); if (e === 'done') break; }
    expect(ends.at(-1)).toBe('done');
    expect(ends.filter((e) => e === 'yield').length).toBeGreaterThan(2);
    expect(r.total.copied).toBe(95);
    expect(r.total.unchanged).toBe(0);
    expect(cp!.scanned).toBe(95);
  });

  test('a page of more than one batch yields between its batches once the slice is out; the next run lists the page again and copies only the rest', async () => {
    const r = rig('');
    r.bucket.pageSize = 1000;
    for (let i = 0; i < 1000; i++) r.bucket.set(`k${String(i).padStart(4, '0')}`, `v${i}`);
    let cp: Checkpoint | null = null;
    const progress = r.deps.progress;
    const deps = (): MoverDeps => ({
      ...r.deps, sliceMs: 0, checkpoint: cp,
      progress: async (p) => { if (p.checkpoint) cp = p.checkpoint; await progress(p); },
    });
    // Before: the page ran to its end whatever the slice (one page of large objects can take hours).
    expect(await runImport(deps())).toBe('yield');
    expect([r.total.copied, r.volume.writes, cp]).toEqual([500, 1, null]);
    expect(await runImport(deps())).toBe('done');
    expect([r.total.copied, r.total.unchanged, r.volume.writes]).toEqual([1000, 500, 2]);
    expect(cp!.scanned).toBe(1000);
  });

  test('a continuation token the bucket refuses falls back to start-after the last key', async () => {
    const r = rig('');
    for (let i = 0; i < 7; i++) r.bucket.set(`k${i}`, `v${i}`);
    r.bucket.rejectTokens = true;
    expect(await runImport({ ...r.deps, checkpoint: { token: 'tok:k2', lastKey: 'k2', scanned: 3, scannedBytes: 6 } })).toBe('done');
    // k0..k2 were before the checkpoint: this run copies the rest only
    expect(r.total.copied).toBe(4);
    expect(r.volume.text('k3')).toBe('v3');
    expect(r.volume.text('k0')).toBeUndefined();
  });

  test('an object deleted after it was listed (a lifecycle rule) is a report line, and the run goes on', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a');
    r.bucket.set('data/expired.txt', 'x');
    r.bucket.set('data/c.txt', 'c');
    r.bucket.beforeGet = (k) => { if (k === 'data/expired.txt') r.bucket.objects.delete(k); };
    expect(await runImport(r.deps)).toBe('done');
    expect(r.volume.text('a.txt')).toBe('a');
    expect(r.volume.text('c.txt')).toBe('c');
    expect(r.total.copied).toBe(2);
    expect(r.total.problems).toContainEqual({ path: '/expired.txt', reason: GONE_REASON });
    expect(GONE_REASON).toStartWith('source_object_gone');
  });

  test('the object\'s Content-Type is kept on its record', async () => {
    const r = rig();
    r.bucket.set('data/p.json', '{}').contentType = 'application/json';
    await runImport(r.deps);
    expect(r.records.records.get('data/p.json')!.contentType).toBe('application/json');
  });
});

describe('verify', () => {
  test('counts and bytes match, MD5 for plain ETags, SHA-256 for multipart ones; each mismatch is reported', async () => {
    const r = rig();
    r.bucket.set('data/same.txt', 'same');
    r.bucket.set('data/multi.bin', 'multipart body');
    r.bucket.set('data/edited.txt', 'abcd');
    r.bucket.set('data/missing.txt', 'm');
    r.bucket.set('data/short.txt', 'longer');
    await runImport(r.deps);
    r.bucket.objects.get('data/multi.bin')!.etag = 'e'.repeat(32) + '-3';
    r.records.records.get('data/multi.bin')!.etag = 'e'.repeat(32) + '-3';
    r.volume.edit('edited.txt', 'abce', r.volume.file('edited.txt')!.mtime);
    r.volume.edit('missing.txt', null);
    r.volume.edit('short.txt', 'short');
    const writes = r.volume.writes;
    const sums: Record<string, number> = {};
    const progress = r.deps.progress;
    r.reset();
    const end = await runVerify({ ...r.deps, progress: async (p) => { for (const [k, v] of Object.entries(p.summary ?? {})) sums[k] = (sums[k] ?? 0) + v; await progress(p); } });
    expect(end).toBe('done');
    expect(sums).toMatchObject({ objects: 5, missing: 1, size_mismatch: 1, content_mismatch: 1, md5_checked: 2, sha256_checked: 2 });
    expect(sums.bytes).toBe(4 + 14 + 4 + 1 + 6);
    expect(r.total).toMatchObject({ unchanged: 2, failed: 3, copied: 0 });
    expect(r.total.problems.map((p) => p.path).sort()).toEqual(['/edited.txt', '/missing.txt', '/short.txt']);
    expect(r.volume.writes).toBe(writes);
  });
});

describe('export', () => {
  test('copies new and changed files out conditionally; an object changed in the bucket is a conflict and kept', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a1');
    r.bucket.set('data/b.txt', 'b1');
    await runImport(r.deps);
    r.volume.edit('a.txt', 'a2-volume');
    r.volume.edit('new.txt', 'brand new');
    r.volume.edit('b.txt', 'b2-volume');
    r.bucket.set('data/b.txt', 'b2-bucket');
    r.reset();
    await runExport(r.deps);
    expect(r.bucket.text('data/a.txt')).toBe('a2-volume');
    expect(r.bucket.text('data/new.txt')).toBe('brand new');
    expect(r.bucket.text('data/b.txt')).toBe('b2-bucket');
    expect(r.total).toMatchObject({ copied: 2, conflicts: 1 });
    // And nothing moves on the next run either way.
    r.reset();
    await runExport(r.deps);
    expect(r.total.copied).toBe(0);
    r.reset();
    await runImport(r.deps);
    expect(r.total.copied).toBe(0);
    expect(r.volume.text('b.txt')).toBe('b2-volume');
  });

  test('a race in the bucket between plan and write is refused by the precondition', async () => {
    const r = rig();
    r.bucket.set('data/a.txt', 'a1');
    await runImport(r.deps);
    r.volume.edit('a.txt', 'a2');
    const put = r.bucket.put.bind(r.bucket);
    r.bucket.put = async (k, b, o) => { r.bucket.set(k, 'someone else'); return put(k, b, o); };
    r.reset();
    await runExport(r.deps);
    expect(r.bucket.text('data/a.txt')).toBe('someone else');
    expect(r.total.conflicts).toBe(1);
  });

  test('an export restarted after writing recognises its own copy', async () => {
    const r = rig();
    r.volume.edit('f.txt', 'content');
    await runExport(r.deps);
    // The records are lost (a crash before they were saved).
    r.records.records.clear();
    r.records.watermark = null;
    r.reset();
    await runExport(r.deps);
    expect(r.total).toMatchObject({ copied: 0, conflicts: 0, unchanged: 1 });
  });

  test('a file deleted in the bucket is not re-created; folders and paths S3 cannot hold are skipped', async () => {
    const r = rig();
    r.bucket.set('data/gone.txt', 'x');
    await runImport(r.deps);
    r.bucket.objects.delete('data/gone.txt');
    r.volume.edit(`${'d/'.repeat(520)}f`, 'too deep for a key');
    r.reset();
    await runExport(r.deps);
    expect(r.bucket.objects.has('data/gone.txt')).toBe(false);
    expect(r.total.copied).toBe(0);
    // gone.txt is reported as only in the volume, the deep path as too long.
    expect(r.total.skipped).toBe(2);
    expect(r.total.problems.map((p) => p.reason)).toEqual(expect.arrayContaining(['only in the volume (deletes are not copied)', 'the key or path is too long']));
  });
});
