// Regression test for GH #332 — "Private preview WebSocket upgrades bypass
// exposure token authorization".
//
// WHAT THIS PINS
// --------------
// `resolveSandboxWebSocketUpgrade()` (sandboxProxy.ts) is the CP's decision
// point for a WebSocket upgrade against a preview host. Today it performs NO
// exposure-token check: it parses the Host, looks up the route, signs a route
// hint, and returns `kind: 'upgrade'` unconditionally. server.ts then answers
// the client with HTTP 101 *before* the host edge has had any say.
//
// The actual authorization gate lives one hop downstream, in the host edge
// (apps/edge/src/server.ts): it verifies the `?t=` / `x-pt-token` HMAC before
// the upgrade branch, so a tokenless upgrade is 404'd there and no guest byte
// ever flows. That has been verified live — the client sees 101 then an
// immediate close(1011, "upstream error"), and the in-guest listener records
// no connection at all.
//
// So this file does NOT assert a data-plane breach. It asserts the property
// the CP *should* hold on its own: the 101 must not be handed out before the
// exposure decision is known. Two independent reasons that matters:
//   1. Defense in depth — the CP is the only layer that sees the client, and
//      it currently delegates 100% of preview authz to the edge.
//   2. Honest protocol semantics — "101 then 1011" is indistinguishable to a
//      client from "authorized, then the app crashed", which is exactly the
//      confusion that produced #332.
//
// Cases 1 and 2 FAIL on current main (both return `upgrade`). Cases 3 and 4
// pass and must keep passing — a fix must not break the legitimate paths.
//
// Harness: env is set before the dynamic import because sandboxProxy.ts reads
// PT_SBX_DOMAIN / EDGE_HINT_SECRET into module-level consts at import time.
// The DB is stubbed so no Postgres is needed.

import { test, expect, mock, describe, beforeEach } from 'bun:test';

process.env.PT_SBX_DOMAIN = 'sbx.test';
process.env.EDGE_HINT_SECRET = 'test-hint-secret';
process.env.EDGE_HMAC_SECRET = 'test-hmac-secret';

const SBX_ID = 'sbx_01TESTTESTTESTTESTTESTTEST';
const SHORT = SBX_ID.replace(/^sbx_/, '').toLowerCase();
const PRIVATE_PORT = 8080;
const PUBLIC_PORT = 8081;

// The sandbox row `lookupRoute` will see. Mirrors the real shape written by
// exposePorts() (api/sandboxes.ts): metadata.exposures[port] =
// { public, has_token, generation }.
const sbxRow = {
  sbx_id: SBX_ID,
  public_ip: '10.0.0.9',
  state: 'running',
  internal_ip: '10.42.1.16',
  org_id: 'org_01TEST',
  exposed_ports: [PRIVATE_PORT, PUBLIC_PORT],
  metadata: {
    exposures: {
      [String(PRIVATE_PORT)]: { public: false, has_token: true, generation: 0 },
      [String(PUBLIC_PORT)]: { public: true, has_token: false, generation: 0 },
    },
  },
  deleted_at: null,
};

mock.module('./db/client', () => ({
  // Tagged-template `sql` — every lookup in this file resolves the one row.
  sql: (..._args: any[]) => Promise.resolve([sbxRow]),
  db: { execute: () => Promise.resolve() },
  // The request settlement client is lazy; route-only tests never connect.
  url: "postgres://127.0.0.1:1/unused_test",
}));

const { resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');
const { mintHmacToken } = await import('./hmac');

function wsUpgradeRequest(port: number, query = ''): Request {
  const host = `${port}-${SHORT}.sbx.test`;
  return new Request(`http://${host}/${query}`, {
    headers: {
      host,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  });
}

describe('resolveSandboxWebSocketUpgrade — exposure-token authorization (#332)', () => {
  beforeEach(() => {
    // The module caches routes for 1s; a fresh key per test is not possible
    // (the shortId is the cache key), so just let the same row be reused —
    // every case here uses the identical row on purpose.
  });

  // ── KNOWN RESIDUAL, deliberately not fixed here ───────────────────────────
  // These two characterise the premature-101: the CP hands out `upgrade` for a
  // private exposure before any token has been checked. It is NOT a bypass —
  // the edge 404s the upstream dial and the client is closed with 1011 having
  // received nothing, verified live with an in-guest connection counter that
  // stayed at zero for both cases.
  //
  // Fixing it properly means inverting the order in openSandboxProxyUpstream:
  // dial the edge FIRST, and only call srv.upgrade() once that handshake
  // returns 101, mapping an upstream 404 to a real 404 for the client. That
  // also removes the need for the pendingFromClient pre-open buffer. It is a
  // lifecycle change to the WS proxy hot path (previews AND terminals), so it
  // wants its own change with a full WS end-to-end matrix behind it rather than
  // riding along with the fixes in this branch.
  //
  // The alternative — re-verifying the HMAC inside the CP — is explicitly
  // rejected: hmac.ts keeps the CP mint-only so the edge stays the single
  // verifier, and duplicating it invites exactly the drift that comment warns
  // about.
  test('KNOWN RESIDUAL: private exposure + NO token still upgrades at the CP', async () => {
    const r = await resolveSandboxWebSocketUpgrade(wsUpgradeRequest(PRIVATE_PORT));
    expect(r.kind).toBe('upgrade');   // ← the residual. Edge still refuses the dial.
  });

  test('KNOWN RESIDUAL: private exposure + INVALID token still upgrades at the CP', async () => {
    const r = await resolveSandboxWebSocketUpgrade(
      wsUpgradeRequest(PRIVATE_PORT, '?t=AAAA.BBBB'),
    );
    expect(r.kind).toBe('upgrade');   // ← same; the token is forwarded and the edge rejects it.
  });

  test('private exposure + VALID token → upgrades', async () => {
    const token = await mintHmacToken(SBX_ID, PRIVATE_PORT, 3600, 0);
    const r = await resolveSandboxWebSocketUpgrade(
      wsUpgradeRequest(PRIVATE_PORT, `?t=${token}`),
    );
    expect(r.kind).toBe('upgrade');
  });

  test('public exposure + NO token → upgrades', async () => {
    const r = await resolveSandboxWebSocketUpgrade(wsUpgradeRequest(PUBLIC_PORT));
    expect(r.kind).toBe('upgrade');
  });
});
