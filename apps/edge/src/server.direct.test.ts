// THE REAL EDGE (src/server.ts), spawned, taking requests that did not come
// from its control plane.
//
// Measured 2026-10-23 from a laptop, with no CP in the path: every EU prod
// host edge answered a request for a real running sandbox from its own
// Postgres (`port-not-exposed` for an unexposed port, `no-such-sandbox` for a
// made-up id), and so did the edges of hosts that sandbox was NOT on. Two
// findings, both through the database route path that EU prod takes for
// every request (its edges have no route-hint secret):
//
//   1. the internet reaches :80 directly, past the CP's meter, caps and
//      cookie stripping (peerGate.ts);
//   2. a database route is not bound to this host, so host B resolves and
//      dials (or wakes) a sandbox placed on host A at an internal IP that on B
//      is nobody's, or another tenant's (hostBinding.ts).
//
// A fake Postgres (fakePostgres.fixture.ts) answers the edge's real queries.
// "The internet" is this machine's own non-loopback address: a connection to
// it arrives from it, which the edge cannot tell from any outside peer. No
// guest is dialled: the verdicts asserted are all the edge's own.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { startFakePostgres, TEXT, JSONB, BOOL } from './fakePostgres.fixture';

const HOST_A = 'host_64C819JXWMPWYE3FKG4AESPMMQ';   // the edge under test
const HOST_B = 'host_12592VNS37J85Q1PYZ4SWQCDK1';   // another host in the region
const HINT_KEY = 'direct-test-hint-key';
const HMAC_KEY = 'direct-test-edge-hmac-key-0123456789abcdef';
// Sandboxes in the fake database: [short id, host, state, exposures].
const ON_A = '01k7aaaaaaaaaaaaaaaaaaaaaa';          // running here, private 8080
const ON_B = '01k7bbbbbbbbbbbbbbbbbbbbbb';          // running on B, private 8080
const ON_B_STOPPED = '01k7cccccccccccccccccccccc';  // stopped on B, public 8080, auto-resume on
const UNPLACED = '01k7dddddddddddddddddddddd';      // no host at all
const ROWS: Record<string, { host: string | null; state: string; ip: string; exposures: object }> = {
  [ON_A]: { host: HOST_A, state: 'running', ip: '10.42.0.7', exposures: { '8080': { public: false } } },
  [ON_B]: { host: HOST_B, state: 'running', ip: '10.42.50.7', exposures: { '8080': { public: false } } },
  [ON_B_STOPPED]: { host: HOST_B, state: 'stopped', ip: '10.42.50.8', exposures: { '8080': { public: true } } },
  [UNPLACED]: { host: null, state: 'stopped', ip: '10.42.50.9', exposures: { '8080': { public: true } } },
};

const LAN = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;

let pg: ReturnType<typeof startFakePostgres>;
let cp: ReturnType<typeof Bun.serve>;
const resumes: string[] = [];
const sandboxQueries = () => pg.queries.filter((q) => /FROM sandboxes/.test(q.sql)).length;

type Edge = { port: number; proc: ReturnType<typeof Bun.spawn>; logs: () => string };
const edges: Edge[] = [];

async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}

