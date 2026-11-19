// The merge rules of contract section 8.2, one row each. A wrong rule here is
// silent data loss in a customer volume, which is why this is one of the few
// places the repo keeps a unit table.
import { describe, expect, test } from 'bun:test';
import { mergeBatch, mergeOne, tree, treeSpec, OVERWRITTEN_CAP } from './mergeModel';

type Case = {
  name: string;
  B: Record<string, string>; M: Record<string, string>; H: Record<string, string>;
  want: Record<string, string>;
  overwritten?: Array<[string, string]>;
  skipped?: Array<[string, string]>;
  subPath?: string;
};

const cases: Case[] = [
  { name: 'R3 new file, nothing concurrent', B: {}, M: { 'a.txt': 'file:m' }, H: {}, want: { 'a.txt': 'file:m' } },
  { name: 'R3 my edit of an untouched file', B: { a: 'file:b0' }, M: { a: 'file:m' }, H: { a: 'file:b0' }, want: { a: 'file:m' } },
  { name: 'R2 my stale edit replaces their newer edit', B: { a: 'file:b0' }, M: { a: 'file:m' }, H: { a: 'file:h1' },
    want: { a: 'file:m' }, overwritten: [['a', 'newer_remote_replaced']] },
  { name: 'R2 both created the same path', B: {}, M: { a: 'file:m' }, H: { a: 'file:h1' },
    want: { a: 'file:m' }, overwritten: [['a', 'newer_remote_replaced']] },
  { name: 'R1 my edit resurrects their delete', B: { a: 'file:b0' }, M: { a: 'file:m' }, H: {},
    want: { a: 'file:m' }, overwritten: [['a', 'resurrected']] },
  { name: 'R4 a write under a deleted chain recreates it', B: { d: 'dir:b0', 'd/x': 'file:b0' }, M: { d: 'dir:b0', 'd/x': 'file:b0', 'd/y': 'file:m' }, H: {},
    want: { d: 'dir:b0', 'd/y': 'file:m' }, overwritten: [['d', 'resurrected']] },
  { name: 'R5 an ancestor that became a file turns back into a directory', B: {}, M: { a: 'dir:m', 'a/b': 'file:m' }, H: { a: 'file:h1' },
    want: { a: 'dir:m', 'a/b': 'file:m' }, overwritten: [['a', 'type_change']] },
  { name: 'R6 my file replaces their directory subtree', B: { d: 'dir:b0' }, M: { d: 'file:m' }, H: { d: 'dir:b0', 'd/x': 'file:h1', 'd/y/z': 'file:h1', 'd/y': 'dir:h1' },
    want: { d: 'file:m' }, overwritten: [['d', 'type_change'], ['d/x', 'type_change'], ['d/y', 'type_change'], ['d/y/z', 'type_change']] },
  { name: 'R7 delete of an untouched file', B: { a: 'file:b0', k: 'file:b0' }, M: { k: 'file:b0' }, H: { a: 'file:b0', k: 'file:b0' }, want: { k: 'file:b0' } },
  { name: 'R8 my stale delete loses to their edit', B: { a: 'file:b0' }, M: {}, H: { a: 'file:h1' },
    want: { a: 'file:h1' }, skipped: [['a', 'delete_lost_to_newer_remote']] },
  { name: 'R8 my delete loses to a type change', B: { a: 'file:b0' }, M: {}, H: { a: 'dir:h1' },
    want: { a: 'dir:h1' }, skipped: [['a', 'delete_lost_to_newer_remote']] },
  { name: 'R9 delete of what they already deleted', B: { a: 'file:b0' }, M: {}, H: {}, want: {} },
  { name: 'R10 rm -rf never removes children I never saw', B: { d: 'dir:b0', 'd/old': 'file:b0' }, M: {}, H: { d: 'dir:b0', 'd/old': 'file:b0', 'd/new': 'file:h1' },
    want: { d: 'dir:b0', 'd/new': 'file:h1' }, skipped: [['d', 'dir_kept_unseen_children']] },
  { name: 'R10 an empty folder made again after my base is not mine to remove', B: { d: 'dir:b0' }, M: {}, H: { d: 'dir:h1' },
    want: { d: 'dir:h1' }, skipped: [['d', 'delete_lost_to_newer_remote']] },
  { name: 'R12 a folder whose times alone moved keeps head\'s version', B: { d: 'dir:b0', 'd/x': 'file:b0' }, M: { d: 'dir:m' }, H: { d: 'dir:b0', 'd/x': 'file:b0' },
    want: { d: 'dir:b0' } },
  { name: 'R1 a folder whose times alone moved (nested) does not bring back their delete', B: { d: 'dir:b0', 'd/e': 'dir:b0', 'd/e/x': 'file:b0' }, M: { d: 'dir:b0', 'd/e': 'dir:m' }, H: {},
    want: {} },
  { name: 'R1 a folder made again brings back their delete', B: { d: 'dir:b0', 'd/x': 'file:b0' }, M: { d: 'dir:m:new' }, H: {},
    want: { d: 'dir:m' }, overwritten: [['d', 'resurrected']] },
  { name: 'R10 rm -rf of a tree nobody touched', B: { d: 'dir:b0', 'd/e': 'dir:b0', 'd/e/f': 'file:b0' }, M: {}, H: { d: 'dir:b0', 'd/e': 'dir:b0', 'd/e/f': 'file:b0' }, want: {} },
  { name: 'R11 their rename vs my stale write: both names exist', B: { a: 'file:b0' }, M: { a: 'file:m' }, H: { c: 'file:h1' },
    want: { a: 'file:m', c: 'file:h1' }, overwritten: [['a', 'resurrected']] },
  { name: 'R11 my rename vs their edit: both names exist', B: { a: 'file:b0' }, M: { b: 'file:m' }, H: { a: 'file:h1' },
    want: { a: 'file:h1', b: 'file:m' }, skipped: [['a', 'delete_lost_to_newer_remote']] },
  { name: 'R12 a directory chmod replaces only its own metadata', B: { d: 'dir:b0', 'd/x': 'file:b0' }, M: { d: 'dir:m:700', 'd/x': 'file:b0' }, H: { d: 'dir:b0', 'd/x': 'file:b0', 'd/y': 'file:h1' },
    want: { d: 'dir:m', 'd/x': 'file:b0', 'd/y': 'file:h1' } },
  { name: 'R12 metadata change on a file they edited', B: { a: 'file:b0' }, M: { a: 'file:m' }, H: { a: 'file:h1' },
    want: { a: 'file:m' }, overwritten: [['a', 'newer_remote_replaced']] },
  { name: 'R13 an empty directory is created', B: {}, M: { e: 'dir:m' }, H: { x: 'file:h1' }, want: { e: 'dir:m', x: 'file:h1' } },
  { name: 'untouched entries keep their head version', B: { a: 'file:b0', b: 'file:b0' }, M: { a: 'file:b0', b: 'file:m' }, H: { a: 'file:h1', b: 'file:b0' },
    want: { a: 'file:h1', b: 'file:m' } },
  { name: 'sub_path writes land under the prefix only', subPath: 'users/42', B: {}, M: { 'f.txt': 'file:m' }, H: { users: 'dir:h0', 'users/42': 'dir:h0', 'other.txt': 'file:h0' },
    want: { 'other.txt': 'file:h0', users: 'dir:h0', 'users/42': 'dir:h0', 'users/42/f.txt': 'file:m' } },
  { name: 'sub_path stale delete loses too', subPath: 'u', B: { a: 'file:b0' }, M: {}, H: { u: 'dir:h0', 'u/a': 'file:h1' },
    want: { u: 'dir:h0', 'u/a': 'file:h1' }, skipped: [['u/a', 'delete_lost_to_newer_remote']] },
];

