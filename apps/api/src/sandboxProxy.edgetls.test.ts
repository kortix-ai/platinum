import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

// The control plane's leg to a host edge over TLS (edgeTls.ts, flags.edge_tls). Drives the real
// preview handler (HTTP, WebSocket upgrade, raw TCP tunnel target) with the route lookup faked and
// a fake edge: one TLS listener serving a certificate made the way the host edge makes its own
// (apps/edge/src/cpTls.ts), beside a plain one.
//   - off: in clear, whatever the host published (the default, unchanged);
//   - prefer/require with the host's certificate: TLS to its port, body intact both ways;
//   - a certificate that does not match the pin: 502 edge-tls-unverified, the edge never sees a
//     byte of the request, and nothing is retried in clear;
//   - prefer without one: in clear, counted; require without one: 502, nothing dialled.
//
// Run on its own (CI does: one process per file): env and module mocks are process-global.

process.env.PT_SBX_DOMAIN = 'sbx-edgetls.example';

const { buildSelfSignedCert, certPem } = await import('../../edge/src/csr');
const { CP_TLS_NAME } = await import('../../edge/src/cpTls');
function identity() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const now = Date.now();
  const cert = certPem(buildSelfSignedCert(CP_TLS_NAME, privateKey, publicKey, { notBefore: now - 60_000, notAfter: now + 30 * 86400_000, serial: randomBytes(16) }));
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
const hostId = identity();   // what the edge serves
const other = identity();    // another host's certificate

// What the edge saw, per listener.
const seen = { tls: [] as string[], plain: [] as string[] };
const answer = async (kind: 'tls' | 'plain', req: Request) => {
  const body = req.method === 'POST' ? await req.text() : '';
  seen[kind].push(`${req.method} ${new URL(req.url).pathname} ${body.length}`);
  return new Response(`${kind}:${body.length}:${body.slice(0, 8)}`, { headers: { 'x-pt-edge-served': '1' } });
};
const tlsEdge = Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: hostId.cert, key: hostId.key }, fetch: (r) => answer('tls', r) });
const plainEdge = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (r) => answer('plain', r) });
process.env.PT_EDGE_PORT = String(plainEdge.port);

// The host row's published record (hosts.metadata.edgeTls), per test.
let published: { port: number; cert: string } | null = null;
const real = await import('./db/client');
const row = (id: string) => ({
  sbx_id: id, public_ip: '127.0.0.1', state: 'running', internal_ip: '10.42.0.3',
  org_id: 'org_edgetls', user_id: null, exposed_ports: [8080],
  metadata: { exposures: { '8080': { public: true, has_token: false, generation: 0, protocol: 'tcp', public_port: 30001 } } },
  internal_org: false, deleted_at: null, auto_resume: true,
  edge_tls: published,
});
mock.module('./db/client', () => ({
  ...real,
  sql: (_strings: TemplateStringsArray, ...values: unknown[]) => {
    const full = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    return Promise.resolve([row(full)]);
  },
  db: { execute: () => Promise.resolve([]) },
}));

const config = await import('./config');
const { proxySandboxRequest, resolveSandboxWebSocketUpgrade, resolveSandboxTcpUpstream } = await import('./sandboxProxy');
const { forgetPreviewRoute } = await import('./previewRouteCache');
const { edgeLegDiagnostics, _resetEdgeLegCounts } = await import('./edgeTls');

afterAll(() => { tlsEdge.stop(true); plainEdge.stop(true); });

let n = 0;
const short = () => `01kedgetts${String(++n).padStart(16, '0')}`; // ULID alphabet: no i, l, o, u
const hostFor = (s: string) => `8080-${s}.eu-west.sbx-edgetls.example`;
function setup(mode: 'off' | 'prefer' | 'require', pub: { port: number; cert: string } | null) {
  config.__setConfigValueForTest('flags.edge_tls', mode);
  published = pub;
  seen.tls = []; seen.plain = [];
  _resetEdgeLegCounts();
}
beforeEach(() => setup('off', null));
const get = (s: string) => proxySandboxRequest(new Request(`http://${hostFor(s)}/x`, { headers: { host: hostFor(s) } }));
const post = (s: string, body: string) => proxySandboxRequest(new Request(`http://${hostFor(s)}/up`, {
  method: 'POST', body, headers: { host: hostFor(s), 'content-type': 'text/plain', 'content-length': String(body.length) },
}));

test('off: in clear to the edge port, even for a host that published a certificate', async () => {
  setup('off', { port: tlsEdge.port!, cert: hostId.cert });
  const r = await get(short());
  expect(r.status).toBe(200);
  expect(await r.text()).toBe('plain:0:');
  expect(seen.tls).toEqual([]);
  expect(edgeLegDiagnostics()).toMatchObject({ mode: 'off', plainOff: 1, tls: 0 });
});

