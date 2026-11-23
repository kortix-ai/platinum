import { expect, test } from 'bun:test';
import { __setSharedfsFilesForTests, pinSfsCursor, sfsFiles, sfsRange, sharedfsUsage, unpinSfsCursor, type SfsEntry, type SfsFiles } from './sharedfsFiles';
import { VolConflict } from './volConflict';

test('a listing cursor carries the stamp of its first page', () => {
  const c = pinSfsCursor('0000000000000000002a', 'name with/slash and ü')!;
  expect(unpinSfsCursor(c)).toEqual({ stamp: '0000000000000000002a', cursor: 'name with/slash and ü' });
  expect(pinSfsCursor('0000000000000000002a', null)).toBeNull();
  expect(unpinSfsCursor(undefined)).toBeNull();
  expect(() => unpinSfsCursor('/a/b')).toThrow('cursor');
});

test('a byte range becomes off/len; a suffix range reads the whole file', () => {
  expect(sfsRange('bytes=10-19')).toEqual({ off: 10, len: 10 });
  expect(sfsRange('bytes=5-')).toEqual({ off: 5 });
  expect(sfsRange('bytes=-5')).toBeNull();
  expect(sfsRange(undefined)).toBeNull();
});

test('without the file API configured, calls answer 503 sharedfs_files_unavailable', async () => {
  const saved = [process.env.PT_SHAREDFS_FILES_URL, process.env.PT_SHAREDFS_FILES_TOKEN];
  delete process.env.PT_SHAREDFS_FILES_URL;
  delete process.env.PT_SHAREDFS_FILES_TOKEN;
  __setSharedfsFilesForTests(null);
  try {
    await expect(sfsFiles.head('vol_x')).rejects.toMatchObject({ status: 503, code: 'sharedfs_files_unavailable' });
  } finally {
    if (saved[0] !== undefined) process.env.PT_SHAREDFS_FILES_URL = saved[0];
    if (saved[1] !== undefined) process.env.PT_SHAREDFS_FILES_TOKEN = saved[1];
  }
});

const ent = (path: string, type: SfsEntry['type'], size: number, mtime: number): SfsEntry => ({ path, type, size, mtime, mode: 0o644, ino: 1, ver: 1, fp: 'x' });
const fakeFiles = (list: SfsFiles['list'], rootMtime = 0): SfsFiles => ({
  list, stat: async () => ({ stamp: null, entry: ent('/', 'dir', 0, rootMtime) }),
} as unknown as SfsFiles);

test('usage counts the bytes of files and the newest change of any entry or the root', async () => {
  let walks = 0;
  const files = fakeFiles(async (_v, q) => {
    walks++;
    expect(q).toMatchObject({ path: '/', recursive: true });
    return { stamp: null, next_cursor: null, entries: [ent('/a', 'dir', 4096, 1_000), ent('/a/b.bin', 'file', 300, 2_000), ent('/c.txt', 'file', 12, 1_500)] };
  }, 5_000);
  const u = await sharedfsUsage('vol_usage_a', files);
  expect(u).toEqual({ used_bytes: 312, file_count: 2, last_change_at: new Date(5_000).toISOString(), too_large: false });
  // A second read inside the cache window costs no walk.
  await sharedfsUsage('vol_usage_a', files);
  expect(walks).toBe(1);
});

test('a busy volume answers a fast retryable 503 with retry_after', async () => {
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ code: 'volume_busy', error: 'the volume is busy', retryable: true, retry_after: 2 }, { status: 503 }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${srv.port}`, token: 't' });
  try {
    await expect(sfsFiles.head('vol_busy')).rejects.toMatchObject({ status: 503, code: 'unavailable', extra: { retryable: true, retry_after: 2 } });
  } finally {
    __setSharedfsFilesForTests(null);
    srv.stop(true);
  }
});

test('usage of a volume past the walk cap is unknown, not zero', async () => {
  const files = fakeFiles(async () => { throw new VolConflict(413, 'too_many_entries', 'more than 20000 entries'); });
  expect(await sharedfsUsage('vol_usage_big', files)).toEqual({ used_bytes: null, file_count: null, last_change_at: null, too_large: true });
});
