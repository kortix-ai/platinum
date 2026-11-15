// GET /v1/audit search input: `q` had no length bound, and both `q` and
// `action` reached LIKE with the caller's % and _ intact (`?action=%` matched
// every row; `?q=%` with a long run of `_` was an expensive pattern over the
// org's whole history). The DB is a stub that records the WHERE clause.
import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const wheres: any[] = [];
const chain = (rows: any[]) => {
  const b: any = {
    from() { return b; }, leftJoin() { return b; }, orderBy() { return b; },
    limit() { return b; }, offset() { return b; },
    where(w: any) { wheres.push(w); return b; },
    as() { return { matching: true }; },
    then(res: any, rej: any) { return Promise.resolve(rows).then(res, rej); },
  };
  return b;
};
const tx: any = {
  execute: async () => [],
  select: (proj: any) => chain(proj && 'n' in proj ? [{ n: 0 }] : []),
  transaction: async (fn: (t: any) => Promise<unknown>) => fn(tx),
};
mock.module('../db/client', () => ({
  db: { transaction: async (fn: (t: any) => Promise<unknown>) => fn(tx) },
  sql: {}, url: '',
}));

const { auditRoute, likeEscape, AUDIT_Q_MAX } = await import('./audit');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_a', orgRole: 'owner', userId: 'u' }); await next(); });
app.route('/', auditRoute);

beforeEach(() => { wheres.length = 0; });
const get = (q: string) => app.request(`/${q}`);
/** The bound parameters of the page query's WHERE. */
const params = () => dialect.sqlToQuery(wheres[0]).params;

/** Postgres LIKE with the default backslash escape, enough to show what a pattern matches. */
function pgLike(value: string, pattern: string): boolean {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    re += ch === '%' ? '[\\s\\S]*' : ch === '_' ? '[\\s\\S]' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(value);
}

test('likeEscape escapes %, _ and the backslash, nothing else', () => {
  expect(likeEscape('50%_off\\x')).toBe('50\\%\\_off\\\\x');
  expect(likeEscape('apikey.')).toBe('apikey.');
  expect(likeEscape('')).toBe('');
});

test('q over 100 characters is 400 bad_request, before any query; 100 is fine', async () => {
  expect(AUDIT_Q_MAX).toBe(100);
  const r = await get(`?q=${'a'.repeat(101)}`);
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).code).toBe('bad_request');
  expect(wheres.length).toBe(0);
  expect((await get(`?q=${'a'.repeat(100)}`)).status).toBe(200);
  // The bound is on the trimmed value, as the filter uses it.
  expect((await get(`?q=${encodeURIComponent(`  ${'a'.repeat(100)}  `)}`)).status).toBe(200);
});

test('q is a literal substring: % and _ in it no longer act as wildcards', async () => {
  await get(`?q=${encodeURIComponent('50%_OFF')}`);
  const p = params();
  expect(p).toContain('%50\\%\\_off%');
  expect(pgLike('promo 50%_off', '%50\\%\\_off%')).toBe(true);
  expect(pgLike('promo 50xyoff', '%50\\%\\_off%')).toBe(false);
});

test('?q=<key id> still finds that key (giga audit_trail): an id with _ matches itself', async () => {
  const kid = 'key_01K9ZQ3V7C8M2N4P6R8T0W2Y4A';
  await get(`?q=${kid.toLowerCase()}&limit=10`);
  const pattern = params().find((v) => typeof v === 'string' && v.startsWith('%')) as string;
  expect(pgLike(kid.toLowerCase(), pattern)).toBe(true);
  expect(pgLike(`apikey.created ${kid.toLowerCase()} x`, pattern)).toBe(true);
  expect(pgLike(kid.toLowerCase().replace('_', 'x'), pattern)).toBe(false);
});

test('?action= stays a prefix (giga: action=apikey., action=sandbox.create.no_capacity), metacharacters escaped', async () => {
  await get('?action=apikey.');
  expect(params()).toContain('apikey.%');
  for (const a of ['apikey.created', 'apikey.revoked']) expect(pgLike(a, 'apikey.%')).toBe(true);
  expect(pgLike('sandbox.create', 'apikey.%')).toBe(false);

  wheres.length = 0;
  await get('?action=sandbox.create.no_capacity');
  const p = params().find((v) => typeof v === 'string' && v.endsWith('%')) as string;
  expect(p).toBe('sandbox.create.no\\_capacity%');
  expect(pgLike('sandbox.create.no_capacity', p)).toBe(true);
  expect(pgLike('sandbox.create.noXcapacity', p)).toBe(false);

  wheres.length = 0;
  await get(`?action=${encodeURIComponent('%')}`);
  expect(params()).toContain('\\%%');
  expect(pgLike('apikey.created', '\\%%')).toBe(false);
});
