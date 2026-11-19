// THE REAL EDGE (src/server.ts), spawned, with its database going silent.
//
// kortix-ai/platinum#3249, prod eu-west, 2026-11-11. Prod had no route-hint
// secret, so every preview request was a Postgres lookup from the host.
// PlanetScale reset connections at 18:37:53 UTC; on two hosts a pooled query
// never got an answer and hung 490 s, and every preview on those hosts queued
// behind it until the CP gave up at 32 s (`502 upstream-closed-before-headers`).
//
// The fake Postgres here goes silent on a connection the way that one did:
// the query is accepted and nothing ever comes back. These pin what the edge
// does now:
//   1. a request that needs the database is a 503 `route-lookup-unavailable`
//      within the lookup deadline, never a hang;
//   2. a request carrying the CP's signed hint never touches the database, and
//      the key is derived from EDGE_HMAC_SECRET when EDGE_HINT_SECRET is unset
//      (prod's configuration);
//   3. once the database answers again, the edge serves from a fresh pool: the
//      dead connection is not reused.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { startFakePostgres, TEXT, JSONB, BOOL } from './fakePostgres.fixture';
import { ROUTE_HINT_LABEL } from './routeHint';

const HMAC_KEY = 'dbhang-test-edge-hmac-key-0123456789abcdef';
const HINT_KEY = createHmac('sha256', HMAC_KEY).update(ROUTE_HINT_LABEL).digest('hex');
const SHORT = '01k7eeeeeeeeeeeeeeeeeeeeee';
const LOOKUP_MS = 300;
const BREAKER_MS = 600;

let pg: ReturnType<typeof startFakePostgres>;
let hang = true;
let proc: ReturnType<typeof Bun.spawn>;
let port = 0;
let out = '';
const sandboxQueries = () => pg.queries.filter((q) => /FROM sandboxes/.test(q.sql)).length;

const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
/** A hint exactly as the CP's buildRouteHint signs it, with the derived key. */
async function hint(): Promise<Record<string, string>> {
  const payload = btoa(JSON.stringify({
    id: `sbx_${SHORT.toUpperCase()}`, internalIp: '10.42.0.9', ports: [8080], orgId: 'org_t',
    state: 'running', deleted: false, exposures: { '8080': { public: false, has_token: true } },
    autoResume: true, iat: Math.floor(Date.now() / 1000),
  }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HINT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
  return { 'x-pt-route': payload, 'x-pt-route-sig': toB64u(sig) };
}

async function ask(headers: Record<string, string> = {}): Promise<{ status: number; verdict: string | null; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    headers: { host: `8080-${SHORT}.eu-west.sbx.test`, ...headers },
    signal: AbortSignal.timeout(5_000),
  });
  await res.arrayBuffer();
  return { status: res.status, verdict: res.headers.get('x-pt-edge-verdict'), ms: performance.now() - t0 };
}

beforeAll(async () => {
  pg = startFakePostgres((sql) => {
    if (/FROM sandboxes/.test(sql)) {
      return {
        columns: [
          { name: 'id', type: TEXT }, { name: 'internal_ip', type: TEXT }, { name: 'exposed_ports', type: JSONB },
          { name: 'org_id', type: TEXT }, { name: 'deleted_at', type: TEXT }, { name: 'state', type: TEXT },
          { name: 'metadata', type: JSONB }, { name: 'host_id', type: TEXT }, { name: 'auto_resume', type: BOOL },
        ],
        rows: [[`sbx_${SHORT.toUpperCase()}`, '10.42.0.9', '[8080]', 'org_t', null, 'running',
          JSON.stringify({ exposures: { '8080': { public: false, has_token: true } } }), null, 't']],
      };
    }
    if (/token_revocations/.test(sql)) return { columns: [{ name: 'token', type: TEXT }], rows: [] };
    return { columns: [], rows: [] };
  }, { hangIf: (sql) => hang && /FROM sandboxes/.test(sql) });

  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  port = l.port; l.stop(true);
  proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${pg.port}/platinum`,
      // Prod's shape: no EDGE_HINT_SECRET, a real EDGE_HMAC_SECRET.
      EDGE_HMAC_SECRET: HMAC_KEY,
      EDGE_DB_LOOKUP_TIMEOUT_MS: String(LOOKUP_MS), EDGE_DB_BREAKER_MS: String(BREAKER_MS),
      CONTROL_PLANE_URL: 'http://127.0.0.1:9', ADMIN_TOKEN: 'dbhang-test-admin',
      PT_DIRECT_TCP: '0', AUTO_RESUME_MS: '1000',
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('[edge-proxy] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-proxy] listening on')) throw new Error(`edge did not start:\n${out}`);
});

afterAll(() => { proc?.kill(); pg?.stop(); });

test('the edge says where its hint key comes from: derived from EDGE_HMAC_SECRET on prod', () => {
  expect(out).toContain('[edge] route hints ON (derived from EDGE_HMAC_SECRET)');
});

test('a database that goes silent costs a fast 503, not a hung request (#3249)', async () => {
  const r = await ask();
  expect(r.status).toBe(503);
  expect(r.verdict).toBe('route-lookup-unavailable');
  expect(r.ms).toBeLessThan(LOOKUP_MS + 700);
  expect(pg.hung()).toBeGreaterThanOrEqual(1);
  expect(out).toContain('gave no answer in 300 ms');
});

test('while the breaker is open, a request that needs the database is shed at once', async () => {
  const before = sandboxQueries();
  const r = await ask();
  expect(r.verdict).toBe('route-lookup-unavailable');
  expect(r.ms).toBeLessThan(150);
  expect(sandboxQueries()).toBe(before);
});

test('a request with the CP signed hint is routed with no database query, database down or not', async () => {
  const before = sandboxQueries();
  const r = await ask(await hint());
  // Routed from the hint: a private port and no token is the gate's verdict.
  expect(r.status).toBe(404);
  expect(r.verdict).toBe('token-required');
  expect(r.ms).toBeLessThan(150);
  expect(sandboxQueries()).toBe(before);
});

test('once the database answers again, the edge serves from a fresh pool', async () => {
  hang = false;
  await Bun.sleep(BREAKER_MS + 50);
  const r = await ask();
  expect(r.status).toBe(404);
  expect(r.verdict).toBe('token-required');   // the row came back from the database
  expect(r.ms).toBeLessThan(1_000);
});
