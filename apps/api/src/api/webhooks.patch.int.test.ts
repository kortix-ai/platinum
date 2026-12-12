// A WEBHOOK UPDATE CHANGES ONLY THE FIELDS IT SENDS.
//
// #3186 moved the API to zod 4, which applies an inner .default() under
// .optional() (zod 3 did not). The update body reused the create schema's
// `events` (default ["*"]) as `.optional()`, so on main 4c8ca9086
// (2026-11-10):
//   - PATCH {} answered 200 and set events to ["*"] instead of 400
//     "nothing to update" (giga webhooks.create_validation, every lane run);
//   - PATCH {enabled: false} paused the webhook AND re-subscribed it to
//     every event.
// Everything goes through the real route against Postgres.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

// Loopback targets skip DNS (CI); the guard reads this once at module load.
process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';
process.env.PT_SECRETS_KEY = '5e'.repeat(32);
const { webhooksRoute, webhookPatchBody } = await import('./webhooks');

let pg: ReturnType<typeof postgres>;
let org = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: org, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/webhooks', webhooksRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM webhooks WHERE org_id = ${org}`;
  await cleanupOrg(pg, org);
  await pg.end();
});

const json = (method: string, body: unknown) =>
  ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function createHook(events: string[]): Promise<string> {
  const res = await app.request('/v1/webhooks', json('POST', { url: 'http://127.0.0.1:9/hook', events }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function eventsOf(id: string): Promise<string[]> {
  const [row] = await pg`SELECT events FROM webhooks WHERE id = ${id}`;
  return row.events;
}

dbTest('an empty update is refused and changes nothing', async () => {
  const id = await createHook(['sandbox.created']);
  const res = await app.request(`/v1/webhooks/${id}`, json('PATCH', {}));
  expect(res.status).toBe(400);
  expect(await eventsOf(id)).toEqual(['sandbox.created']);
});

dbTest('pausing and resuming a webhook keeps its events', async () => {
  const id = await createHook(['sandbox.created', 'sandbox.deleted']);
  for (const enabled of [false, true]) {
    const res = await app.request(`/v1/webhooks/${id}`, json('PATCH', { enabled }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { enabled: boolean }).enabled).toBe(enabled);
    expect(await eventsOf(id)).toEqual(['sandbox.created', 'sandbox.deleted']);
  }
});

dbTest('events still change when sent, and an empty list is refused', async () => {
  const id = await createHook(['sandbox.created']);
  const ok = await app.request(`/v1/webhooks/${id}`, json('PATCH', { events: ['sandbox.deleted'] }));
  expect(ok.status).toBe(200);
  expect(await eventsOf(id)).toEqual(['sandbox.deleted']);
  expect(webhookPatchBody.safeParse({ events: [] }).success).toBe(false);
});

dbTest('a create with no events listed still subscribes to every event', async () => {
  const res = await app.request('/v1/webhooks', json('POST', { url: 'http://127.0.0.1:9/all' }));
  expect(res.status).toBe(201);
  expect(await eventsOf(((await res.json()) as { id: string }).id)).toEqual(['*']);
});

dbTest('the update body never adds a field it was not sent', () => {
  expect(webhookPatchBody.parse({})).toEqual({});
  expect(webhookPatchBody.parse({ enabled: false })).toEqual({ enabled: false });
});
