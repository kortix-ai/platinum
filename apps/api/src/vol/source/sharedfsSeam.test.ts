// The Go + TypeScript seam, end to end: a real `sharedfs metad` (memory
// store) with its file API, the control plane's file client
// (vol/sharedfsFiles.ts), the shared-volume sync side and the same mover a
// block volume uses. An import makes the bucket's objects appear as files;
// a file edited after the import (same size, same mtime: only its
// fingerprint moves) is seen as changed and exported.
//
// Builds hosts/sharedfs with the local Go toolchain; skipped without one.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { runExport, runImport, type MoverDeps, type Progress } from './mover';
import { MemBucket, MemRecords } from './testDoubles';
import { sharedfsVolumeSide } from './sharedfsSide';
import { sfsFiles } from '../sharedfsFiles';
import { hasGo, startTestMetad, type TestMetad } from '../../test/sharedfsMetad';

const VOL = 'vol_seam01';
let metad: TestMetad | null = null;

beforeAll(async () => { if (hasGo) metad = await startTestMetad(); }, 120_000);
afterAll(() => metad?.stop());

function deps(bucket: MemBucket, records: MemRecords, total: Required<Omit<Progress, 'checkpoint' | 'summary'>>): MoverDeps {
  return {
    bucket, records, prefix: 'data/', volume: sharedfsVolumeSide(VOL),
    progress: async (p) => {
      for (const k of ['copied', 'copiedBytes', 'unchanged', 'skipped', 'conflicts', 'failed'] as const) total[k] += p[k] ?? 0;
      total.problems.push(...(p.problems ?? []));
    },
  };
}
const zero = (): Required<Omit<Progress, 'checkpoint' | 'summary'>> => ({ copied: 0, copiedBytes: 0, unchanged: 0, skipped: 0, conflicts: 0, failed: 0, problems: [] });
const text = async (path: string) => (await sfsFiles.read(VOL, path)).text();

describe.skipIf(!hasGo)('sharedfs sync through the real file API', () => {
  test('import makes files appear; an edit after it shows as changed on export', async () => {
    const bucket = new MemBucket();
    const records = new MemRecords();
    const big = new Uint8Array(2 * 1024 * 1024 + 777).map((_, i) => (i * 31) & 0xff);
    bucket.set('data/a.txt', 'alpha v1');
    bucket.set('data/docs/b.txt', 'bravo');
    bucket.set('data/docs/big.bin', big);

    let t = zero();
    await runImport(deps(bucket, records, t));
    expect(t).toMatchObject({ copied: 3, conflicts: 0, failed: 0 });

    // the files are in the shared volume, as of its head
    const list = await sfsFiles.list(VOL, { path: '/', recursive: true });
    const byPath = new Map(list.entries.map((e) => [e.path, e]));
    expect([...byPath.keys()].sort()).toEqual(['/a.txt', '/docs', '/docs/b.txt', '/docs/big.bin']);
    expect(await text('/a.txt')).toBe('alpha v1');
    expect(await text('/docs/b.txt')).toBe('bravo');
    expect(new Uint8Array(await (await sfsFiles.read(VOL, '/docs/big.bin')).arrayBuffer())).toEqual(big);
    const a = byPath.get('/a.txt')!;
    expect(a.mtime).toBe(bucket.objects.get('data/a.txt')!.lastModified.getTime());
    expect(records.watermark).toBe(list.stamp);

    // a second import copies nothing
    t = zero();
    await runImport(deps(bucket, records, t));
    expect(t).toMatchObject({ copied: 0, unchanged: 3, conflicts: 0 });

    // a sandbox edits a.txt: same size, mtime put back, so only the fingerprint moves
    const edited = await sfsFiles.put(VOL, '/a.txt', new TextEncoder().encode('ALPHA v2'), { mtimeMs: a.mtime });
    expect(edited.entry.size).toBe(a.size);
    expect(edited.entry.mtime).toBe(a.mtime);
    expect(edited.entry.fp).not.toBe(a.fp);

    t = zero();
    await runExport(deps(bucket, records, t));
    expect(t).toMatchObject({ copied: 1, unchanged: 2, conflicts: 0, failed: 0 });
    expect(bucket.text('data/a.txt')).toBe('ALPHA v2');
    expect(bucket.text('data/docs/b.txt')).toBe('bravo');

    // and once exported, nothing is left to move either way
    t = zero();
    await runImport(deps(bucket, records, t));
    expect(t).toMatchObject({ copied: 0, unchanged: 3, conflicts: 0 });
  }, 60_000);
});
