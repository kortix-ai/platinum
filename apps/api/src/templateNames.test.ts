// templateNameById: one SELECT per template per TTL, misses cached, evictable.
//
// The single-sandbox GET paid one templates SELECT per call for the
// `templateName` field. This pins the cache contract the GET now relies on.
import { test, expect, mock, beforeEach } from 'bun:test';

let selects = 0;
let byId: Record<string, string> = {};
function chain(id: { current: string | null }) {
  const q: any = {
    from: () => q,
    where: (w: any) => { id.current = extractId(w); return q; },
    limit: async () => { selects++; const n = id.current && byId[id.current]; return n ? [{ name: n }] : []; },
  };
  return q;
}
// drizzle's eq() produces an SQL object; the mock only needs the bound id back
// out of it, which lives in queryChunks as the sole Param.
function extractId(w: any): string | null {
  const chunks: any[] = w?.queryChunks ?? [];
  for (const c of chunks) if (c && typeof c === 'object' && 'value' in c && typeof c.value === 'string') return c.value;
  return null;
}
mock.module('./db/client', () => ({
  db: { select: () => chain({ current: null }) },
  sql: () => ({}),
  url: 'postgres://mock',
}));

const { templateNameById, invalidateTemplateName, __resetTemplateNameCacheForTests } = await import('./templateNames');

beforeEach(() => { selects = 0; byId = { tpl_a: 'base', tpl_b: 'node' }; __resetTemplateNameCacheForTests(); });

test('repeat lookups within the TTL hit the database once', async () => {
  expect(await templateNameById('tpl_a')).toBe('base');
  expect(await templateNameById('tpl_a')).toBe('base');
  expect(await templateNameById('tpl_a')).toBe('base');
  expect(selects).toBe(1);
});

test('different ids are separate entries', async () => {
  expect(await templateNameById('tpl_a')).toBe('base');
  expect(await templateNameById('tpl_b')).toBe('node');
  expect(selects).toBe(2);
});

test('a missing template is a cached null, not a repeated miss', async () => {
  expect(await templateNameById('tpl_gone')).toBeNull();
  expect(await templateNameById('tpl_gone')).toBeNull();
  expect(selects).toBe(1);
});

test('invalidateTemplateName forces the next read to the database', async () => {
  expect(await templateNameById('tpl_a')).toBe('base');
  byId.tpl_a = 'base-renamed';
  expect(await templateNameById('tpl_a')).toBe('base');
  invalidateTemplateName('tpl_a');
  expect(await templateNameById('tpl_a')).toBe('base-renamed');
  expect(selects).toBe(2);
});
