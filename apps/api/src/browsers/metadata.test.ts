// browsers/metadata.ts without a database: what a create may carry as metadata,
// what a list's metadata[key]=value query becomes, and the SQL it adds.
import { test, expect } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { MetadataBody, metadataFilter, metadataView, metadataWhere, METADATA_FILTER_MAX_KEYS } from './metadata';
import { browsers } from './schema';
import { METADATA_MAX_BYTES } from '../callerMetadata';

const ok = (m: unknown) => MetadataBody.safeParse(m).success;

test('metadata takes string tags within the sandbox metadata cap, and nothing else', () => {
  expect(ok({})).toBe(true);
  expect(ok({ owner: 'user_123', 'kortix.project': 'p:9', 'a-b_c': 'x y=z&w' })).toBe(true);
  expect(ok(Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, 'v'.repeat(300)])))).toBe(true);
  for (const bad of [
    null, [], 'owner=u1', { owner: 1 }, { owner: null }, { owner: '' }, { owner: { nested: 'x' } },
    { '': 'v' }, { 'my key': 'v' }, { 'a]b': 'v' }, { 'ü': 'v' }, { ['k'.repeat(65)]: 'v' }, { owner: 'v'.repeat(513) },
    Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 'v'])),
    Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(500)])),
  ]) expect([bad, ok(bad)]).toEqual([bad, false]);
  // The cap is the one sandboxes' metadata has.
  expect(METADATA_MAX_BYTES).toBe(16 * 1024);
});

test('a row with no tags reads {}', () => {
  expect(metadataView(null)).toEqual({});
  expect(metadataView(undefined)).toEqual({});
  expect(metadataView({ a: 'b' })).toEqual({ a: 'b' });
});

test('metadata[key]=value pairs become the match; other parameters are left alone', () => {
  expect(metadataFilter({})).toEqual({ match: {} });
  expect(metadataFilter({ limit: ['5'], offset: ['0'], regions: ['all'] })).toEqual({ match: {} });
  expect(metadataFilter({ 'metadata[owner]': ['u1'], 'metadata[kortix.project]': ['p 9&x'], limit: ['2'] }))
    .toEqual({ match: { owner: 'u1', 'kortix.project': 'p 9&x' } });
  const five = Object.fromEntries(Array.from({ length: METADATA_FILTER_MAX_KEYS }, (_, i) => [`metadata[k${i}]`, ['v']]));
  expect('match' in metadataFilter(five)).toBe(true);
});

test('a metadata parameter that cannot be honoured is an error, never dropped', () => {
  for (const q of [
    { metadata: ['u1'] }, { 'metadata[]': ['u1'] }, { 'metadata[a b]': ['u1'] }, { 'metadata[owner': ['u1'] },
    { 'metadata[owner]x': ['u1'] }, { 'metadata[owner]': [''] }, { 'metadata[owner]': ['a', 'b'] },
    { 'metadata[owner]': ['v'.repeat(513)] },
    Object.fromEntries(Array.from({ length: METADATA_FILTER_MAX_KEYS + 1 }, (_, i) => [`metadata[k${i}]`, ['v']])),
  ]) {
    const r = metadataFilter(q);
    expect([q, 'error' in r]).toEqual([q, true]);
  }
});

test('Hono hands the filter over decoded, brackets percent-encoded or not', async () => {
  const app = new Hono().get('/', (c) => c.json(metadataFilter(c.req.queries())));
  for (const qs of ['metadata[owner]=u%201&limit=2', 'metadata%5Bowner%5D=u%201', 'metadata%5Bowner%5D=u+1']) {
    expect(await (await app.request(`/?${qs}`)).json()).toEqual({ match: { owner: 'u 1' } });
  }
});

test('the match is one jsonb containment on the column, and no condition without one', () => {
  expect(metadataWhere(browsers.metadata, {})).toBeUndefined();
  const q = new PgDialect().sqlToQuery(metadataWhere(browsers.metadata, { owner: 'u1', team: 'a' })!);
  expect(q.sql).toBe('"browsers"."metadata" @> $1::jsonb');
  expect(q.params).toEqual(['{"owner":"u1","team":"a"}']);
});