describe('merge rules (contract 8.2)', () => {
  for (const c of cases) {
    test(c.name, () => {
      const r = mergeOne(tree(c.B), tree(c.M), tree(c.H), c.subPath ?? '');
      expect(treeSpec(r.head)).toEqual(treeSpec(tree(c.want)));
      expect(r.overwritten.map((o) => [o.path, o.reason])).toEqual(c.overwritten ?? []);
      expect(r.skipped.map((o) => [o.path, o.reason])).toEqual(c.skipped ?? []);
    });
  }

  test('the contract LWW scenario: stale A overwrites shared.txt, George\'s file survives', () => {
    const seed = tree({ 'shared.txt': 'file:seed' });
    const george = tree({ 'shared.txt': 'file:g', 'george.txt': 'file:g' });
    const allen = tree({ 'shared.txt': 'file:a', 'allen.txt': 'file:a' });
    const afterGeorge = mergeOne(seed, george, seed).head;
    const r = mergeOne(seed, allen, afterGeorge);
    expect(treeSpec(r.head)).toEqual({ 'allen.txt': 'file:a', 'george.txt': 'file:g', 'shared.txt': 'file:a' });
    expect(r.overwritten).toEqual([{ path: 'shared.txt', reason: 'newer_remote_replaced' }]);
  });

  test('group commit applies jobs FIFO: the later job wins', () => {
    const base = tree({ a: 'file:b0' });
    const { head } = mergeBatch(tree({ a: 'file:b0' }), [
      { base, side: tree({ a: 'file:j1' }) },
      { base, side: tree({ a: 'file:j2' }) },
    ]);
    expect(treeSpec(head)).toEqual({ a: 'file:j2' });
  });

  test('a later commit from the same mount does not falsely lose its delete', () => {
    // Commit 1 from the mount (vid s1) was merged; its next commit's base is s1,
    // so deleting the file it wrote compares against its own vid.
    const s1 = tree({ a: 'file:s1' });
    const r = mergeOne(s1, tree({}), tree({ a: 'file:s1' }));
    expect(treeSpec(r.head)).toEqual({});
    expect(r.skipped).toEqual([]);
  });

  test('a mount that never pulled keeps every file the API added after its base (2026-10-25 incident)', () => {
    // B: what the mount opened at. H: B plus N files the files API uploaded
    // (some in folders the mount also has). M: the mount's commit, B plus one
    // small edit and one new file, never pulled. The merge must apply only
    // M's change against B: every upload stays, and nothing B lacked is
    // deleted however much smaller M is than H.
    const N = 1200;
    const base: Record<string, string> = { '.config': 'dir:b', '.config/a.json': 'file:b', 'notes.md': 'file:b', src: 'dir:b', 'src/x.ts': 'file:b' };
    const head: Record<string, string> = { ...base, uploads: 'dir:api' };
    for (let i = 0; i < N; i++) head[i % 2 ? `uploads/f${i}` : `src/up${i}.ts`] = 'file:api';
    const side = { ...base, 'notes.md': 'file:m', 'src/new.ts': 'file:m' };
    const r = mergeOne(tree(base), tree(side), tree(head));
    expect(treeSpec(r.head)).toEqual(treeSpec(tree({ ...head, 'notes.md': 'file:m', 'src/new.ts': 'file:m' })));
    expect(r.skipped).toEqual([]);
    expect(r.overwrittenCount).toBe(0);
  });

  test('the overwritten list is capped; the count is not', () => {
    const H = tree({ d: 'dir:h' });
    for (let i = 0; i < OVERWRITTEN_CAP + 500; i++) H.set(`d/f${String(i).padStart(5, '0')}`, { type: 'file', vid: 'h' });
    const r = mergeOne(tree({ d: 'dir:h' }), tree({ d: 'file:m' }), H);
    expect(r.overwritten.length).toBe(OVERWRITTEN_CAP);
    expect(r.overwrittenCount).toBe(OVERWRITTEN_CAP + 501);
  });
});
