// The control plane's edge health probe, as a request: what it sends and how
// to read the answer. Owned here, next to the edge it probes, and imported by
// the CP's reconciler (apps/api/src/hostHealth.ts), so the edge suite can run
// the CP's exact probe against the real server.ts (server.edgeprobe.test.ts).
//
// WHY IT NAMES A SANDBOX (kortix-ai/platinum#3249, 2026-11-11). The probe used
// to send `GET /` with no sandbox in the Host. The edge answers that
// `404 host-format` from its Host parser, before any route lookup. Two prod
// edges hung every preview for 17 min on a Postgres lookup while answering that
// probe in 2 ms, so nothing cordoned them and nothing paged. This probe names a
// sandbox that never exists and carries a route hint signed with the CP's key,
// so it walks the path a real preview walks: Host parse, hint verify (or the
// database lookup), the gate. A healthy edge answers in milliseconds:
//   port-not-exposed           the hint verified; the edge did not need its database
//   no-such-sandbox            the hint was refused or absent; the edge asked its database
//   route-lookup-unavailable   the edge's database gave no answer in time; the edge is alive
// A hung edge answers nothing, the probe times out, and the CP cordons and pages.
import { signRouteHint } from './routeHint';

/** A sandbox id that never exists (ULID-shaped zeros). */
export const EDGE_PROBE_SHORT_ID = '00000000000000000000000000';
export const EDGE_PROBE_PORT = 8000;

/** The probe's Host: sandbox-shaped, so the edge parses it as a preview. */
export function edgeProbeHost(): string {
  return `${EDGE_PROBE_PORT}-${EDGE_PROBE_SHORT_ID}.edge-probe.invalid`;
}

/** Headers for one probe: the sandbox Host and, when the CP signs hints, a hint for it. */
export async function edgeProbeHeaders(secret: string, nowMs = Date.now()): Promise<Record<string, string>> {
  const h: Record<string, string> = { 'user-agent': 'platinum-cp-edge-probe', host: edgeProbeHost() };
  if (secret) {
    // No ports: the gate refuses it as port-not-exposed, before any wake and
    // before any guest is dialled. The address is never used.
    const hint = await signRouteHint({
      id: `sbx_${EDGE_PROBE_SHORT_ID}`, internalIp: '10.255.255.254', ports: [], orgId: '',
      state: 'running', deleted: false, exposures: {}, autoResume: false, iat: Math.floor(nowMs / 1000),
    }, secret);
    h['x-pt-route'] = hint.payload;
    h['x-pt-route-sig'] = hint.sig;
  }
  return h;
}

/** Where the edge took the probe's route from, read off its verdict header. */
export function edgeRouteSourceOf(verdict: string | null): 'hint' | 'db' | 'db-unavailable' | null {
  if (verdict === 'port-not-exposed') return 'hint';
  if (verdict === 'no-such-sandbox') return 'db';
  if (verdict === 'route-lookup-unavailable') return 'db-unavailable';
  return null;
}
