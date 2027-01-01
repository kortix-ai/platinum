// A create forwarded to the region it names is audited once, by that region.
//
// regionalCreate (browsers) and the sandbox create hand a create naming another region to
// forwardCreateToRegion; the local handler never runs. The /v1/* audit safety net (audit.ts
// auditSafetyNet) writes `unaudited_mutation` for any mutating request nothing here audited, while
// the owner region's handler writes the real row (browser.create, sandbox.create). So the forwarding
// region must not add a second one. A forward that got a 5xx may never have reached the owner's API
// (a gateway between the regions), so the net here still records that one.
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const inserted: any[] = [];
const fakeDb: any = {
  execute: async () => [],
  insert: () => ({ values: (v: any) => { inserted.push(...(Array.isArray(v) ? v : [v])); return Promise.resolve(); } }),
};
mock.module('./db/client', () => ({ db: fakeDb, sql: {}, url: '' }));
mock.module('./db/global', () => ({
  dbGlobal: fakeDb, sqlGlobal: {}, GLOBAL_DB_IS_SEPARATE: false,
  onGlobalDbRecovered: () => {}, globalDbBreaker: () => null, inGlobalHalf: async (t: any, f: any) => f(t),
}));

/** The owner region: answers the create with whatever status the body asks for. */
const owner = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const { want } = await req.json() as { want: number };
  if (want === 502) return new Response('bad gateway', { status: 502 });
  return Response.json(want === 201 ? { id: 'brw_owner' } : { code: 'invalid_request' }, { status: want });
} });
afterAll(() => owner.stop(true));

const { auditSafetyNet, flushAudit } = await import('./audit');
const { forwardCreateToRegion } = await import('./crossRegionProxy');

const app = new Hono();
app.use('/v1/*', async (c: any, next) => { c.set('auth', { orgId: 'org_audit_fixture', apiKeyId: 'key_audit_fixture', role: 'org' }); await next(); });
app.use('/v1/*', auditSafetyNet);
app.post('/v1/browsers', (c) => forwardCreateToRegion(c, owner.url.origin));
app.post('/v1/sandboxes', (c) => forwardCreateToRegion(c, owner.url.origin));

const create = (path: string, want: number) => app.request(path, {
  method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' }, body: JSON.stringify({ want }),
});
const stray = async () => { await flushAudit?.(); return inserted.filter((r) => r.action === 'unaudited_mutation'); };

beforeEach(() => { inserted.length = 0; });

test('a create the owner region made writes no unaudited_mutation row here', async () => {
  for (const path of ['/v1/browsers', '/v1/sandboxes']) {
    const r = await create(path, 201);
    expect(r.status).toBe(201);
    expect(r.headers.get('x-pt-served-by')).toBe(owner.url.origin);
  }
  expect(await stray()).toEqual([]);
});

test('a create the owner region refused (4xx) writes no row here: the owner answered it', async () => {
  const r = await create('/v1/browsers', 400);
  expect(r.status).toBe(400);
  expect(await stray()).toEqual([]);
});

test('a 5xx that may never have reached the owner is still recorded here', async () => {
  const r = await create('/v1/browsers', 502);
  expect(r.status).toBe(502);
  const rows = await stray();
  expect(rows.length).toBe(1);
  expect(String(rows[0].resourceId)).toContain('POST /v1/browsers');
});