test('prefer, published: TLS to the pinned port, a 1 MiB body intact', async () => {
  setup('prefer', { port: tlsEdge.port!, cert: hostId.cert });
  const r = await get(short());
  expect(r.status).toBe(200);
  expect(await r.text()).toBe('tls:0:');
  const big = 'abcdefgh'.repeat(128 * 1024);
  const p = await post(short(), big);
  expect(p.status).toBe(200);
  expect(await p.text()).toBe(`tls:${big.length}:abcdefgh`);
  expect(seen.plain).toEqual([]);
  expect(seen.tls).toEqual(['GET /x 0', `POST /up ${big.length}`]);
  expect(edgeLegDiagnostics()).toMatchObject({ mode: 'prefer', tls: 2, plainNoCert: 0, tlsUnverified: 0 });
});

test('a certificate that does not match the pin: 502, nothing sent, never retried in clear', async () => {
  // The host's row pins `other`; the listener presents `hostId` (a MITM, or a key the row does not name).
  setup('prefer', { port: tlsEdge.port!, cert: other.cert });
  const r = await post(short(), 'secret-cookie-and-body');
  expect(r.status).toBe(502);
  expect(await r.text()).toContain('edge-tls-unverified');
  expect(seen.tls).toEqual([]);
  expect(seen.plain).toEqual([]);
  expect(edgeLegDiagnostics()).toMatchObject({ tls: 1, tlsUnverified: 1, plainNoCert: 0 });
});

test('a connection that ends mid-handshake (an edge restarting): 502, counted as failed, not as unverified', async () => {
  const resetter = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(sock) { sock.end(); }, data() {} } });
  try {
    setup('prefer', { port: resetter.port, cert: hostId.cert });
    const r = await get(short());
    expect(r.status).toBe(502);
    expect(await r.text()).toContain('edge-tls-handshake-failed');
    expect(seen.plain).toEqual([]);
    expect(edgeLegDiagnostics()).toMatchObject({ tls: 1, tlsUnverified: 0, tlsFailed: 1 });
  } finally { resetter.stop(true); }
});

test('prefer without a certificate: in clear, counted', async () => {
  setup('prefer', null);
  const r = await get(short());
  expect(r.status).toBe(200);
  expect(await r.text()).toBe('plain:0:');
  expect(edgeLegDiagnostics()).toMatchObject({ plainNoCert: 1, tls: 0 });
});

test('require without a certificate: 502 edge-tls-unavailable, nothing dialled', async () => {
  setup('require', null);
  const r = await get(short());
  expect(r.status).toBe(502);
  expect(await r.text()).toContain('edge-tls-unavailable');
  expect(seen.plain).toEqual([]);
  expect(edgeLegDiagnostics()).toMatchObject({ refusedNoCert: 1, plainOff: 0, plainNoCert: 0 });
});

test('WebSocket upgrade and TCP tunnel: wss:// to the pinned port with the pin, or refused under require', async () => {
  setup('require', { port: tlsEdge.port!, cert: hostId.cert });
  const s = short();
  const up = await resolveSandboxWebSocketUpgrade(new Request(`http://${hostFor(s)}/ws`, {
    headers: { host: hostFor(s), upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  }));
  expect(up.kind).toBe('upgrade');
  const data = (up as any).data;
  expect(data.upstreamUrl).toBe(`wss://127.0.0.1:${tlsEdge.port}/ws`);
  expect(data.upstreamTls).toEqual({ ca: hostId.cert, serverName: CP_TLS_NAME });
  data.release?.();

  const tcp = await resolveSandboxTcpUpstream(`sbx_${short()}`, 8080, 30001, '203.0.113.9');
  expect(tcp).toMatchObject({ ok: true, url: `wss://127.0.0.1:${tlsEdge.port}/`, tls: { ca: hostId.cert, serverName: CP_TLS_NAME } });

  setup('require', null);
  const s2 = short();
  forgetPreviewRoute(`sbx_${s2}`);
  const refused = await resolveSandboxWebSocketUpgrade(new Request(`http://${hostFor(s2)}/ws`, {
    headers: { host: hostFor(s2), upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  }));
  expect(refused.kind).toBe('response');
  expect((refused as any).response.status).toBe(502);
  expect(await resolveSandboxTcpUpstream(`sbx_${short()}`, 8080, 30001, '203.0.113.9')).toEqual({ ok: false, reason: 'edge-tls-unavailable' });
});
