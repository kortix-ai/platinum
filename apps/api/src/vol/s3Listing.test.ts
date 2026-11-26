// A sync deletes or re-copies on every key out of order, so the walk's order
// and its resume points are checked against a plain sort of every key.
import { expect, test } from 'bun:test';
import { keyCmp, LIST_CALLS_MAX, listKeys, type Lister } from './s3Listing';

/** A volume of these files (and, ending in "/", empty folders); `calls` counts what the walk asks; a folder lists `pageSize` names a call at most. */
function tree(keys: string[], pageSize = Infinity): Lister & { calls: { list: number; isDir: number } } {
  const kids = new Map<string, Map<string, 'file' | 'dir'>>();
  const add = (dir: string, name: string, t: 'file' | 'dir') => {
    if (!kids.has(dir)) kids.set(dir, new Map());
    kids.get(dir)!.set(name, t);
  };
  for (const k of keys) {
    const parts = k.replace(/\/$/, '').split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).map((p) => `${p}/`).join('');
      add(dir, parts[i]!, i === parts.length - 1 && !k.endsWith('/') ? 'file' : 'dir');
    }
  }
  const sorted = (dir: string) => [...(kids.get(dir) ?? new Map()).entries()].sort((a, b) => keyCmp(a[0], b[0]));
  const calls = { list: 0, isDir: 0 };
  return {
    calls,
    async list(dir, after, limit) {
      calls.list++;
      const n = Math.min(limit, pageSize);
      const all = sorted(dir).filter(([n]) => after === undefined || keyCmp(n, after) > 0);
      return { entries: all.slice(0, n).map(([name, type]) => ({ name, type, size: 1, mtime: 0 })), more: all.length > n };
    },
    async isDir(path) {
      calls.isDir++;
      const i = path.lastIndexOf('/');
      return kids.get(path.slice(0, i + 1))?.get(path.slice(i + 1)) === 'dir';
    },
  };
}

function expected(keys: string[], prefix: string, delimiter: boolean): string[] {
  const out = new Set<string>();
  for (const k of keys.filter((k) => k.startsWith(prefix))) {
    const i = delimiter ? k.indexOf('/', prefix.length) : -1;
    out.add(i >= 0 ? k.slice(0, i + 1) : k);
  }
  return [...out].sort(keyCmp);
}

/** Every page to the end; `calls` caps each page's folder listings. */
async function pages(l: Lister, prefix: string, delimiter: boolean, max: number, calls?: number): Promise<string[]> {
  const got: string[] = [];
  let after: string | undefined;
  for (let n = 0; n < 10_000; n++) {
    const r = await listKeys(l, { prefix, delimiter, after, max, calls });
    got.push(...r.items.map((i) => i.key));
    if (!r.truncated) return got;
    if (calls === undefined) expect(r.items.length).toBe(max);
    const next = (r as { next?: string }).next ?? r.items[r.items.length - 1]!.key;
    if (after !== undefined) expect(keyCmp(next, after)).toBeGreaterThan(0);   // every page moves on
    after = next;
  }
  throw new Error('no end');
}

const KEYS = [
  'a.txt', 'a-2/x', 'a/b.c', 'a/b/c', 'a/b-c/d', 'a/b c', 'a!/z', 'a.d/e', 'ab/c', 'ab.c',
  'build/out.o', 'build.log', 'build-old/x', 'build/sub/y', 'z', 'é/1', 'e/1', '日本/語', '\u{1F600}/x', '�/y',
];

test('every prefix, with and without a delimiter, paged at every size, lists in S3 order', async () => {
  const l = tree(KEYS);
  const prefixes = ['', 'a', 'a/', 'a/b', 'a.', 'b', 'build', 'build/', 'zz', 'a-'];
  for (const prefix of prefixes) {
    for (const delimiter of [false, true]) {
      const want = expected(KEYS, prefix, delimiter);
      for (const max of [1, 2, 3, 7, 1000]) {
        expect(await pages(l, prefix, delimiter, max)).toEqual(want);
      }
    }
  }
});

