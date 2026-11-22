// A sync run end to end over in-memory sides: import, edit, export,
// conflicts, deletes never copied, restarts, a head that moves, the caps.
import { describe, expect, test } from 'bun:test';
import { runExport, runImport, RUN_MAX_OBJECTS, type MoverDeps, type Progress } from './mover';
import { MemBucket, MemRecords, MemVolume } from './testDoubles';

function rig(prefix = 'data/') {
  const bucket = new MemBucket();
  const volume = new MemVolume();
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

  test('more objects than the cap is refused before any byte moves', async () => {
    const r = rig('');
    r.bucket.pageSize = 1000;
    for (let i = 0; i <= RUN_MAX_OBJECTS; i++) r.bucket.objects.set(`k${i}`, { bytes: new Uint8Array(1), etag: 'e', lastModified: new Date(), meta: {} });
    await expect(runImport(r.deps)).rejects.toMatchObject({ code: 'source_too_large' });
    expect(r.bucket.gets).toBe(0);
    expect(r.volume.writes).toBe(0);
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
