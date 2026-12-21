import { test, expect } from 'bun:test';
import { join } from 'node:path';
import { classify, classifyPrefix, compileRules, loadRules, type RulesFile } from '../../lib/rules.ts';

const DEFAULT = join(import.meta.dir, '../../rules.default.json');

test('default rules: every key class, exactly', () => {
  const { rules } = loadRules(DEFAULT, 'prod');
  const want: [string, string, string][] = [
    ['prod/chunks/ab/abcdef', 'immutable', 'chunks'],
    ['prod/chunks-trash/ab/abcdef', 'exclude', 'chunks-trash'],
    ['prod/gc-state/state.json', 'exclude', 'gc-state'],
    ['build-contexts/ctx.tar', 'exclude', 'build-contexts'],
    ['prod/migration/marker', 'exclude', 'migration'],
    ['prod/bench-tmp/x', 'exclude', 'bench-tmp'],
    ['prod/vol/org_1/blocks/ab/ab12', 'immutable', 'vol-blocks'],
    ['prod/vol/org_1/maps/ab/ab12', 'immutable', 'vol-maps'],
    ['prod/vol/org_1/idx/ab/ab12', 'immutable', 'vol-idx'],
    ['prod/vol/org_1/packs/ab/ab12', 'immutable', 'vol-packs'],
    ['prod/vol/org_1/recipes/ab/ab12', 'mutable', 'vol-recipes'],
    ['prod/vol/org_1/trash/blocks/ab12', 'exclude', 'vol-trash'],
    ['prod/vol/_platform/trash/maps/ab12', 'exclude', 'vol-trash'],
    ['prod/vol/_platform/blocks/ab/ab12', 'immutable', 'vol-blocks'],
    ['prod/vol/_trash/commits/2026-12-01/org/vol/c/p/commit.json', 'exclude', 'vol-commit-trash'],
    ['prod/vol/org_1/vol_9/commits/vc_1/image.json', 'mutable', 'vol-other'],
    ['prod/vol/org_1/vol_9/commits/vc_1/index.bin', 'mutable', 'vol-other'],
    ['prod/vol/org_1/vol_9/commits/vc_1/commit.json', 'mutable', 'vol-other'],
    ['prod/vol/org_1/vol_9/tags.json', 'mutable', 'vol-other'],
    // a volume named "blocks" cannot exist (ids are vol_...), and a commit file never matches a CAS kind
    ['prod/vol/org_1/vol_9/blocks/x', 'mutable', 'vol-other'],
    ['prod/sharedfspacks/ab/ab12', 'immutable', 'sharedfs-packs'],
    ['prod/sharedfsrecipes/ab/ab12', 'mutable', 'sharedfs-recipes'],
    ['prod/vms/sbx_1/generations/1734-abc/resume-v2.json', 'immutable', 'vm-generations'],
    ['prod/vms/sbx_1/rootfs.manifest', 'mutable', 'vms-legacy'],
    ['prod/templates/tpl_1/manifest.json', 'mutable', 'templates'],
    ['prod/backups/sbx_1.tar.zst', 'mutable', 'backups'],
    ['prod/archives/sbx_1.tar.zst', 'mutable', 'archives'],
    ['orgs/org_1/workers/w/kv/x', 'mutable', 'orgs-cells'],
    // a customer's own folder named trash/ is data, never excluded
    ['orgs/org_1/workers/w/r2/trash/file', 'mutable', 'orgs-cells'],
    ['backups/prod-fdb-backup-us1/x', 'mutable', 'root-backups'],
    ['data/fdb/log-1', 'mutable', 'root-data'],
    ['platinum-preservation-v1/x', 'mutable', 'preservation'],
    ['something-new/x', 'mutable', 'default'],
    ['prod/chunks', 'mutable', 'default'], // a key named like the dir is not under it
  ];
  for (const [key, cls, id] of want) {
    const r = classify(rules, key);
    expect(`${key} -> ${r.class}/${r.id}`).toBe(`${key} -> ${cls}/${id}`);
  }
});