test('a start-after anywhere, even a key that does not exist, resumes at the next key', async () => {
  const l = tree(KEYS);
  const points = ['', 'a', 'a!', 'a-', 'a-2', 'a.', 'a/', 'a/b', 'a/b/', 'a/b/c', 'a/b-', 'a/a', 'ab/', 'b', 'build', 'build-', 'build/s', 'zzz', 'é', '日'];
  for (const prefix of ['', 'a', 'a/', 'build']) {
    for (const delimiter of [false, true]) {
      const all = expected(KEYS, prefix, delimiter);
      for (const after of points) {
        const r = await listKeys(l, { prefix, delimiter, after, max: 1000 });
        expect(r.items.map((i) => i.key)).toEqual(all.filter((k) => keyCmp(k, after) > 0));
      }
    }
  }
});

test('a page reads at most LIST_CALLS_MAX folders: 5,000 empty folders are paged, not walked in one request', async () => {
  const keys = ['a.txt', ...Array.from({ length: 5000 }, (_, i) => `d${String(i).padStart(4, '0')}/`), 'd4999/f', 'z.txt'];
  const l = tree(keys);
  expect(LIST_CALLS_MAX).toBe(1000);
  const got: string[] = [];
  let after: string | undefined;
  let n = 0;
  for (; n < 100; n++) {
    l.calls.list = 0;
    const r = await listKeys(l, { prefix: '', delimiter: false, after, max: 1000 });
    // Before: one page listed all 5,002 folders (one internal list call, a database query, each).
    expect(l.calls.list).toBeLessThanOrEqual(LIST_CALLS_MAX);
    got.push(...r.items.map((i) => i.key));
    if (!r.truncated) break;
    after = (r as { next?: string }).next;
  }
  expect(got).toEqual(['a.txt', 'd4999/f', 'z.txt']);
  expect(n).toBeGreaterThanOrEqual(5);
});

test('with a few folder listings a page, every prefix and page size still lists every key once, in order', async () => {
  const l = tree(KEYS);
  for (const prefix of ['', 'a', 'a/', 'a/b', 'a.', 'b', 'build', 'build/', 'zz', 'a-']) {
    for (const delimiter of [false, true]) {
      const want = expected(KEYS, prefix, delimiter);
      for (const max of [1, 3, 1000]) {
        for (const calls of [1, 2, 5]) expect(await pages(l, prefix, delimiter, max, calls)).toEqual(want);
      }
    }
  }
});

test('a capped page moves on through names before a prefix, folders deeper than its cap, and names that sort before a folder', async () => {
  // 300 names before the prefix "zz", read 10 a listing, 2 listings a page.
  const before = Array.from({ length: 300 }, (_, i) => `z${String(i).padStart(3, '0')}`);
  const l1 = tree([...before, 'zz/x', 'zzz'], 10);
  expect(await pages(l1, 'zz', false, 1000, 2)).toEqual(['zz/x', 'zzz']);
  expect(await pages(l1, 'zz', true, 1000, 2)).toEqual(['zz/', 'zzz']);
  // A key 60 folders deep: resuming after it pops 60 folders, past a cap of 5.
  const deep = `${'a/'.repeat(60)}x`;
  expect(await pages(tree([deep, 'b']), '', false, 1, 5)).toEqual([deep, 'b']);
  // 300 names between a folder's name and its keys (a.000 < a/), resumed inside the folder.
  const l2 = tree([...Array.from({ length: 300 }, (_, i) => `a.${String(i).padStart(3, '0')}`), 'a/1', 'a/2', 'b'], 10);
  const all = expected([...Array.from({ length: 300 }, (_, i) => `a.${String(i).padStart(3, '0')}`), 'a/1', 'a/2', 'b'], '', false);
  for (const calls of [1, 3]) expect(await pages(l2, '', false, 1, calls)).toEqual(all);
});

test('a resume key asks about at most 255 bytes of folder names in its first segment', async () => {
  const l = tree(['a/b']);
  // Every prefix of the key that ends before a byte below "/" could be a folder; none longer than a name can.
  await listKeys(l, { prefix: '', delimiter: false, after: '!'.repeat(10_000), max: 10 });
  expect(l.calls.isDir).toBeLessThanOrEqual(255);
});
