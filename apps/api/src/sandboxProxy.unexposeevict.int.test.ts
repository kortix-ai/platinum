// A revoked preview URL stops working the moment the revoke returns, even when
// this CP routed the sandbox a moment ago.
//
// The preview proxy caches each sandbox's route (with its exposures) for
// ROUTE_CACHE_TTL_MS, and the token check reads the generation from that route.
// Nothing dropped the entry on an unexpose, so a URL whose generation the
// unexpose had just killed kept working for up to a second (lane 2026-11-19
// 23:07:31, browsers.lifecycle: the CDP URL answered 200 right after
// POST /cdp-url {rotate}, from a route cached 0.85 s before). A private flip had
// the same window the other way: a cached public route served without a token.
//
// Real Postgres, the real expose/unexpose routes, the real resolver. Every step
// runs well inside one cache TTL of the request before it.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

process.env.PT_SBX_DOMAIN = 'sbx.test';
const { sandboxesRoute } = await import('./api/sandboxes');
const { resolveSandboxWebSocketUpgrade, ROUTE_CACHE_TTL_MS } = await import('./sandboxProxy');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '', TPL = '';
const SBXS: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null, userId: null, scopes: null });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

async function box(): Promise<string> {
  const id = await makeSandbox(pg!, { orgId: ORG, templateId: TPL, hostId: HOST }, { id: `sbx_${ulid()}`, state: 'running' });
  SBXS.push(id);
  await pg!`UPDATE sandboxes SET internal_ip = '10.42.9.9' WHERE id = ${id}`;
  return id;
}
async function expose(id: string, port: number, isPublic: boolean): Promise<string | null> {
  const r = await app.request(`/v1/sandboxes/${id}/expose`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port, public: isPublic, ...(isPublic ? {} : { ttl_seconds: 600 }) }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as any).token ?? null;
}
async function unexpose(id: string, port: number) {
  expect((await app.request(`/v1/sandboxes/${id}/expose/${port}`, { method: 'DELETE' })).status).toBe(200);
}
const verdictOf = async (id: string, port: number, token: string | null) => {
  const host = `${port}-${id.slice(4).toLowerCase()}.sbx.test`;
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}/${token ? '?t=' + token : ''}`, { headers: { host } }));
  if (r.kind === 'upgrade') return 'upgrade';
  return `${r.response.status} ${(await r.response.text()).match(/(token-required|bad-token|port-not-exposed|no-such-sandbox)/)?.[1] ?? '?'}`;
};
/** Run `steps` and fail if they took long enough for the cache to expire on its own. */
async function withinOneTtl(steps: () => Promise<void>) {
  const t0 = Date.now();
  await steps();
  expect(Date.now() - t0).toBeLessThan(ROUTE_CACHE_TTL_MS);
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
});
afterAll(async () => {
  if (!pg) return;
  try {
    for (const id of SBXS) {
      await pg`DELETE FROM host_commands WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`.catch(() => {});
      await pg`DELETE FROM sandboxes WHERE id = ${id}`;
    }
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('an unexposed port refuses the URL it routed a moment ago, and a re-expose (rotate) refuses it too', async () => {
  const id = await box();
  const old = await expose(id, 8080, false);
  expect(old).toBeTruthy();
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, old)).toBe('upgrade');          // routes, and caches the route
    await unexpose(id, 8080);
    expect(await verdictOf(id, 8080, old)).toBe('404 port-not-exposed');
  });
  // The rotate: unexpose, then expose again at the next generation.
  const fresh = await expose(id, 8080, false);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, fresh)).toBe('upgrade');
    await unexpose(id, 8080);
    const next = await expose(id, 8080, false);
    expect(await verdictOf(id, 8080, fresh)).toBe('404 bad-token');
    expect(await verdictOf(id, 8080, next)).toBe('upgrade');
  });
}, 60_000);

dbTest('a port flipped private refuses a tokenless request it served public a moment ago', async () => {
  const id = await box();
  await expose(id, 8080, true);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 8080, null)).toBe('upgrade');
    await expose(id, 8080, false);
    expect(await verdictOf(id, 8080, null)).toBe('404 token-required');
  });
}, 60_000);

dbTest('a newly exposed port is served at once, not after the cached route expires', async () => {
  const id = await box();
  await expose(id, 8080, true);
  await withinOneTtl(async () => {
    expect(await verdictOf(id, 9090, null)).toBe('404 port-not-exposed');   // caches a route without 9090
    await expose(id, 9090, true);
    expect(await verdictOf(id, 9090, null)).toBe('upgrade');
  });
}, 60_000);
