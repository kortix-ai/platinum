// The edge→guest header contract, pinned.
//
// The bug this exists to prevent shipped and survived indefinitely because the
// value was a LITERAL in an untested code path:
//
//     fwHeaders.set('x-forwarded-proto', 'http');   // wrong for every request
//
// Every preview URL is served to the user over HTTPS via Caddy. The CP derives
// the scheme correctly and passes it down; the edge overwrote it with the last
// hop's scheme (CP → edge is plain HTTP on the private network). So every guest
// app on the fleet was told its HTTPS request was plain HTTP.
//
// Nothing failed loudly. The request succeeds and the app quietly builds an
// http:// OAuth callback, or redirect-loops under forced HTTPS, or drops a
// Secure cookie — all of which look like the app's own bug. It was found only by
// putting a byte-exact echo server behind a real preview URL on prod and reading
// what actually arrived:
//
//     host: 9099-01kz7e5b….aec.local
//     x-forwarded-proto: http            <-- the curl was https://
//     x-forwarded-host: 9099-01kz7e5b….eu-west.sbx.platinum.dev
//
// These tests assert what a GUEST SEES, so a future edit that changes it has to
// change a test that states why.

import { test, expect, describe } from 'bun:test';
import { buildForwardHeaders, buildForwardHeadersWs, isInternalEdgeHeader, WEBHOOK_DELIVERY_HEADERS } from './forwardHeaders';

const TARGET = { port: 9099, shortId: '01kz7e5bz35hgm46b8p8sxacme' };
const HOST = '9099-01kz7e5bz35hgm46b8p8sxacme.eu-west.sbx.platinum.dev';
const IP = '203.0.113.9';

const req = (h: Record<string, string> = {}) => new Headers(h);

describe('the scheme the client used', () => {
  test('an HTTPS request is NOT reported as http', () => {
    // The regression. Hardcoding 'http' made this fail for every real request.
    const out = buildForwardHeaders(req({ 'x-forwarded-proto': 'https' }), HOST, TARGET, IP);
    expect(out.get('x-forwarded-proto')).toBe('https');
  });

  test('a plain HTTP request still reports http', () => {
    const out = buildForwardHeaders(req({ 'x-forwarded-proto': 'http' }), HOST, TARGET, IP);
    expect(out.get('x-forwarded-proto')).toBe('http');
  });

  test('with nothing to honour it falls back to http rather than inventing https', () => {
    // A direct hit on the edge with no upstream proxy really is plain HTTP.
    // Claiming https there would be the same class of lie in the other direction.
    const out = buildForwardHeaders(req(), HOST, TARGET, IP);
    expect(out.get('x-forwarded-proto')).toBe('http');
  });

  test('the WebSocket path sends the scheme too — it used to send nothing', () => {
    const out = buildForwardHeadersWs(req({ 'x-forwarded-proto': 'https' }), HOST, IP);
    expect(out['x-forwarded-proto']).toBe('https');
  });

  test('HTTP and WebSocket agree on the scheme for the same request', () => {
    // Two code paths, one contract. They drifted before: the HTTP path sent a
    // wrong value and the WS path sent none at all.
    const incoming = req({ 'x-forwarded-proto': 'https' });
    expect(buildForwardHeaders(incoming, HOST, TARGET, IP).get('x-forwarded-proto'))
      .toBe(buildForwardHeadersWs(incoming, HOST, IP)['x-forwarded-proto']);
  });
});

describe('the public hostname survives', () => {
  test('Host is rewritten to the internal name the guest router parses', () => {
    const out = buildForwardHeaders(req(), HOST, TARGET, IP);
    expect(out.get('host')).toBe('9099-01kz7e5bz35hgm46b8p8sxacme.aec.local');
  });

  test('…and the REAL hostname is preserved in x-forwarded-host', () => {
    // Because Host is rewritten, this is the only way a guest can learn the
    // address the user actually typed. Losing it would leave an app with no way
    // to build a correct absolute URL at all.
    const out = buildForwardHeaders(req(), HOST, TARGET, IP);
    expect(out.get('x-forwarded-host')).toBe(HOST);
    expect(out.get('x-forwarded-host')).not.toContain('aec.local');
  });

  test('a regional hostname is preserved verbatim, not normalised', () => {
    const regional = '8000-01kz7axb.eu-west.sbx.platinum.dev';
    const out = buildForwardHeaders(req(), regional, { port: 8000, shortId: '01kz7axb' }, IP);
    expect(out.get('x-forwarded-host')).toBe(regional);
  });
});

