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
import { buildForwardHeaders, buildForwardHeadersWs, isInternalEdgeHeader } from './forwardHeaders';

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

  test('the WebSocket path never carries an internal header, even if asked to', () => {
    const out = buildForwardHeadersWs(req({ ...internal, cookie: 'a=1' }), HOST, IP,
      ['cookie', 'x-pt-route', 'x-pt-token']);
    expect(out['cookie']).toBe('a=1');
    expect(out['x-pt-route']).toBeUndefined();
    expect(out['x-pt-token']).toBeUndefined();
  });

  test('isInternalEdgeHeader is case-insensitive', () => {
    expect(isInternalEdgeHeader('X-PT-Route')).toBe(true);
    expect(isInternalEdgeHeader('X-Daytona-Preview-Token')).toBe(true);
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

  test('WebSocket: a caller-supplied carry list spelling Cookie differently is filtered too', () => {
    expect(buildForwardHeadersWs(req({ cookie: '__Secure-pt.session_token=X; theirs=1' }), HOST, IP, ['Cookie'])['Cookie']).toBe('theirs=1');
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
