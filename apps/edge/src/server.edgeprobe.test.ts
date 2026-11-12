// THE CP'S EDGE PROBE (edgeProbe.ts) AGAINST THE REAL EDGE (server.ts).
//
// kortix-ai/platinum#3249: the CP's probe sent `GET /` with no sandbox Host,
// which the edge answers from its Host parser before any route lookup, so two
// edges that hung every preview for 17 min passed it in 2 ms. The probe now
// names a sandbox and carries a hint signed with the CP's key. These pin what
// each edge state answers, because the CP's reconciler reads exactly these:
//   keys agree (prod after #3249)        → port-not-exposed, no database query
//   keys differ (the drift that caused it) → no-such-sandbox, from the database
//   keys differ and the database is silent → route-lookup-unavailable, fast
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { startFakePostgres, TEXT } from './fakePostgres.fixture';
import { edgeProbeHeaders, edgeRouteSourceOf, edgeProbeHost, EDGE_PROBE_PORT, EDGE_PROBE_SHORT_ID } from './edgeProbe';
import { resolveRouteHintSecret, decodeRouteHint } from './routeHint';
import { parseSandboxHost } from './sandboxHost';

const HMAC_KEY = 'edgeprobe-test-edge-hmac-key-0123456789abcdef';
const CP_KEY = resolveRouteHintSecret({ EDGE_HMAC_SECRET: HMAC_KEY });

const answer = (sql: string) => (/token_revocations/.test(sql)
  ? { columns: [{ name: 'token', type: TEXT }], rows: [] }
  : { columns: [{ name: 'id', type: TEXT }], rows: [] });   // no sandbox row: the probe's id never exists
let healthy: ReturnType<typeof startFakePostgres>;
let silent: ReturnType<typeof startFakePostgres>;
const procs: ReturnType<typeof Bun.spawn>[] = [];

async function spawnEdge(pgPort: number, extra: Record<string, string>): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = l.port; l.stop(true);
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port), DATABASE_URL: `postgres://edge:edge@127.0.0.1:${pgPort}/platinum`,
      EDGE_HMAC_SECRET: HMAC_KEY, EDGE_DB_LOOKUP_TIMEOUT_MS: '300',
      CONTROL_PLANE_URL: 'http://127.0.0.1:9', ADMIN_TOKEN: 'edgeprobe-test-admin', PT_DIRECT_TCP: '0',
      ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  procs.push(proc);
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('[edge-proxy] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-proxy] listening on')) throw new Error(`edge did not start:\n${out}`);
  return port;
}

/** One probe exactly as hostHealth.ts edgeAnswersAt sends it. */
async function probe(port: number): Promise<{ status: number; verdict: string | null; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/`, { headers: await edgeProbeHeaders(CP_KEY), redirect: 'manual', signal: AbortSignal.timeout(4_000) });
  await res.arrayBuffer();
  return { status: res.status, verdict: res.headers.get('x-pt-edge-verdict'), ms: performance.now() - t0 };
}

let agree = 0, drifted = 0, driftedSilent = 0;
beforeAll(async () => {
  healthy = startFakePostgres(answer);
  silent = startFakePostgres(answer, { hangIf: (sql) => /FROM sandboxes/.test(sql) });
  [agree, drifted, driftedSilent] = await Promise.all([
    spawnEdge(healthy.port, {}),                                         // prod after #3249: derived key on both ends
    spawnEdge(healthy.port, { EDGE_HINT_SECRET: 'a-different-key' }),    // the host's key differs from the CP's
    spawnEdge(silent.port, { EDGE_HINT_SECRET: 'a-different-key' }),     // ...and its database goes silent
  ]);
});
afterAll(() => { for (const p of procs) p.kill(); healthy?.stop(); silent?.stop(); });

test('the probe is a sandbox request: the edge parses its Host, and its hint names that sandbox', async () => {
  expect(parseSandboxHost(edgeProbeHost())).toEqual({ port: EDGE_PROBE_PORT, shortId: EDGE_PROBE_SHORT_ID });
  const h = await edgeProbeHeaders(CP_KEY);
  const j = await decodeRouteHint(h['x-pt-route']!, h['x-pt-route-sig']!, EDGE_PROBE_SHORT_ID, { secret: CP_KEY });
  expect(j?.ports).toEqual([]);
  expect(j?.autoResume).toBe(false);
  // No key, no hint: the probe still names the sandbox and takes the database path.
  const bare = await edgeProbeHeaders('');
  expect(bare['x-pt-route']).toBeUndefined();
  expect(bare.host).toBe(edgeProbeHost());
});

test('keys agree: the edge routes the probe from the hint, with no database query', async () => {
  const before = healthy.queries.filter((q) => /FROM sandboxes/.test(q.sql)).length;
  const r = await probe(agree);
  expect([r.status, r.verdict]).toEqual([404, 'port-not-exposed']);
  expect(edgeRouteSourceOf(r.verdict)).toBe('hint');
  expect(healthy.queries.filter((q) => /FROM sandboxes/.test(q.sql)).length).toBe(before);
});

test('keys differ: the edge refuses the hint and asks its database (the #3249 drift)', async () => {
  const r = await probe(drifted);
  expect([r.status, r.verdict]).toEqual([404, 'no-such-sandbox']);
  expect(edgeRouteSourceOf(r.verdict)).toBe('db');
});

test('keys differ and the database is silent: a fast 503 the CP reads as db-unavailable, not a timeout', async () => {
  const r = await probe(driftedSilent);
  expect([r.status, r.verdict]).toEqual([503, 'route-lookup-unavailable']);
  expect(edgeRouteSourceOf(r.verdict)).toBe('db-unavailable');
  expect(r.ms).toBeLessThan(1_500);
});