describe('what must reach the app untouched', () => {
  test('Authorization is forwarded — an auth-bearing API behind a preview must work', () => {
    // Verified end-to-end on prod through Caddy → CP → edge → guest.
    const out = buildForwardHeaders(req({ authorization: 'Bearer abc.def.ghi' }), HOST, TARGET, IP);
    expect(out.get('authorization')).toBe('Bearer abc.def.ghi');
  });

  test('Cookie and Origin are forwarded', () => {
    const out = buildForwardHeaders(req({ cookie: 'a=1; b=2', origin: 'https://app.example' }), HOST, TARGET, IP);
    expect(out.get('cookie')).toBe('a=1; b=2');
    expect(out.get('origin')).toBe('https://app.example');
  });

  test('arbitrary custom headers are forwarded', () => {
    const out = buildForwardHeaders(req({ 'x-my-app': 'v1', 'content-type': 'application/json' }), HOST, TARGET, IP);
    expect(out.get('x-my-app')).toBe('v1');
    expect(out.get('content-type')).toBe('application/json');
  });

  test('the client IP is reported', () => {
    expect(buildForwardHeaders(req(), HOST, TARGET, IP).get('x-forwarded-for')).toBe(IP);
  });

  test('the WebSocket path carries cookie / origin / protocol', () => {
    const out = buildForwardHeadersWs(
      req({ cookie: 'sid=xyz', origin: 'https://app.example', 'sec-websocket-protocol': 'chat' }), HOST, IP);
    expect(out['cookie']).toBe('sid=xyz');
    expect(out['origin']).toBe('https://app.example');
    expect(out['sec-websocket-protocol']).toBe('chat');
  });
});

describe('the WebSocket upgrade carries what the HTTP path carries', () => {
  // Until 2026-11-16 the WebSocket path forwarded four named headers. An app that
  // authenticates its socket by header (HTTP Basic in front of ttyd, a Jupyter
  // kernel's `Authorization: token`, an API key from a server-side client)
  // refused every upgrade through a preview while its HTTP routes worked. Found
  // on Dev with an echo server behind a real preview URL: Authorization, a custom
  // header, Accept-Language and X-Request-Id arrived on a GET and not on the
  // upgrade.
  const appHeaders = {
    authorization: 'Basic Z2lnYTpwcm9iZQ==',
    'x-api-key': 'k1',
    'accept-language': 'de-CH',
    'x-request-id': 'rid-1',
    'sec-websocket-protocol': 'chat',
    origin: 'https://app.example',
    'user-agent': 'probe/1',
  };
  const handshake = {
    connection: 'Upgrade', upgrade: 'websocket', host: HOST,
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13',
    'sec-websocket-extensions': 'permessage-deflate; client_max_window_bits',
  };

  test('Authorization, an API key header and any custom header reach the app', () => {
    const out = buildForwardHeadersWs(req({ ...appHeaders, ...handshake }), HOST, IP);
    for (const [k, v] of Object.entries(appHeaders)) expect(out[k], `${k} dropped on the upgrade`).toBe(v);
  });

  test('every header the HTTP path forwards, the WebSocket path forwards (parity)', () => {
    const incoming = req({ ...appHeaders, ...handshake, cookie: '__Secure-pt.session_token=X; theirs=1', 'x-pt-route': 'r', 'x-forwarded-proto': 'https' });
    const http = buildForwardHeaders(incoming, HOST, TARGET, IP);
    const ws = buildForwardHeadersWs(incoming, HOST, IP);
    // The HTTP path rewrites Host, and rawHttpForward.ts drops the hop-by-hop set
    // on the wire; the rest is the contract both paths share.
    const notOnTheWire = new Set(['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions']);
    for (const [k, v] of http) {
      if (notOnTheWire.has(k)) continue;
      expect(ws[k], `${k} reaches the app over HTTP but not over a WebSocket`).toBe(v);
    }
  });

  test('the handshake this hop makes itself is not passed on', () => {
    const out = buildForwardHeadersWs(req({ ...appHeaders, ...handshake, 'proxy-authorization': 'Basic x', te: 'trailers' }), HOST, IP);
    for (const h of [...Object.keys(handshake), 'proxy-authorization', 'te']) expect(out[h], `${h} passed on`).toBeUndefined();
  });

  test("a real upstream socket receives them (Bun's WebSocket client sends custom headers)", async () => {
    let seen: Headers | null = null;
    const guest = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch(r, srv) { seen = r.headers; return srv.upgrade(r) ? undefined : new Response('no', { status: 400 }); },
      websocket: { message() {} },
    });
    try {
      const fw = buildForwardHeadersWs(req({ ...appHeaders, ...handshake }), HOST, IP);
      const ws = new WebSocket(`ws://127.0.0.1:${guest.port}/`, { headers: fw } as any);
      await new Promise<void>((ok, bad) => { ws.onopen = () => ok(); ws.onerror = () => bad(new Error('upgrade refused')); });
      ws.close();
      for (const [k, v] of Object.entries(appHeaders)) expect(seen!.get(k), `${k} not received`).toBe(v);
      expect(seen!.get('x-forwarded-for')).toBe(IP);
    } finally {
      guest.stop(true);
    }
  });
});

