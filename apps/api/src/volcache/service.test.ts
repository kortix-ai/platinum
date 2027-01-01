// Volume caches, the pure parts: the eviction plan a save runs under the org's
// lock, input rules, and how the scope gate grades /v1/caches.
import { describe, expect, test } from 'bun:test';
import {
  ENTRY_MAX_BYTES, MAX_RESTORE_KEYS, ORG_MAX_ENTRIES, entryVolumeName, parseMaxBytes, parseKey, parseMaxEntries, parseNamespace,
  parseRestoreKeys, parseTtl, planEviction,
} from './service';
import { requiredScope, scopeAllows, normalizeScopes, SCOPE_PRESETS } from '../scopes';
import { OAUTH_EXCLUDED_SCOPE_RESOURCES } from '../oauth';

const MIB = 1024 ** 2;
const t = (s: number) => new Date(Date.UTC(2026, 10, 25, 12, 0, s));
type R = Parameters<typeof planEviction>[0][number];
const row = (id: string, namespace: string, mib: number, created: number, hit: number | null = null, ready = true): R =>
  ({ id, namespace, sizeBytes: mib * MIB, createdAt: t(created), lastHitAt: hit === null ? null : t(hit), volumeId: ready ? `vol_${id}` : null });

describe('planEviction', () => {
  test('nothing goes while the namespace and the budget hold', () => {
    const rows = [row('a', 'n', 100, 1), row('new', 'n', 100, 9)];
    expect([...planEviction(rows, { keep: 'new', namespace: 'n', maxEntries: 3, maxBytes: 1024 * MIB })]).toEqual([]);
  });

  test('max_entries keeps the most recently used, the new entry always', () => {
    const rows = [row('a', 'n', 1, 1, 8), row('b', 'n', 1, 2), row('c', 'n', 1, 3), row('new', 'n', 1, 9), row('o', 'other', 1, 0)];
    const plan = planEviction(rows, { keep: 'new', namespace: 'n', maxEntries: 2, maxBytes: 1024 * MIB });
    // a was restored at 8: most recent of the others; b and c go.
    expect(Object.fromEntries(plan)).toEqual({ b: 'max_entries', c: 'max_entries' });
  });

  test('the budget takes non-newest entries first, least recently used first', () => {
    const rows = [
      row('ws1', 'ws', 300, 1, 2),      // older generation, last used at 2
      row('ws2', 'ws', 300, 3, 20),     // newest ws, used at 20
      row('dk', 'docker', 400, 4, 5),   // the only docker entry, used at 5 (before ws2)
      row('new', 'third', 300, 30),
    ];
    // 1300 MiB against 1000: ws1 (not newest) goes; 1000 fits.
    expect(Object.fromEntries(planEviction(rows, { keep: 'new', namespace: 'third', maxEntries: 3, maxBytes: 1000 * MIB }))).toEqual({ ws1: 'budget' });
    // Against 700: ws1, then the least recently used newest: dk (5) before ws2 (20).
    expect(Object.fromEntries(planEviction(rows, { keep: 'new', namespace: 'third', maxEntries: 3, maxBytes: 700 * MIB }))).toEqual({ ws1: 'budget', dk: 'budget' });
  });

  test('a save in flight counts toward the budget and is never evicted', () => {
    const rows = [row('inflight', 'n', 500, 1, null, false), row('old', 'n', 500, 2), row('new', 'm', 500, 9)];
    const plan = planEviction(rows, { keep: 'new', namespace: 'm', maxEntries: 3, maxBytes: 1000 * MIB });
    expect(Object.fromEntries(plan)).toEqual({ old: 'budget' });
  });

  test('namespace bytes evict LRU before the org budget touches another project', () => {
    const rows = [row('other', 'proj:other:ws', 400, 0), row('a', 'n', 300, 1, 8),
      row('b', 'n', 300, 2), row('new', 'n', 300, 9)];
    const opts = { keep: 'new', namespace: 'n', maxEntries: 3, maxBytes: 1000 * MIB };
    expect(Object.fromEntries(planEviction(rows, { ...opts, namespaceMaxBytes: 600 * MIB })))
      .toEqual({ b: 'max_bytes' });
    expect(Object.fromEntries(planEviction(rows, { ...opts, namespaceMaxBytes: 300 * MIB })))
      .toEqual({ b: 'max_bytes', a: 'max_bytes' });
    // Omitted cap retains the existing org-wide order.
    expect(Object.fromEntries(planEviction(rows, opts))).toEqual({ b: 'budget' });
  });

  test('byte equality, zero-byte entries, and max_entries compose without double counting', () => {
    const rows = [row('a', 'n', 100, 1), row('b', 'n', 200, 2), row('new', 'n', 300, 9), row('o', 'other', 100, 0)];
    const opts = { keep: 'new', namespace: 'n', maxEntries: 2, maxBytes: 600 * MIB };
    expect(Object.fromEntries(planEviction(rows, { ...opts, namespaceMaxBytes: 500 * MIB })))
      .toEqual({ a: 'max_entries' });
    expect(Object.fromEntries(planEviction(rows, { ...opts, namespaceMaxBytes: 500 * MIB - 1 })))
      .toEqual({ a: 'max_entries', b: 'max_bytes' });
    expect([...planEviction([row('empty', 'n', 0, 1), row('new', 'n', 0, 9)],
      { ...opts, namespaceMaxBytes: 1 })]).toEqual([]);
  });

  test('namespace byte accounting includes reservations but never evicts them or the new entry', () => {
    const rows = [row('inflight', 'n', 100, 1, null, false), row('old', 'n', 100, 2), row('new', 'n', 100, 9)];
    expect(Object.fromEntries(planEviction(rows, { keep: 'new', namespace: 'n', maxEntries: 3,
      maxBytes: 1000 * MIB, namespaceMaxBytes: 200 * MIB }))).toEqual({ old: 'max_bytes' });
  });

  test('the org entry count is held too', () => {
    const rows = Array.from({ length: ORG_MAX_ENTRIES }, (_, i) => row(`e${i}`, `ns${i % 3}`, 1, i));
    rows.push(row('new', 'ns0', 1, 10_000));
    const plan = planEviction(rows, { keep: 'new', namespace: 'ns0', maxEntries: 20, maxBytes: 1e15 });
    expect(plan.size).toBeGreaterThanOrEqual(1);
    expect(plan.has('new')).toBe(false);
  });
});

