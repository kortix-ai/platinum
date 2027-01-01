// GET /v1/runtimes, /v1/capacity and /v1/gpu/capacity with a scoped API key.
//
// None of the three is a resource group, so the /v1 scope gate (server.ts)
// graded them account-level and answered 403 insufficient_scope, required '*',
// to a `sandboxes:*` key: the key could create a sandbox but not ask which
// runtime it may pick or which shape would place (prod docs run, 2026-11-17;
// /v1/regions was the same gap, regionsScope.full.int.test.ts). They are what
// a sandbox create consults, so read on `sandboxes` now lists them; a key with
// no sandboxes grant still may not.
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
const ROUTES = ['/v1/runtimes', '/v1/capacity', '/v1/gpu/capacity'] as const;

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function mintKey(scopes: string[], tag: string): Promise<string> {
  const pub = `pm${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(scopes)}, ${'placement-scope ' + tag})`;
  return token;
}
const get = (path: string, token: string, method = 'GET') => fetch(`http://127.0.0.1:${srv!.port}${path}`, {
  method, headers: { authorization: `Bearer ${token}` },
});

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  // One general-pool host with room, so the capacity the keys read is not zero.
  HOST = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total = 32, ram_total_mb = 65536, disk_total_gb = 500, cpu_allocated = 0, ram_allocated_mb = 0,
                           gpu_total = 0, gpu_allocated = 0, proxy_reachable = true, last_heartbeat = now(),
                           metadata = jsonb_build_object('cpu_used_pct', 1, 'mem_used_pct', 1)
           WHERE id = ${HOST}`;
  tokens.full = await mintKey(['*'], 'f');
  tokens.sandboxes = await mintKey(['sandboxes:*'], 's');
  tokens.sandboxesRead = await mintKey(['sandboxes:read'], 'r');
  tokens.templates = await mintKey(['templates:*'], 't');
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

dbTest('a full-access key reads all three (the control)', async () => {
  for (const path of ROUTES) {
    const r = await get(path, tokens.full!);
    const body = await r.json() as any;
    expect({ path, status: r.status }, JSON.stringify(body)).toEqual({ path, status: 200 });
  }
  const rt = await (await get('/v1/runtimes', tokens.full!)).json() as any;
  expect(rt.runtimes).toContainEqual(expect.objectContaining({ key: 'microvm' }));
  const cap = await (await get('/v1/capacity', tokens.full!)).json() as any;
  expect(cap.cpu.free).toBeGreaterThan(0);
}, 30_000);

dbTest('a sandboxes:* key, and a sandboxes:read key, read the same answer as the full key', async () => {
  for (const path of ROUTES) {
    const want = await (await get(path, tokens.full!)).json();
    for (const k of ['sandboxes', 'sandboxesRead'] as const) {
      const r = await get(path, tokens[k]!);
      const body = await r.json();
      expect({ path, k, status: r.status, body }).toEqual({ path, k, status: 200, body: want });
    }
  }
}, 30_000);

dbTest('HEAD is graded the same as GET', async () => {
  for (const path of ROUTES) {
    expect({ path, status: (await get(path, tokens.sandboxesRead!, 'HEAD')).status }).toEqual({ path, status: 200 });
    expect({ path, status: (await get(path, tokens.volumes!, 'HEAD')).status }).toEqual({ path, status: 403 });
  }
}, 30_000);

dbTest('a key with no sandboxes grant (templates, volumes, secrets) is refused, and told it needs sandboxes:read', async () => {
  for (const path of ROUTES) {
    for (const k of ['templates', 'volumes', 'secrets'] as const) {
      const r = await get(path, tokens[k]!);
      const body = await r.json() as any;
      expect({ path, k, status: r.status, code: body.code, required: body.required })
        .toEqual({ path, k, status: 403, code: 'insufficient_scope', required: 'sandboxes:read' });
    }
  }
}, 30_000);

dbTest('GET /v1/gpu/capacity counts a host, and its model, only while its agent lists its GPUs, as placement does', async () => {
  const read = async () => await (await get('/v1/gpu/capacity', tokens.full!)).json() as any;
  const total = async () => (await read()).gpuTotal as number;
  const none = await total();
  try {
    for (const [gpus, counted] of [[null, 0], [[], 0], [[{ bdf: '0000:01:00.0', model: '10de:2330', state: 'free' }], 2]] as const) {
      await pg!`UPDATE hosts SET gpu_total = 2, metadata = metadata || ${pg!.json({ gpus } as any)} WHERE id = ${HOST}`;
      expect([gpus, await total() - none]).toEqual([gpus, counted]);
      const h100 = (await read()).models.filter((m: any) => m.type === 'h100');
      expect(h100).toEqual(counted ? [{ type: 'h100', total: 2, allocated: 0, free: 2, price_usd_hour: 0, price_usd_hour_min: 0, price_usd_hour_max: 0 }] : []);
    }
  } finally {
    await pg!`UPDATE hosts SET gpu_total = 0, metadata = metadata - 'gpus' WHERE id = ${HOST}`;
  }
}, 30_000);

dbTest('GET /v1/gpu/capacity: a host with more GPUs booked than it has takes none of another host\'s free ones, in the total as in the models', async () => {
  const read = async () => await (await get('/v1/gpu/capacity', tokens.full!)).json() as any;
  const free = (b: any) => [b.gpuFree, b.models.find((m: any) => m.type === 'h100')?.free ?? 0];
  const gpus = pg!.json({ gpus: [{ bdf: '0000:01:00.0', model: '10de:2330', state: 'free' }] } as any);
  const [total, h100] = free(await read());
  const other = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  try {
    await pg!`UPDATE hosts SET gpu_total = 1, gpu_allocated = 2, metadata = metadata || ${gpus} WHERE id = ${HOST}`; // one in use was quarantined
    await pg!`UPDATE hosts SET gpu_total = 5, gpu_allocated = 0, metadata = metadata || ${gpus} WHERE id = ${other}`;
    expect(free(await read())).toEqual([total + 5, h100 + 5]);
  } finally {
    await pg!`UPDATE hosts SET gpu_total = 0, gpu_allocated = 0, metadata = metadata - 'gpus' WHERE id = ${HOST}`;
    await pg!`DELETE FROM host_events WHERE host_id = ${other}`;
    await pg!`DELETE FROM hosts WHERE id = ${other}`;
  }
}, 30_000);