describe('platform-internal headers never reach the guest', () => {
  // The route hint is the one that matters: it is a signed credential carrying
  // an internal IP + org id + exposure map. A guest that could read its own copy
  // could replay it to the host edge once that internal IP was recycled to
  // another tenant. Measured live on dev 2026-10-20: every one of these arrived
  // at an echo server behind a real preview URL before this strip.
  const internal = {
    'x-pt-route': 'eyJpZCI6InNieF94In0',
    'x-pt-route-sig': 'c2lnbmF0dXJl',
    'x-pt-peer-ip': '203.0.113.9',
    'x-pt-token': 'tok.mac',
    'x-pt-preview-token': 'tok.mac',
    'x-pt-tcp': '1',
    'x-pt-client': '203.0.113.9 51000',
    'x-pt-dst': '198.51.100.1 443',
    'x-daytona-preview-token': 'tok.mac',
  };

  test('the HTTP path strips the signed route hint and every other x-pt-* header', () => {
    const out = buildForwardHeaders(req(internal), HOST, TARGET, IP);
    for (const h of Object.keys(internal)) expect(out.get(h), `${h} leaked to the guest`).toBeNull();
  });

  test('a future x-pt-* header is stripped by the prefix, no edit needed here', () => {
    const out = buildForwardHeaders(req({ 'x-pt-something-new': 'v' }), HOST, TARGET, IP);
    expect(out.get('x-pt-something-new')).toBeNull();
  });

  test('x-forwarded-* is NOT treated as internal — it is the guest-facing contract', () => {
    expect(isInternalEdgeHeader('x-forwarded-for')).toBe(false);
    expect(isInternalEdgeHeader('x-forwarded-proto')).toBe(false);
    const out = buildForwardHeaders(req({ 'x-pt-route': 'x', 'x-forwarded-proto': 'https' }), HOST, TARGET, IP);
    expect(out.get('x-forwarded-proto')).toBe('https');
    expect(out.get('x-forwarded-for')).toBe(IP);
  });

  test('the WebSocket path strips the signed route hint and every other x-pt-* header', () => {
    const out = buildForwardHeadersWs(req({ ...internal, cookie: 'a=1', 'x-pt-something-new': 'v' }), HOST, IP);
    expect(out['cookie']).toBe('a=1');
    for (const h of [...Object.keys(internal), 'x-pt-something-new']) expect(out[h], `${h} leaked to the guest`).toBeUndefined();
  });

  test('isInternalEdgeHeader is case-insensitive', () => {
    expect(isInternalEdgeHeader('X-PT-Route')).toBe(true);
    expect(isInternalEdgeHeader('X-Daytona-Preview-Token')).toBe(true);
  });
});

