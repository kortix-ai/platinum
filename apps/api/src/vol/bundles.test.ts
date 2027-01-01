// Recipe bundles are a derived read accelerator (vol/bundles.ts): the sweep
// never lists or reaches them, and a reap drops them by age alone.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { BUNDLE_TTL_MS, reapRecipeBundles, type BundleReapIO } from './bundles';
import { sweepSharded, type SweepIO, type SweepProgress, type SweepRoot, type SweepVolume } from './sweep';
import type { ObjKind } from './s3';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.UTC(2026, 10, 5, 12, 0, 0);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const PREFIX = 'P/vol/org1/rbundles/';

function store(entries: Record<string, number>) {
  const objs = new Map(Object.entries(entries));
  const dels: string[] = [];
  const io: BundleReapIO = {
    async *list(prefix) {
      for (const k of [...objs.keys()].sort()) if (k.startsWith(prefix)) yield { key: k, mtimeMs: objs.get(k)! };
    },
    async del(k) { dels.push(k); objs.delete(k); },
  };
  return { objs, dels, io };
}

describe('reapRecipeBundles', () => {
  test('drops bundles past the ttl and keeps the rest', async () => {
    const a = `${PREFIX}aa/${sha('a')}`, b = `${PREFIX}bb/${sha('b')}`, c = `${PREFIX}cc/${sha('c')}`;
    const s = store({ [a]: NOW - BUNDLE_TTL_MS - H, [b]: NOW - BUNDLE_TTL_MS + H, [c]: NOW - 30 * D });
    const r = await reapRecipeBundles(s.io, PREFIX, NOW);
    expect(r).toEqual({ listed: 3, deleted: 2, kept: 1 });
    expect([...s.objs.keys()]).toEqual([b]);
  });

  test('never touches anything outside the org\'s rbundles prefix', async () => {
    const other = 'P/vol/org1/recipes/aa/' + sha('r');
    const sibling = 'P/vol/org1/rbundles-x/aa/' + sha('x');
    const s = store({ [other]: NOW - 90 * D, [sibling]: NOW - 90 * D, [`${PREFIX}aa/${sha('a')}`]: NOW - 90 * D });
    await reapRecipeBundles(s.io, PREFIX, NOW);
    expect(s.dels).toEqual([`${PREFIX}aa/${sha('a')}`]);
    expect(s.objs.has(other)).toBe(true);
    expect(s.objs.has(sibling)).toBe(true);
    await expect(reapRecipeBundles(s.io, 'P/vol/org1/recipes/', NOW)).rejects.toThrow();
    await expect(reapRecipeBundles(s.io, 'P/vol/org1/', NOW)).rejects.toThrow();
  });

  test('keeps an object whose age is unknown, and stops at the cap', async () => {
    const e: Record<string, number> = { [`${PREFIX}00/${sha('nan')}`]: NaN };
    for (let i = 0; i < 10; i++) e[`${PREFIX}${String(i).padStart(2, '0')}/${sha(`o${i}`)}`] = NOW - 60 * D;
    const s = store(e);
    const r = await reapRecipeBundles(s.io, PREFIX, NOW, { max: 4 });
    expect(r.deleted).toBe(4);
    expect(s.objs.has(`${PREFIX}00/${sha('nan')}`)).toBe(true);
    expect(s.objs.size).toBe(11 - 4);
  });

  test('a failed delete fails the reap (the caller logs it; the sweep is not affected)', async () => {
    const k = `${PREFIX}aa/${sha('a')}`;
    const io: BundleReapIO = { async *list() { yield { key: k, mtimeMs: NOW - 60 * D }; }, async del() { throw new Error('denied'); } };
    await expect(reapRecipeBundles(io, PREFIX, NOW)).rejects.toThrow('denied');
  });
});

// A bundle neither holds a delete back nor is one: a sweep of an org that has
// them lists the kinds it always did, and leaves the bundles alone however old.
describe('the sweep and recipe bundles', () => {
  test('never lists or deletes rbundles/', async () => {
    const objs = new Map<string, number>();
    const old = NOW - 90 * D;
    const bundles = [`o/rbundles/aa/${sha('b1')}`, `o/rbundles/bb/${sha('b2')}`];
    for (const k of bundles) objs.set(k, old);
    // A recipe of the same age beside them, so the sweep has a listing to make.
    const recipe = sha('lonely');
    objs.set(`o/recipes/${recipe.slice(0, 2)}/${recipe}`, old);
    const listed: string[] = [];
    const list = async function* (prefix: string) {
      listed.push(prefix);
      for (const k of [...objs.keys()].filter((k) => k.startsWith(prefix)).sort()) yield { key: k, size: 100, mtimeMs: objs.get(k)! };
    };
    let progress: SweepProgress | null = null;
    const vols: SweepVolume[] = [];
    const io: SweepIO = {
      async *volumes() { yield vols; },
      async roots() { return [] as SweepRoot[]; },
      async readRoot() { return null; },
      async readMap() { return null; },
      async readRecipe() { return null; },
      async chunked() { return true; },
      async held() { return []; },
      async oldestIntentMs() { return null; },
      listObjects: (kind: ObjKind, shard: string) => list(`o/${kind}/${shard}`),
      listTrash: (kind: ObjKind, shard: string) => list(`o/trash/${kind}/${shard}`),
      objKey: (kind, s) => `o/${kind}/${s.slice(0, 2)}/${s}`,
      trashKey: (kind, s) => `o/trash/${kind}/${s}`,
      async stat(k) { const m = objs.get(k); return m === undefined ? null : { mtimeMs: m }; },
      async copy(src, dst) { const m = objs.get(src); if (m !== undefined) objs.set(dst, NOW); },
      async del(k) { objs.delete(k); },
      async loadProgress() { return progress; },
      async saveProgress(p) { progress = structuredClone(p); },
    };
    const out = await sweepSharded(io, { now: NOW, trashMs: 48 * H, label: 'org1', shards: 1 });
    expect(out.complete).toBe(true);
    expect(listed.some((p) => p.includes('rbundles'))).toBe(false);
    for (const k of bundles) expect(objs.get(k)).toBe(old);
  });
});
