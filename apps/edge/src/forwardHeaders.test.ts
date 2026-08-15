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
import { buildForwardHeaders, buildForwardHeadersWs } from './forwardHeaders';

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

describe('edge credentials never reach the guest', () => {
  const internal = {
    'x-pt-token': 'preview-secret',
    'x-pt-preview-token': 'preview-secret-2',
    'x-pt-route': 'signed-route-payload',
    'x-pt-route-sig': 'signed-route-signature',
  };

  test('HTTP strips every preview and route-auth header', () => {
    const out = buildForwardHeaders(req(internal), HOST, TARGET, IP);
    for (const name of Object.keys(internal)) expect(out.has(name)).toBe(false);
  });

  test('WebSocket strips them even if a caller asks to carry them', () => {
    const out = buildForwardHeadersWs(req(internal), HOST, IP, Object.keys(internal));
    for (const name of Object.keys(internal)) expect(out[name]).toBeUndefined();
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