// A webhook receiver the user runs in a sandbox is reached through this edge.
// The prefix strip above also removed the four headers of our own webhook
// deliveries, so from 2026-10-20 every receiver hosted on Platinum got the body
// with no x-pt-signature to verify it against. Found 2026-11-16: on Dev the giga
// check webhooks.signed_complete_and_filtered timed out with the delivery
// recorded "success 200", while the receiver's log held the POST with no x-pt-*
// header at all.
describe('webhook deliveries keep their headers', () => {
  const delivery = {
    'x-pt-event': 'ping',
    'x-pt-delivery-webhook-id': 'wh_01K0000000000000000000000',
    'x-pt-delivery-id': 'whd_01K000000000000000000000',
    'x-pt-signature': 'sha256=' + 'ab'.repeat(32),
  };

  test('the four delivery headers reach the receiver byte for byte', () => {
    const out = buildForwardHeaders(req({ ...delivery, 'content-type': 'application/json' }), HOST, TARGET, IP);
    for (const [h, v] of Object.entries(delivery)) expect(out.get(h), `${h} stripped from a webhook delivery`).toBe(v);
  });

  test('a delivery carrying a route hint still loses the hint', () => {
    const out = buildForwardHeaders(req({ ...delivery, 'x-pt-route': 'eyJpcCI6IjEwLjAuMC41In0', 'x-pt-token': 'tok.mac' }), HOST, TARGET, IP);
    expect(out.get('x-pt-route')).toBeNull();
    expect(out.get('x-pt-token')).toBeNull();
    expect(out.get('x-pt-signature')).toBe(delivery['x-pt-signature']);
  });

  test('the exemption is exactly the x-pt-* headers the webhook emitter sends', async () => {
    // If the emitter gains or renames a header, this fails: decide here whether
    // a receiver needs it, instead of the edge silently dropping it.
    const src = await Bun.file(new URL('../../api/src/webhookEmitter.ts', import.meta.url)).text();
    const sent = new Set([...src.matchAll(/'(x-pt-[a-z-]+)':/g)].map((m) => m[1]));
    expect(sent.size).toBeGreaterThan(0);
    expect([...WEBHOOK_DELIVERY_HEADERS].sort()).toEqual([...sent].sort());
  });

  test('no hop of ours uses a delivery header name', async () => {
    // The exemption is safe only while these names carry nothing between our
    // own hops. The edge's source must not read or set any of them.
    const glob = new Bun.Glob('*.ts');
    for await (const f of glob.scan({ cwd: import.meta.dir })) {
      if (f.endsWith('.test.ts') || f === 'forwardHeaders.ts') continue;
      const src = await Bun.file(`${import.meta.dir}/${f}`).text();
      for (const h of WEBHOOK_DELIVERY_HEADERS) expect(src.includes(h), `${f} uses ${h}`).toBe(false);
    }
  });

  test('the predicate says so, case-insensitively', () => {
    expect(isInternalEdgeHeader('X-PT-Signature')).toBe(false);
    expect(isInternalEdgeHeader('x-pt-delivery-id')).toBe(false);
    expect(isInternalEdgeHeader('x-pt-signature-v2')).toBe(true);
  });
});

describe('the platform session never reaches the guest (C1)', () => {
  // The dashboard session is Domain=.platinum.dev, so a signed-in browser sends
  // it to every preview. Measured on Dev 2026-10-22 with a header-echo guest:
  // this exact Cookie header arrived verbatim. The guest is whoever owns the
  // sandbox, so it was a cross-org account takeover by sending someone a link.
  const SIGNED_IN = '__Secure-pt.session_token=FAKE-VICTIM-TOKEN.sig; __Secure-pt.session_data=FAKE; theirs=1';

  test('HTTP: the session cookies are dropped and the app\'s cookie arrives', () => {
    const out = buildForwardHeaders(req({ cookie: '__Secure-pt.session_token=X; theirs=1' }), HOST, TARGET, IP);
    expect(out.get('cookie')).toBe('theirs=1');
    expect(buildForwardHeaders(req({ cookie: SIGNED_IN }), HOST, TARGET, IP).get('cookie')).toBe('theirs=1');
  });

  test('HTTP: a request carrying only platform cookies reaches the guest with no Cookie header', () => {
    const out = buildForwardHeaders(req({ cookie: '__Secure-pt.session_token=X; __Secure-pt.session_data=Y' }), HOST, TARGET, IP);
    expect(out.has('cookie')).toBe(false);
  });

  test('WebSocket: the same rule on the path that carries a plain object', () => {
    expect(buildForwardHeadersWs(req({ cookie: '__Secure-pt.session_token=X; theirs=1' }), HOST, IP)['cookie']).toBe('theirs=1');
    expect(buildForwardHeadersWs(req({ cookie: SIGNED_IN }), HOST, IP)['cookie']).toBe('theirs=1');
    expect('cookie' in buildForwardHeadersWs(req({ cookie: '__Secure-pt.session_token=X' }), HOST, IP)).toBe(false);
  });

  test('WebSocket: a Cookie header spelled in capitals is filtered too', () => {
    expect(buildForwardHeadersWs(req({ Cookie: '__Secure-pt.session_token=X; theirs=1' }), HOST, IP)['cookie']).toBe('theirs=1');
  });

  test('the incoming request still holds the session — only the guest copy is filtered', () => {
    const incoming = req({ cookie: SIGNED_IN });
    buildForwardHeaders(incoming, HOST, TARGET, IP);
    buildForwardHeadersWs(incoming, HOST, IP);
    expect(incoming.get('cookie')).toBe(SIGNED_IN);
  });
});

describe('no mutation of the caller', () => {
  test('the incoming Headers object is not modified', () => {
    // The handler reuses `req.headers` after building these; mutating it in
    // place would corrupt logging and any later read.
    const incoming = req({ host: HOST, 'x-forwarded-proto': 'https' });
    buildForwardHeaders(incoming, HOST, TARGET, IP);
    expect(incoming.get('host')).toBe(HOST);
    expect(incoming.get('host')).not.toContain('aec.local');
  });
});
