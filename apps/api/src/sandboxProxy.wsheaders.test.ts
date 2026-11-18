// The CP's half of the WebSocket header contract: an upgrade to a preview
// carries what the client sent, as the HTTP path does, minus the platform's own
// headers and the handshake this hop makes itself.
//
// Until 2026-11-16 the CP (and the host edge, apps/edge/src/forwardHeaders.ts)
// forwarded an allowlist on upgrades: cookie, sec-websocket-protocol, origin,
// user-agent and the preview tokens. Measured on Dev with an echo server behind
// a preview URL: Authorization, a custom header, Accept-Language and
// X-Request-Id arrived on a GET and none of them on the upgrade, so an app that
// authenticates its socket by header refused every connection through a preview.
//
// Run on its own (CI does: one bun process per file): env and module mocks are process-global.
import { expect, mock, test } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx-dev.platinum.dev';
// No hint secret: the case where a client-supplied route hint would otherwise
// survive, because no CP-signed one overwrites it.
delete process.env.EDGE_HINT_SECRET;

const SBX_ID = 'sbx_01M7JQ83N6V83RM8SHTNNK2A6P';
const SHORT = SBX_ID.slice(4).toLowerCase();
const row = {
  sbx_id: SBX_ID, public_ip: '127.0.0.1', state: 'running', internal_ip: '10.42.1.16',
  org_id: 'org_wsheaders', user_id: null, exposed_ports: [8767], internal_org: false, deleted_at: null,
  metadata: { exposures: { '8767': { public: true, has_token: false, generation: 0 } } },
  auto_resume: true,
  app_port: 8767, app_org_id: 'org_wsheaders',
};
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: () => Promise.resolve([row]),
  db: { execute: () => Promise.resolve([]) },
}));

const { resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');

const HOST = `8767-${SHORT}.eu-west.sbx-dev.platinum.dev`;
const APP = {
  authorization: 'Basic Z2lnYTpwcm9iZQ==',
  'x-api-key': 'k1',
  'accept-language': 'de-CH',
  'x-request-id': 'rid-1',
  'sec-websocket-protocol': 'chat',
  origin: 'https://app.example',
  'user-agent': 'probe/1',
};
const HANDSHAKE = {
  host: HOST, connection: 'Upgrade', upgrade: 'websocket',
  'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
};

async function upstreamHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${HOST}/ws`, { headers: { ...HANDSHAKE, ...APP, ...extra } }));
  expect(r.kind).toBe('upgrade');
  if (r.kind !== 'upgrade') throw new Error(`not an upgrade: ${r.kind}`);
  return r.data.upstreamHeaders;
}

test('Authorization, an API key header and any custom header go on to the edge', async () => {
  const fwd = await upstreamHeaders();
  for (const [k, v] of Object.entries(APP)) expect(fwd[k], `${k} dropped on the upgrade`).toBe(v);
});

test('header-borne preview credentials still reach the edge token gate', async () => {
  const fwd = await upstreamHeaders({ 'x-pt-token': 't1', 'x-pt-preview-token': 't2', 'x-daytona-preview-token': 't3' });
  expect(fwd['x-pt-token']).toBe('t1');
  expect(fwd['x-pt-preview-token']).toBe('t2');
  expect(fwd['x-daytona-preview-token']).toBe('t3');
});

test('a client-supplied route hint and every other platform header stay at the CP', async () => {
  const forged = {
    'x-pt-route': 'eyJpZCI6InNieF9vdGhlciJ9', 'x-pt-route-sig': 'c2ln', 'x-pt-peer-ip': '203.0.113.9',
    'x-pt-tcp': '1', 'x-pt-tcp-claim': 'c', 'x-pt-activity': 'none', 'x-pt-something-new': 'v',
  };
  const fwd = await upstreamHeaders(forged);
  for (const h of Object.keys(forged)) expect(fwd[h], `${h} forwarded from the client`).toBeUndefined();
});

test('the handshake this hop makes itself is not passed on; Host is the edge host', async () => {
  const fwd = await upstreamHeaders({ 'proxy-authorization': 'Basic x', te: 'trailers' });
  for (const h of ['connection', 'upgrade', 'sec-websocket-version', 'sec-websocket-key', 'sec-websocket-extensions', 'proxy-authorization', 'te']) {
    expect(fwd[h], `${h} passed on`).toBeUndefined();
  }
  expect(fwd['host']).toBe(HOST);
});

test('the platform session is still filtered out of the cookie', async () => {
  const fwd = await upstreamHeaders({ cookie: '__Secure-pt.session_token=X; theirs=1' });
  expect(fwd['cookie']).toBe('theirs=1');
  expect('cookie' in (await upstreamHeaders({ cookie: '__Secure-pt.session_token=X' }))).toBe(false);
});

test('x-forwarded-* is the CP\'s, not the client\'s', async () => {
  const fwd = await upstreamHeaders({ 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', 'x-real-ip': '198.51.100.7' });
  expect(fwd['x-forwarded-host']).toBe(HOST);
  expect(fwd['x-forwarded-proto']).toBe('https');
  expect(fwd['x-forwarded-for']).toBe('198.51.100.7');
});
