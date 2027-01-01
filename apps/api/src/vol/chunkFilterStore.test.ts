// The chunk filters' snapshot file (vol/chunkFilterStore.ts): a round trip,
// one file per database, and a damaged file read as no snapshot.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ShaBloom, type BloomLayer, type FilterSnapshot } from './chunkFilter';
import { databaseTag, decode, encodeHeader, fileSnapshotStore } from './chunkFilterStore';

function layers(seed: number, n: number, grow: number): BloomLayer[] {
  const f = ShaBloom.sized(n);
  if (grow) f.grow(grow);
  for (let i = 0; i < n + grow; i++) f.add(createHash('sha256').update(`${seed}/${i}`).digest('hex'));
  return f.state;
}

const snap = (): FilterSnapshot => ({
  passAt: 1_793_700_000_000,
  pages: 514_218,
  orgs: [{ id: 'org_a', layers: layers(1, 400, 400) }, { id: 'org "b", {x}', layers: layers(2, 3, 0) }],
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
    expect(files).toEqual([`chunk-filter.v2.${databaseTag(URL_A)}.bin`]);
    const got = (await store.load())!;
    expect(got.passAt).toBe(s.passAt);
    expect(got.pages).toBe(s.pages);
    expect(got.orgs.map((o) => o.id)).toEqual(['org_a', 'org "b", {x}']);
    for (let o = 0; o < 2; o++) {
      expect(got.orgs[o]!.layers.length).toBe(s.orgs[o]!.layers.length);
      got.orgs[o]!.layers.forEach((l, i) => {
        const w = s.orgs[o]!.layers[i]!;
        expect([l.k, l.cap, l.n]).toEqual([w.k, w.cap, w.n]);
        expect([...l.bits]).toEqual([...w.bits]);
      });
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
  for (const o of s.orgs) for (const l of o.layers) parts.push(Buffer.from(l.bits.buffer, l.bits.byteOffset, l.bits.byteLength));
  const whole = Buffer.concat([Buffer.alloc(1), ...parts]);
  const got = decode(whole.subarray(1));
  if (typeof got === 'string') throw new Error(got);
  expect([...got.orgs[0]!.layers[1]!.bits]).toEqual([...s.orgs[0]!.layers[1]!.bits]);
});