test('{P} substitution: empty prefix and nested prefix', () => {
  const spec: RulesFile = { version: 1, rules: [
    { id: 'c', match: '{P}/chunks/', class: 'immutable', why: 'x' },
    { id: 'd', match: '', class: 'mutable', why: 'x' },
  ] };
  expect(classify(compileRules(spec, ''), 'chunks/ab/x').id).toBe('c');
  expect(classify(compileRules(spec, 'a/b'), 'a/b/chunks/ab/x').id).toBe('c');
  expect(classify(compileRules(spec, 'a/b'), 'chunks/ab/x').id).toBe('d');
});

test('rules validation refuses unsafe or ambiguous files', () => {
  const base = { id: 'd', match: '', class: 'mutable' as const, why: 'x' };
  const bad: [any, RegExp][] = [
    [{ version: 1, rules: [{ id: 'a', match: 'x/', class: 'immutable', why: 'x' }] }, /catch-all/],
    [{ version: 1, rules: [{ id: 'a', match: '**/trash/', class: 'exclude', why: 'x' }, base] }, /whole segment/],
    [{ version: 1, rules: [{ id: 'a', match: 'x*/', class: 'exclude', why: 'x' }, base] }, /whole segment/],
    [{ version: 1, rules: [{ id: 'a', match: '/x/', class: 'exclude', why: 'x' }, base] }, /leading/],
    [{ version: 1, rules: [{ id: 'a', match: 'x/', class: 'nope', why: 'x' }, base] }, /class/],
    [{ version: 1, rules: [{ id: 'a', match: 'x/', class: 'exclude', why: '' }, base] }, /why/],
    [{ version: 1, rules: [{ id: 'a', match: 'x/{P}/', class: 'exclude', why: 'x' }, base] }, /\{P\}/],
    [{ version: 1, rules: [{ id: 'd', match: 'x/', class: 'exclude', why: 'x' }, base] }, /duplicate/],
  ];
  for (const [spec, re] of bad) expect(() => compileRules(spec, 'prod')).toThrow(re);
});

test('classifyPrefix agrees with classify on every key under the prefix (randomized)', () => {
  const { rules } = loadRules(DEFAULT, 'prod');
  const segs = ['prod', 'vol', 'org_1', '_platform', '_trash', 'blocks', 'maps', 'trash', 'recipes', 'chunks', 'chunks-trash', 'vms', 'sbx', 'generations', 'orgs', 'x', 'commits', 'sharedfspacks', 'data', 'backups'];
  const rnd = (n: number) => Math.floor(Math.random() * n);
  let checked = 0, determined = 0;
  for (let i = 0; i < 4000; i++) {
    const depth = rnd(5);
    const p = Array.from({ length: depth }, () => segs[rnd(segs.length)]).join('/');
    const prefix = depth ? `${p}/` : '';
    const r = classifyPrefix(rules, prefix);
    if (!r) continue;
    determined++;
    for (let j = 0; j < 30; j++) {
      const tail = Array.from({ length: 1 + rnd(4) }, () => segs[rnd(segs.length)]).join('/') + (rnd(4) === 0 ? '/' : '');
      expect(classify(rules, prefix + tail).id).toBe(r.id);
      checked++;
    }
  }
  expect(determined).toBeGreaterThan(100);
  expect(checked).toBeGreaterThan(3000);
});

test('classifyPrefix: excluded subtrees are pruned, mixed ones are not', () => {
  const { rules } = loadRules(DEFAULT, 'prod');
  expect(classifyPrefix(rules, 'prod/chunks-trash/')?.class).toBe('exclude');
  expect(classifyPrefix(rules, 'prod/vol/org_1/trash/')?.class).toBe('exclude');
  expect(classifyPrefix(rules, 'prod/chunks/')?.class).toBe('immutable');
  expect(classifyPrefix(rules, 'prod/vol/')).toBeNull();
  expect(classifyPrefix(rules, 'prod/vol/org_1/')).toBeNull();
  expect(classifyPrefix(rules, '')).toBeNull();
  expect(classifyPrefix(rules, 'prod/')).toBeNull();
  expect(classifyPrefix(rules, 'orgs/')?.class).toBe('mutable');
});
