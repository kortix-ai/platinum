// The sync rules as tables: key <-> path, and the decision for every
// combination of the two sides and the record.
import { describe, expect, test } from 'bun:test';
import { decideExport, decideImport, keyToPath, pathToKey, type Facts } from './sync';

describe('keyToPath', () => {
  const cases: Array<[string, string, string]> = [
    ['data/a.txt', 'data/', 'a.txt'],
    ['data/d/e/f.bin', 'data/', 'd/e/f.bin'],
    ['a b+c%20.txt', '', 'a b+c%20.txt'],
    ['ünïcode/文件.txt', '', 'ünïcode/文件.txt'],
  ];
  for (const [key, prefix, path] of cases) test(`${key} -> ${path}`, () => expect(keyToPath(key, prefix)).toEqual({ path }));
  const refused: Array<[string, string]> = [
    ['data/', 'folder_marker'], ['data/d/', 'folder_marker'], ['data/../x', 'unsafe_name'], ['data/./x', 'unsafe_name'],
    ['data//x', 'unsafe_name'], ['data/a\u0000b', 'unsafe_name'], ['data/a\nb', 'unsafe_name'], ['other/x', 'unsafe_name'],
    ['data/lost+found/x', 'reserved'], [`data/${'a'.repeat(256)}`, 'too_long'], [`data/${'a/'.repeat(2100)}x`, 'too_long'],
  ];
  for (const [key, skip] of refused) test(`refuses ${JSON.stringify(key.slice(0, 40))} (${skip})`, () => expect(keyToPath(key, 'data/')).toEqual({ skip } as any));
  test('a leading slash is an empty segment', () => expect(keyToPath('/etc/passwd', '')).toEqual({ skip: 'unsafe_name' }));
  test('pathToKey round-trips and refuses keys over 1024 bytes', () => {
    expect(pathToKey('d/f.txt', 'data/')).toBe('data/d/f.txt');
    expect(keyToPath(pathToKey('d/f.txt', 'data/')!, 'data/')).toEqual({ path: 'd/f.txt' });
    expect(pathToKey('x'.repeat(1020), 'data/')).toBeNull();
  });
});

const obj = (etag = 'e1', size = 4, mtimeMs: number | null = 1000) => ({ etag, size, mtimeMs });
const file = (size = 4, mtime = 1000) => ({ size, mtime });
const rec = (etag = 'e1', size = 4, fileSize: number | null = 4, fileMtime: number | null = 1000) => ({ etag, size, fileSize, fileMtime });
const f = (x: Partial<Facts>): Facts => ({ rec: null, obj: null, file: null, touched: false, ...x });

describe('decideImport', () => {
  const table: Array<[string, Facts, string]> = [
    ['nothing anywhere', f({}), 'none'],
    ['new object', f({ obj: obj() }), 'copy'],
    ['only a file', f({ file: file() }), 'only_in_volume'],
    ['in sync', f({ rec: rec(), obj: obj(), file: file() }), 'unchanged'],
    ['bucket changed', f({ rec: rec(), obj: obj('e2', 5, 2000), file: file() }), 'copy'],
    ['volume changed (size)', f({ rec: rec(), obj: obj(), file: file(9, 1000) }), 'volume_newer'],
    ['volume changed (diff only)', f({ rec: rec(), obj: obj(), file: file(), touched: true }), 'volume_newer'],
    ['volume changed (folded mark)', f({ rec: rec('e1', 4, null, null), obj: obj(), file: file() }), 'volume_newer'],
    ['both changed', f({ rec: rec(), obj: obj('e2', 5, 2000), file: file(9, 3000) }), 'conflict'],
    ['file deleted, bucket same', f({ rec: rec(), obj: obj() }), 'only_in_bucket'],
    ['file deleted, bucket changed', f({ rec: rec(), obj: obj('e2') }), 'conflict'],
    ['object deleted', f({ rec: rec(), file: file() }), 'only_in_volume'],
    ['file there, no record, other content', f({ obj: obj('e1', 4, 1000), file: file(4, 999) }), 'conflict'],
    ['file there, no record, is this object (restart)', f({ obj: obj('e1', 4, 1000), file: file(4, 1000) }), 'adopt'],
    ['object with no time never adopts', f({ obj: obj('e1', 4, null), file: file(4, 1000) }), 'conflict'],
  ];
  for (const [name, facts, want] of table) test(name, () => expect(decideImport(facts)).toBe(want as any));
});

describe('decideExport', () => {
  const table: Array<[string, Facts, string]> = [
    ['nothing anywhere', f({}), 'none'],
    ['new file', f({ file: file() }), 'copy'],
    ['only an object', f({ obj: obj() }), 'only_in_bucket'],
    ['in sync', f({ rec: rec(), obj: obj(), file: file() }), 'unchanged'],
    ['volume changed', f({ rec: rec(), obj: obj(), file: file(9, 2000) }), 'copy'],
    ['volume changed (diff only)', f({ rec: rec(), obj: obj(), file: file(), touched: true }), 'copy'],
    ['bucket changed', f({ rec: rec(), obj: obj('e2', 5), file: file() }), 'bucket_newer'],
    ['both changed', f({ rec: rec(), obj: obj('e2', 5), file: file(9, 2000) }), 'conflict'],
    ['both changed, bucket holds this file (restart)', f({ rec: rec(), obj: obj('e2', 9), file: file(9, 2000), bucketHoldsFile: true }), 'adopt'],
    ['object deleted, file same', f({ rec: rec(), file: file() }), 'only_in_volume'],
    ['object deleted, file changed', f({ rec: rec(), file: file(9) }), 'conflict'],
    ['file deleted', f({ rec: rec(), obj: obj() }), 'only_in_bucket'],
    ['object there, no record', f({ obj: obj(), file: file() }), 'conflict'],
  ];
  for (const [name, facts, want] of table) test(name, () => expect(decideExport(facts)).toBe(want as any));
});
