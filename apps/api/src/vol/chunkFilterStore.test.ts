// The chunk filters' snapshot file (vol/chunkFilterStore.ts): a round trip,
// one file per database, and a damaged file read as no snapshot.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FilterSnapshot } from './chunkFilter';
import { databaseTag, decode, encodeHeader, fileSnapshotStore } from './chunkFilterStore';

function buckets(seed: number, per: number): Uint32Array[] {
  let s = seed;
  return Array.from({ length: 256 }, () => {
    const a = new Uint32Array(per);
    for (let i = 0; i < per; i++) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; a[i] = s; }
    a.sort();
    let k = 0;
    for (let i = 0; i < a.length; i++) if (k === 0 || a[k - 1] !== a[i]) a[k++] = a[i]!;
    return a.slice(0, k);
  });
}

const snap = (): FilterSnapshot => ({
  passAt: 1_793_700_000_000,
  pages: 514_218,
  orgs: [{ id: 'org_a', buckets: buckets(1, 40) }, { id: 'org "b", {x}', buckets: buckets(2, 3) }],
  large: ['org_big'],
});

const URL_A = 'postgres://pt:secret-one@db.example:5432/platinum';

function withDir(run: (dir: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chunk-filter-'));
    try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  };
}

describe('fileSnapshotStore', () => {
  test('saves and loads the same filters, through a temporary name', withDir(async (dir) => {
    const store = fileSnapshotStore(dir, URL_A);
    expect(await store.load()).toBeNull();
    const s = snap();
    await store.save(s);
    const files = readdirSync(dir);
    expect(files).toEqual([`chunk-filter.v1.${databaseTag(URL_A)}.bin`]);
    const got = (await store.load())!;
    expect(got.passAt).toBe(s.passAt);
    expect(got.pages).toBe(s.pages);
    expect(got.large).toEqual(['org_big']);
    expect(got.orgs.map((o) => o.id)).toEqual(['org_a', 'org "b", {x}']);
    for (let o = 0; o < 2; o++) {
      for (let b = 0; b < 256; b++) expect([...got.orgs[o]!.buckets[b]!]).toEqual([...s.orgs[o]!.buckets[b]!]);
    }
  }));

  test('a control plane on another database does not read this one\'s file; the password is not part of the tag', withDir(async (dir) => {
    await fileSnapshotStore(dir, URL_A).save(snap());
    expect(await fileSnapshotStore(dir, 'postgres://pt:secret-one@other.example:5432/platinum').load()).toBeNull();
    expect(databaseTag('postgres://pt:secret-two@db.example:5432/platinum')).toBe(databaseTag(URL_A));
    expect(readFileSync(join(dir, readdirSync(dir)[0]!)).includes(Buffer.from('secret-one'))).toBe(false);
  }));

  test('a cut or foreign file is no snapshot, and says why', withDir(async (dir) => {
    const said: string[] = [];
    const store = fileSnapshotStore(dir, URL_A, (m) => said.push(m));
    await store.save(snap());
    const path = join(dir, readdirSync(dir)[0]!);
    truncateSync(path, readFileSync(path).length - 4);
    expect(await store.load()).toBeNull();
    expect(said.pop()).toContain('data bytes');
    writeFileSync(path, 'not a snapshot at all');
    expect(await store.load()).toBeNull();
    expect(said.pop()).toContain('not a chunk filter snapshot');
  }));
});

test('decode reads a buffer that does not start on a 4-byte boundary', () => {
  const s = snap();
  const parts = [encodeHeader(s)];
  for (const o of s.orgs) for (const b of o.buckets) parts.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
  const whole = Buffer.concat([Buffer.alloc(1), ...parts]);
  const got = decode(whole.subarray(1));
  if (typeof got === 'string') throw new Error(got);
  expect([...got.orgs[0]!.buckets[7]!]).toEqual([...s.orgs[0]!.buckets[7]!]);
});
