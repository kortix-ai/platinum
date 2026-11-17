// server.ts opens a Postgres pool and Bun.serve on import, so it cannot be
// loaded in a unit test. The security decisions live in modules that are
// tested on their own (previewToken.ts, tcpTunnel.ts, upstreamPin.ts); what
// can still go wrong is the WIRING, and wiring is positional — which is what a
// source assertion pins (same approach as apps/api installGate.guards.test.ts).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
/** Executed code only: the comments around each guard name what it forbids. */
const CODE = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const at = (needle: string) => {
  const i = CODE.indexOf(needle);
  expect(i, `server.ts no longer contains: ${needle}`).toBeGreaterThan(-1);
  return i;
};

test('H5: the preview-token key comes from resolveEdgePreviewSecret, with no fallback to a default', () => {
  at('resolveEdgePreviewSecret(process.env)');
  expect(CODE).not.toMatch(/EDGE_HMAC_SECRET\s*\?\?/);
  expect(CODE).not.toContain('dev-hmac-secret-change-in-production-please');
  // A null key (no real secret, not production) refuses every private token.
  expect(CODE).toMatch(/if \(!HMAC_SECRET \|\| revokedTokens\.has\(token\)\) return false;/);
});

test('LM2: the PROXY line comes only from the signed claim, never from raw request headers', () => {
  expect(CODE).not.toMatch(/[^d]proxyV1Line\(/); // trustedProxyV1Line only
  expect(CODE).not.toContain("get('x-pt-client')");
  expect(CODE).not.toContain("get('x-pt-dst')");
  // The verified tunnel claim rides along (it is the signature when it held);
  // the call is otherwise the one LM2 pinned.
  at('trustedProxyV1Line(req.headers, host, HMAC_SECRET, { claim: tcpClaim, maxAgeMs: TCP_CLAIM_WINDOW_MS })');
});

test('tunnel claim: judged before the route lookup and the gate, refused only under the flag', () => {
  // An unsigned tunnel straight to :80 must cost no route lookup (Postgres on
  // EU/US prod edges) and must never reach a wake.
  const judged = at('const tcpClaim = tcpTunnel ? await verifyTcpClaim(req.headers, host) : undefined;');
  expect(judged).toBeLessThan(at('let route = await routeFromHint('));
  expect(judged).toBeLessThan(at('gatePreviewRequest({'));
  expect(at('if (TCP_REQUIRE_CLAIM) return notFound(`tcp-claim-${tcpClaim.reason}`);')).toBeLessThan(at('let route = await routeFromHint('));
  // Opt-in, so an edge rolled ahead of its CP keeps serving tunnels.
  expect(CODE).toMatch(/const TCP_REQUIRE_CLAIM = process\.env\.EDGE_TCP_REQUIRE_CLAIM === '1';/);
  // Same key the CP signs with; the window is never NaN.
  at('makeTcpClaimVerifier(HMAC_SECRET, { maxAgeMs: TCP_CLAIM_WINDOW_MS })');
  at('maxAgeMsFromEnv(process.env.EDGE_TCP_CLAIM_MAX_AGE_MS, TCP_CLAIM_MAX_AGE_MS)');
  // isTcpTunnelRequest is computed once, before the claim, and only once.
  expect(CODE.split('isTcpTunnelRequest(req.headers)').length).toBe(2);
});

test('route hint window: the module default, never a literal or NaN', () => {
  at('maxAgeMsFromEnv(process.env.EDGE_HINT_MAX_AGE_MS, HINT_MAX_AGE_MS_DEFAULT)');
  expect(CODE).not.toContain('5 * 60 * 1000');
});

test('egress pin: every upstream is checked after the gate and before any dial', () => {
  const pin = at('isGuestUpstream(route.internalIp)');
  expect(pin).toBeGreaterThan(at('route = gate.route;'));
  for (const dial of ['prepareTcpTunnel(', 'prepareWsProxy(', 'forwardViaRawSocket(']) expect(pin).toBeLessThan(at(dial));
  // Direct TCP: its bindings and its wake answer are pinned too.
  expect(CODE).toMatch(/isGuestUpstream\(b\.internal_ip\)/);
  expect(CODE).toMatch(/isGuestUpstream\(woke\.internalIp\)/);
});

test('peer gate: the first judgement on every request — before the host parse, the tunnel claim and any route lookup', () => {
  // HTTP, WebSocket and tunnel requests all enter through fetch(); an outside
  // peer must cost no database query and reach no wake (peerGate.ts).
  const gate = at("if (peerGate.check(srv.requestIP(req)?.address, host) === 'refuse') return notFound('peer-not-trusted');");
  for (const later of ['const parsed = parseHost(host);', 'isTcpTunnelRequest(req.headers)', 'let route = await routeFromHint(', 'const looked = await lookup(parsed.shortId);', 'gatePreviewRequest({']) {
    expect(gate).toBeLessThan(at(later));
  }
  at('makePeerGate({ mode: process.env.EDGE_PEER_GATE, trusted: process.env.EDGE_TRUSTED_PEERS })');
  expect(CODE.split('peerGate.check(').length).toBe(2);
});

test('host binding: a route from our own database is refused when it names another host, before the gate can wake it', () => {
  const lookup = at('const looked = await lookup(parsed.shortId);');
  const check = at("hostBindingOf(route.hostId, EDGE_HOST_ID) === 'elsewhere'");
  const refuse = at("if (HOST_CHECK === 'enforce') return notFound('sandbox-not-on-this-host');");
  expect(lookup).toBeLessThan(check);
  expect(check).toBeLessThan(refuse);
  expect(refuse).toBeLessThan(at('gatePreviewRequest({'));
  // Only the database branch: a CP hint was signed for the host the CP dialled.
  expect(refuse).toBeGreaterThan(at('let route = await routeFromHint('));
  expect(CODE).toMatch(/SELECT id, internal_ip, exposed_ports, org_id, deleted_at, state, metadata, host_id,/);
  at('hostId: rows[0].host_id ?? null');
  at('const EDGE_HOST_ID = resolveEdgeHostId(process.env);');
});

test('a database lookup that does not answer in time is a fast 503, before the host check and the gate (#3249)', () => {
  const lookup = at('const looked = await lookup(parsed.shortId);');
  const unavailable = at("if (looked === 'unavailable') {");
  const verdict = at("return edgeVerdict('Route lookup unavailable', 503, 'route-lookup-unavailable', { 'retry-after': '1' });");
  expect(lookup).toBeLessThan(unavailable);
  expect(unavailable).toBeLessThan(verdict);
  expect(verdict).toBeLessThan(at("hostBindingOf(route.hostId, EDGE_HOST_ID) === 'elsewhere'"));
  expect(verdict).toBeLessThan(at('gatePreviewRequest({'));
  // Every database read on the request path goes through the bounded lookup.
  at('const routeLookup = makeRouteLookup<Route>({');
  at('query: (shortId) => lookupDB(shortId, Date.now()),');
  expect(CODE.split('lookupDB(').length).toBe(3); // the definition and the one bounded caller
  // The hint key is the shared one, never the raw env value.
  at('const HINT_SECRET = resolveRouteHintSecret(process.env);');
  expect(CODE).not.toContain("const HINT_SECRET = process.env.EDGE_HINT_SECRET");
});

test('a preview id that is not a ULID is answered without a database lookup or a cache entry', () => {
  // Before: parseSandboxHost takes any [a-z0-9]+, and each one was a DB lookup plus a never-deleted cache entry.
  const fn = SRC.slice(SRC.indexOf('async function lookup(shortId: string)'));
  const guard = fn.indexOf('if (!isSandboxShortId(shortId)) return null;');
  const db = fn.indexOf('routeLookup.lookup(shortId)');
  expect(guard).toBeGreaterThan(0);
  expect(db).toBeGreaterThan(guard);
  const re = /const SANDBOX_SHORT_ID = (\/.*\/i);/.exec(SRC)![1];
  const rx = new Function(`return ${re}`)() as RegExp;
  expect(rx.test('01m7gfk207dx70gfbjf7ffkv9z')).toBe(true);   // a real id, lowercased by the host
  for (const junk of ['abc', '01m7gfk207dx70gfbjf7ffkv9z0', 'x'.repeat(4000), '01m7gfk207dx70gfbjf7ffkv9u']) expect(rx.test(junk)).toBe(false);
});

test('the route cache drops expired entries once it holds ROUTE_CACHE_MAX, instead of keeping every id ever asked', () => {
  const set = SRC.indexOf('cache.set(shortId, { route, until: now + CACHE_TTL_MS });');
  const sweep = SRC.lastIndexOf('if (cache.size >= ROUTE_CACHE_MAX)', set);
  expect(sweep).toBeGreaterThan(0);
  expect(set - sweep).toBeLessThan(400);
});
