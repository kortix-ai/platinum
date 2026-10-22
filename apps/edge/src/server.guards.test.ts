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
  at('trustedProxyV1Line(req.headers, host, HMAC_SECRET)');
});

test('egress pin: every upstream is checked after the gate and before any dial', () => {
  const pin = at('isGuestUpstream(route.internalIp)');
  expect(pin).toBeGreaterThan(at('route = gate.route;'));
  for (const dial of ['prepareTcpTunnel(', 'prepareWsProxy(', 'forwardViaRawSocket(']) expect(pin).toBeLessThan(at(dial));
  // Direct TCP: its bindings and its wake answer are pinned too.
  expect(CODE).toMatch(/isGuestUpstream\(b\.internal_ip\)/);
  expect(CODE).toMatch(/isGuestUpstream\(woke\.internalIp\)/);
});