describe('input rules', () => {
  test('namespaces and keys', () => {
    for (const ok of ['tpl:suna-dev:ws', 'proj/abc_1.2', 'a']) expect(parseNamespace(ok)).toBe(ok);
    for (const bad of ['', ' a', '-a', 'a b', 'a%b', 'x'.repeat(129), 7, null]) expect(() => parseNamespace(bad)).toThrow();
    for (const ok of ['ws-3f9c', 'docker-8a1e+v2=1', 'K']) expect(parseKey(ok)).toBe(ok);
    for (const bad of ['', '-k', 'k/1', 'k%', 'k_' + 'x'.repeat(255), {}]) expect(() => parseKey(bad)).toThrow();
  });
  test('ttl, max_entries and restore_keys bounds', () => {
    expect(parseMaxBytes(undefined)).toBeUndefined();
    expect(parseMaxBytes(null)).toBeUndefined();
    for (const n of [1, ENTRY_MAX_BYTES, Number.MAX_SAFE_INTEGER]) expect(parseMaxBytes(n)).toBe(n);
    for (const n of [0, -1, 1.5, '100', true, {}, [], NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseMaxBytes(n)).toThrow();
    }
    expect(parseTtl(undefined)).toBe(7 * 86_400);
    expect(() => parseTtl(59)).toThrow();
    expect(() => parseTtl(30 * 86_400 + 1)).toThrow();
    expect(() => parseTtl(60.5)).toThrow();
    expect(parseMaxEntries(undefined)).toBe(3);
    expect(() => parseMaxEntries(0)).toThrow();
    expect(() => parseMaxEntries(21)).toThrow();
    expect(parseRestoreKeys(undefined)).toEqual([]);
    expect(() => parseRestoreKeys('ws-')).toThrow();
    expect(() => parseRestoreKeys(Array(MAX_RESTORE_KEYS + 1).fill('ws-'))).toThrow();
    expect(ENTRY_MAX_BYTES).toBe(100 * 1024 ** 3);
  });
  test('an entry\'s volume name is a valid volume name derived from its id', () => {
    expect(entryVolumeName('vce_01KZABCDEFGHJKMNPQRSTVWXYZ')).toBe('vcache-01kzabcdefghjkmnpqrstvwxyz');
  });
});

describe('scopes', () => {
  test('caches is a scope resource with read and write; restore is graded read, save and delete write', () => {
    expect(normalizeScopes(['caches:read'])).toEqual(['caches:read']);
    expect(() => normalizeScopes(['caches:use'])).toThrow();
    expect(requiredScope('GET', '/v1/caches')).toEqual({ resource: 'caches', action: 'read' });
    expect(requiredScope('POST', '/v1/caches/restore')).toEqual({ resource: 'caches', action: 'read' });
    expect(requiredScope('POST', '/v1/caches')).toEqual({ resource: 'caches', action: 'write' });
    expect(requiredScope('DELETE', '/v1/caches/vce_01KZABCDEFGHJKMNPQRSTVWXYZ')).toEqual({ resource: 'caches', action: 'write' });
    // The override is the exact path only.
    expect(requiredScope('POST', '/v1/caches/restorex').action).toBe('write');
  });
  test('a sandbox-confined key and an OAuth * never reach caches; no preset mints it', () => {
    expect(scopeAllows(['sandbox:sbx_1'], 'caches', 'read')).toBe(false);
    expect(scopeAllows(['*'], 'caches', 'read', OAUTH_EXCLUDED_SCOPE_RESOURCES)).toBe(false);
    expect(scopeAllows(['*'], 'caches', 'write')).toBe(true);
    expect(scopeAllows(['caches:read'], 'caches', 'write')).toBe(false);
    for (const p of SCOPE_PRESETS) if (p.key !== 'full') for (const s of p.scopes) expect(s.startsWith('caches')).toBe(false);
  });
});
