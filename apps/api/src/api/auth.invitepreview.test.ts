// GET /v1/auth/orgs/invites/:id/preview is public (the login page reads it
// before the visitor signs in), so it is throttled per IP like the promo
// preview, and an id that is not an invitation id's shape is answered as not
// found before any query, with the very body an unknown well-formed id gets.
//
// Harness: the real authRoute over a stubbed DB that counts reads.

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { ulid } from 'ulid';

let reads = 0;
let rows: any[] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; }, orderBy() { return this; },
  limit() { reads++; return Promise.resolve(rows.shift() ?? []); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: async () => undefined }),
    delete: () => ({ where: async () => undefined }),
    execute: async () => [],
  },
  sql: {}, url: '',
}));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => {}, auditRaw: async () => {}, ctxActor: () => ({}) }));

const { authRoute, INVITE_ID_SHAPE } = await import('./auth');
const { __resetBucketsForTest } = await import('../rateLimit');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', undefined); await next(); });
app.route('/', authRoute);

let ipSeq = 0;
const preview = (id: string, ip = `203.0.113.${(++ipSeq % 250) + 1}`) =>
  app.request(`/orgs/invites/${encodeURIComponent(id)}/preview`, { headers: { 'x-pt-peer-ip': ip } });

beforeEach(() => { reads = 0; rows = []; __resetBucketsForTest(); });

const NOT_FOUND = { valid: false, status: 'not_found', expired: false };

describe('id shape', () => {
  test('a minted id is read, and a pending invite previews as before', async () => {
    const id = `inv_${ulid()}`;
    rows = [[{ id, email: 'new@example.com', role: 'admin', status: 'pending', organizationId: 'org_1', expiresAt: new Date(Date.now() + 3600_000) }], [{ name: 'Acme' }]];
    const r = await preview(id);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ valid: true, email: 'new@example.com', orgName: 'Acme', role: 'admin' });
    expect(reads).toBe(2);
  });

  test('a well-formed unknown id is read and answers not_found', async () => {
    const r = await preview(`inv_${ulid()}`);
    expect(await r.json()).toEqual(NOT_FOUND);
    expect(reads).toBe(1);
  });

  test('anything not shaped like an invitation id gets the same answer with no query', async () => {
    for (const id of ['foo', 'inv_', `inv_${'A'.repeat(125)}`, 'inv_abc-def', 'inv_a_b', 'INV_01ABC', 'mem_01ABC', "inv_x' OR '1'='1", 'x'.repeat(5000)]) {
      const r = await preview(id);
      expect(r.status, id.slice(0, 40)).toBe(200);
      expect(await r.json()).toEqual(NOT_FOUND);
    }
    expect(reads).toBe(0);
  });

  test('every id the dashboard opens (/^inv_[A-Za-z0-9]+$/) up to 128 characters passes', () => {
    for (const id of [`inv_${ulid()}`, 'inv_PREVIEW', 'inv_a', `inv_${'a'.repeat(124)}`]) expect(INVITE_ID_SHAPE.test(id)).toBe(true);
  });
});

describe('per-IP throttle', () => {
  test('20 previews from one IP, then 429 rate_limited; another IP is unaffected', async () => {
    const ip = '198.51.100.40';
    for (let i = 0; i < 20; i++) expect((await preview(`inv_${ulid()}`, ip)).status).toBe(200);
    const r = await preview(`inv_${ulid()}`, ip);
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ error: 'too many requests', code: 'rate_limited' });
    expect((await preview(`inv_${ulid()}`, '198.51.100.41')).status).toBe(200);
  });

  test('malformed ids spend the same tokens (a scanner is throttled too)', async () => {
    const ip = '198.51.100.42';
    for (let i = 0; i < 20; i++) await preview(`junk${i}`, ip);
    expect((await preview(`inv_${ulid()}`, ip)).status).toBe(429);
  });
});