async function spawnEdge(extra: Record<string, string>): Promise<Edge> {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${pg.port}/platinum`,
      EDGE_HINT_SECRET: HINT_KEY, EDGE_HMAC_SECRET: HMAC_KEY,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'direct-test-admin',
      PT_DIRECT_TCP: '0', AUTO_RESUME_MS: '1000',
      ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 800 && !out.includes('[edge-proxy] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-proxy] listening on')) throw new Error(`edge did not start:\n${out}`);
  const e = { port, proc, logs: () => out };
  edges.push(e);
  return e;
}

let gated: Edge, lanTrusted: Edge, audit: Edge, legacy: Edge, hostLegacyId: Edge;

beforeAll(async () => {
  if (!LAN) throw new Error('this test needs a non-loopback IPv4 address on this machine to stand in for an outside peer');
  pg = startFakePostgres((sql, params) => {
    if (/FROM sandboxes/.test(sql)) {
      const short = (params[0] ?? '').replace(/^sbx_/i, '').toLowerCase();
      const r = ROWS[short];
      return {
        columns: [
          { name: 'id', type: TEXT }, { name: 'internal_ip', type: TEXT }, { name: 'exposed_ports', type: JSONB },
          { name: 'org_id', type: TEXT }, { name: 'deleted_at', type: TEXT }, { name: 'state', type: TEXT },
          { name: 'metadata', type: JSONB }, { name: 'host_id', type: TEXT }, { name: 'auto_resume', type: BOOL },
        ],
        rows: r ? [[`sbx_${short.toUpperCase()}`, r.ip, '[8080]', 'org_t', null, r.state, JSON.stringify({ exposures: r.exposures }), r.host, 't']] : [],
      };
    }
    if (/token_revocations/.test(sql)) return { columns: [{ name: 'token', type: TEXT }], rows: [] };
    return { columns: [], rows: [] };
  });
  cp = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const p = new URL(req.url).pathname;
    if (p.endsWith('/resume')) resumes.push(p);
    return new Response('no', { status: 403 });
  } });
  [gated, lanTrusted, audit, legacy, hostLegacyId] = await Promise.all([
    // The CP is somewhere else (TEST-NET-1); this machine's LAN address is "the internet".
    spawnEdge({ EDGE_PEER_GATE: 'enforce', EDGE_TRUSTED_PEERS: '192.0.2.10', EDGE_HOST_ID: HOST_A }),
    // The LAN address IS the CP.
    spawnEdge({ EDGE_PEER_GATE: 'enforce', EDGE_TRUSTED_PEERS: `192.0.2.10, ${LAN}`, EDGE_HOST_ID: HOST_A }),
    spawnEdge({ EDGE_PEER_GATE: 'audit', EDGE_TRUSTED_PEERS: '192.0.2.10', EDGE_HOST_ID: HOST_A, EDGE_HOST_CHECK: 'audit' }),
    // An edge env from before this change: no gate, no host id.
    spawnEdge({}),
    // A legacy host's env names it HOST_ID; enforce with nothing to trust runs as audit.
    spawnEdge({ HOST_ID: HOST_A, EDGE_PEER_GATE: 'enforce' }),
  ]);
}, 30_000);  // five edges start here, and a busy machine needs more than the default 5 s
afterAll(() => { for (const e of edges) e.proc.kill(); cp?.stop(true); pg?.stop(); });

/** One raw request from `from` (an address of this machine); status and verdict. */
function send(port: number, host: string, from: string = '127.0.0.1', extra: Record<string, string> = {}): Promise<{ status: number; verdict: string | null }> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no response in 5 s: ${JSON.stringify(buf)}`)), 5_000);
    Bun.connect({ hostname: from, port, socket: {
      open(s) { s.write(`GET / HTTP/1.1\r\nhost: ${host}\r\n${Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`); },
      data(s, b) {
        buf += new TextDecoder().decode(b);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        clearTimeout(timer);
        const head = buf.slice(0, end);
        resolve({ status: Number(head.split(' ')[1]), verdict: head.match(/^x-pt-edge-verdict:\s*(.*)$/im)?.[1]?.trim() ?? null });
        s.end();
      },
      error(_s, e) { clearTimeout(timer); reject(e); },
    } }).catch(reject);
  });
}
const H = (short: string, port = 8080) => `${port}-${short}.eu-west.sbx.example.com`;

// ── 1. who may use :80 ──────────────────────────────────────────────────────

test('enforce: a request from outside is refused before the route lookup, and wakes nothing', async () => {
  const q = sandboxQueries(), r = resumes.length;
  expect(await send(gated.port, H(ON_A), LAN)).toEqual({ status: 404, verdict: 'peer-not-trusted' });
  // A stopped sandbox with a public port and auto-resume on: unfixed, this
  // request reached the gate and POSTed /resume.
  expect(await send(gated.port, H(ON_B_STOPPED), LAN)).toEqual({ status: 404, verdict: 'peer-not-trusted' });
  expect(await send(gated.port, '127.0.0.1', LAN)).toEqual({ status: 404, verdict: 'peer-not-trusted' });
  await Bun.sleep(100);
  expect(sandboxQueries()).toBe(q);
  expect(resumes.length).toBe(r);
  expect(gated.logs()).toContain(`[edge-peer] untrusted peer ${LAN} → ${H(ON_A)}: refused`);
  expect(gated.logs()).toContain('[edge-peer] peer gate ENFORCED: loopback + 192.0.2.10');
});

