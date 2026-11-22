// A sync deletes or re-copies on every key out of order, so the walk's order
// and its resume points are checked against a plain sort of every key.
import { expect, test } from 'bun:test';
import { keyCmp, listKeys, type Lister } from './s3Listing';

function tree(keys: string[]): Lister {
  const kids = new Map<string, Map<string, 'file' | 'dir'>>();
  const add = (dir: string, name: string, t: 'file' | 'dir') => {
    if (!kids.has(dir)) kids.set(dir, new Map());
    kids.get(dir)!.set(name, t);
  };
  for (const k of keys) {
    const parts = k.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = parts.slice(0, i).map((p) => `${p}/`).join('');
      add(dir, parts[i]!, i === parts.length - 1 ? 'file' : 'dir');
    }
  }
  const sorted = (dir: string) => [...(kids.get(dir) ?? new Map()).entries()].sort((a, b) => keyCmp(a[0], b[0]));
  return {
    async list(dir, after, limit) {
      const all = sorted(dir).filter(([n]) => after === undefined || keyCmp(n, after) > 0);
      return { entries: all.slice(0, limit).map(([name, type]) => ({ name, type, size: 1, mtime: 0 })), more: all.length > limit };
    },
    async isDir(path) {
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

async function pages(l: Lister, prefix: string, delimiter: boolean, max: number): Promise<string[]> {
  const got: string[] = [];
  let after: string | undefined;
  for (let n = 0; n < 10_000; n++) {
    const r = await listKeys(l, { prefix, delimiter, after, max });
    got.push(...r.items.map((i) => i.key));
    if (!r.truncated) return got;
    expect(r.items.length).toBe(max);
    after = r.items[r.items.length - 1]!.key;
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
