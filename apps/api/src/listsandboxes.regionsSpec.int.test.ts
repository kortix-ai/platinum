// GET /v1/sandboxes with a region down answers what its OpenAPI entry says: no field, and no header, the entry lacks.
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';

process.env.PT_REGION = 'eu-west';   // read when cpRegion loads, so before any import below
process.env.PT_REGIONAL_API = '1';
const { __setConfigValueForTest, K } = await import('./config');
const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, cleanupOrg } = await import('./test/factories');
const { sandboxesRoute } = await import('./api/sandboxes');
const { generateOpenApi } = await import('./openapi/generate');

let pg: ReturnType<typeof postgres>;
let orgId = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, role: 'org', scopes: ['*'] }); await next(); });
app.route('/v1/sandboxes', sandboxesRoute);
const realFetch = globalThis.fetch;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  orgId = await makeOrg(pg);
  __setConfigValueForTest(K.REGIONS, {
    'eu-west': { label: 'EU', datacenters: ['eu-west'] },
    'us-east': { label: 'US', datacenters: ['us-east'], api_origin: 'https://us.example.test' },
  });
  __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { regions: ['us-east'] } });
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  if (!pg) return;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** Where `value` is not what `schema` says; a field the schema does not name counts. */
function mismatches(schema: any, value: any, at = 'answer'): string[] {
  const type = Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (type !== schema.type) return [`${at} is ${type}, not ${schema.type}`];
  if (type === 'array') return value.flatMap((v: any, i: number) => mismatches(schema.items, v, `${at}[${i}]`));
  if (type !== 'object') return [];
  return [
    ...(schema.required ?? []).filter((k: string) => !(k in value)).map((k: string) => `${at}.${k} is missing`),
    ...Object.entries(value).flatMap(([k, v]) => (schema.properties[k] ? mismatches(schema.properties[k], v, `${at}.${k}`) : [`${at}.${k} is not documented`])),
  ];
}

dbTest('the answer with a region down is the documented one, in both shapes', async () => {
  const ok = (generateOpenApi(app) as any).paths['/v1/sandboxes'].get.responses['200'];
  const [paged, bare] = ok.content['application/json'].schema.oneOf;
  for (const down of [true, false]) {
    globalThis.fetch = (async () => (down ? new Response('', { status: 503 }) : Response.json({ rows: [], total: 0, has_more: false }))) as any;
    for (const [query, schema] of [['?paginated=true', paged], ['', bare]] as const) {
      const res = await app.request(`/v1/sandboxes${query}`), body = await res.json() as any;
      expect(res.status).toBe(200);
      expect(mismatches(schema, body), query).toEqual([]);
      if (query) expect(body.regions).toEqual({ asked: ['us-east'], unavailable: down ? [{ region: 'us-east', error: '503' }] : [] });
      // For a bare array the header is all there is.
      expect(res.headers.get('x-pt-unavailable-regions')).toBe(down ? 'us-east' : null);
    }
  }
  expect(ok.headers['x-pt-unavailable-regions'].schema).toEqual({ type: 'string' });
  // The committed spec, which the SDK types come from, says the same.
  const committed = await Bun.file(new URL('../openapi.codegen.json', import.meta.url)).json();
  expect(committed.paths['/v1/sandboxes'].get.responses['200']).toEqual(ok);
});