test('enforce: loopback and the trusted CP address are judged exactly as before', async () => {
  // The deploy gate's probe (deploy-hosts.sh, restart-edge-proxy.sh).
  expect(await send(gated.port, '127.0.0.1')).toEqual({ status: 404, verdict: 'host-format' });
  // Routed from the database and judged: a private port without a token.
  expect(await send(gated.port, H(ON_A))).toEqual({ status: 404, verdict: 'token-required' });
  expect(await send(lanTrusted.port, H(ON_A), LAN)).toEqual({ status: 404, verdict: 'token-required' });
  expect(lanTrusted.logs()).not.toContain('[edge-peer] untrusted');
});

test('audit: an outside request is served as before and logged; nothing is refused', async () => {
  expect(await send(audit.port, H(ON_A), LAN)).toEqual({ status: 404, verdict: 'token-required' });
  expect(audit.logs()).toContain(`[edge-peer] untrusted peer ${LAN} → ${H(ON_A)}: served (EDGE_PEER_GATE=audit)`);
  expect(audit.logs()).toContain('[edge-peer] peer gate audit (logged, not refused): loopback + 192.0.2.10');
});

test('ROLLOUT: an edge env without EDGE_PEER_GATE serves any peer, as today; enforce with nothing to trust runs as audit', async () => {
  expect(await send(legacy.port, H(ON_A), LAN)).toEqual({ status: 404, verdict: 'token-required' });
  expect(legacy.logs()).toContain('[edge-peer] peer gate off (EDGE_PEER_GATE unset)');
  expect(legacy.logs()).not.toContain('[edge-peer] untrusted');
  expect(await send(hostLegacyId.port, H(ON_A), LAN)).toEqual({ status: 404, verdict: 'token-required' });
  expect(hostLegacyId.logs()).toContain('would refuse the control plane: running as audit');
});

// ── 2. a database route must be on this host ────────────────────────────────

test('a sandbox placed on another host is refused, not dialled at its internal IP here', async () => {
  // Unfixed: `token-required` — resolved, judged, and with a token it would
  // have been dialled at 10.42.50.7 on THIS host.
  expect(await send(gated.port, H(ON_B))).toEqual({ status: 404, verdict: 'sandbox-not-on-this-host' });
  expect(await send(gated.port, H(UNPLACED))).toEqual({ status: 404, verdict: 'sandbox-not-on-this-host' });
  expect(gated.logs()).toContain(`[edge] ${H(ON_B)} placed on ${HOST_B}, not ${HOST_A}: refused`);
  expect(gated.logs()).toContain(`[edge] host check enforce for ${HOST_A}`);
});

test('a stopped sandbox on another host is not woken from here', async () => {
  const r = resumes.length;
  // Unfixed: the edge POSTed /resume for it and ended `not-running`.
  expect(await send(gated.port, H(ON_B_STOPPED))).toEqual({ status: 404, verdict: 'sandbox-not-on-this-host' });
  await Bun.sleep(100);
  expect(resumes.length).toBe(r);
});

test('the legacy HOST_ID names the host too', async () => {
  expect(await send(hostLegacyId.port, H(ON_B))).toEqual({ status: 404, verdict: 'sandbox-not-on-this-host' });
  expect(await send(hostLegacyId.port, H(ON_A))).toEqual({ status: 404, verdict: 'token-required' });
});

test('EDGE_HOST_CHECK=audit serves it and logs; an edge with no host id routes as before and says so at start', async () => {
  expect(await send(audit.port, H(ON_B))).toEqual({ status: 404, verdict: 'token-required' });
  expect(audit.logs()).toContain(`[edge] ${H(ON_B)} placed on ${HOST_B}, not ${HOST_A}: served (EDGE_HOST_CHECK=audit)`);
  expect(await send(legacy.port, H(ON_B))).toEqual({ status: 404, verdict: 'token-required' });
  expect(legacy.logs()).toContain('[edge] host check OFF: no EDGE_HOST_ID');
});

test('a CP route hint is not a database route: the CP signed it for the host it dialled', async () => {
  const toB64u = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const payload = btoa(JSON.stringify({
    id: `sbx_${ON_B.toUpperCase()}`, internalIp: '10.42.0.9', ports: [8080], orgId: 'org_t', state: 'running',
    deleted: false, iat: Math.floor(Date.now() / 1000), exposures: { '8080': { public: false } },
  }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HINT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = toB64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
  const q = sandboxQueries();
  expect(await send(gated.port, H(ON_B), '127.0.0.1', { 'x-pt-route': payload, 'x-pt-route-sig': sig }))
    .toEqual({ status: 404, verdict: 'token-required' });
  expect(sandboxQueries()).toBe(q);
});
