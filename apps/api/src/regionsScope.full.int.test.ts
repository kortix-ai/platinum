// GET /v1/regions with a scoped API key.
//
// The route is no resource group, so the /v1 scope gate (server.ts) graded it
// account-level and answered 403 insufficient_scope, required '*', to a
// `sandboxes:*` key, the same key that may create a sandbox in any region the
// list names (prod docs run, 2026-11-17). A key with read on a resource whose
// create takes `region` (sandboxes, templates, apps, browsers) may now list
// them; a key that places nothing still may not.
//
// Asserted through the WHOLE server with real pt_live_ keys: the decision is
// the /v1 scope middleware's, so a route-level harness would stub the gate it
// tests.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, cleanupOrg } from './test/factories';

process.env.PORT = '0';
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '', HOST = '';
const keyIds: string[] = [];
const tokens: Record<string, string> = {};

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function mintKey(scopes: string[], tag: string): Promise<string> {
  const pub = `rg${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(scopes)}, ${'regions-scope ' + tag})`;
  return token;
}
const regions = (token: string) => fetch(`http://127.0.0.1:${srv!.port}/v1/regions`, {
  headers: { authorization: `Bearer ${token}` },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  // One placeable host, so the list the keys read is not empty.
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 32, ram_total_mb = 65536, cpu_allocated = 0, ram_allocated_mb = 0,
                           gpu_total = 0, gpu_allocated = 0, proxy_reachable = true, last_heartbeat = now(),
                           metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1)
           WHERE id = ${HOST}`;
  tokens.full = await mintKey(['*'], 'f');
  tokens.sandboxes = await mintKey(['sandboxes:*'], 's');
  tokens.sandboxesRead = await mintKey(['sandboxes:read'], 'r');
  tokens.templates = await mintKey(['templates:read'], 't');
  tokens.volumes = await mintKey(['volumes:*'], 'v');
  tokens.secrets = await mintKey(['secrets:*'], 'k');
  srv = (await import('./server')).default as any;
});

afterAll(async () => {
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  try {
    await pg`DELETE FROM api_keys WHERE id = ANY(${keyIds}::text[])`;
    await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a full-access key lists the placeable region (the control)', async () => {
  const r = await regions(tokens.full!);
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body)).toBe(200);
  expect(body).toContainEqual(expect.objectContaining({ region: 'eu-west' }));
}, 30_000);

// The SDKs route a create naming a region, and every later call about a
// resource there, to the region's API host. Each row names it: the same origin
// a sandbox row in that region carries (apiOriginForRegion).
dbTest('each region names the API host that serves it (api_url)', async () => {
  const { apiOriginForRegion } = await import('./regions');
  const r = await regions(tokens.sandboxes!);
  const body = await r.json() as any[];
  expect(r.status, JSON.stringify(body)).toBe(200);
  expect(body.length).toBeGreaterThan(0);
  for (const row of body) expect(row.api_url).toBe(apiOriginForRegion(row.region));
  expect(body.find((x) => x.region === 'eu-west')?.api_url).toMatch(/^https?:\/\/[^/]+$/);
}, 30_000);

dbTest('a sandboxes:* key, and a sandboxes:read key, list the same regions', async () => {
  const want = await (await regions(tokens.full!)).json();
  for (const k of ['sandboxes', 'sandboxesRead'] as const) {
    const r = await regions(tokens[k]!);
    const body = await r.json();
    expect({ k, status: r.status, body }).toEqual({ k, status: 200, body: want });
  }
}, 30_000);

dbTest('a templates:read key lists them too: a template build takes a region', async () => {
  const r = await regions(tokens.templates!);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual(await (await regions(tokens.full!)).json());
}, 30_000);

dbTest('a key that places nothing (volumes, secrets) is refused, and told what it needs', async () => {
  for (const k of ['volumes', 'secrets'] as const) {
    const r = await regions(tokens[k]!);
    const body = await r.json() as any;
    expect({ k, status: r.status, code: body.code, required: body.required })
      .toEqual({ k, status: 403, code: 'insufficient_scope', required: 'sandboxes:read' });
    expect(body.error).toContain('sandboxes, templates, apps, browsers');
  }
}, 30_000);
