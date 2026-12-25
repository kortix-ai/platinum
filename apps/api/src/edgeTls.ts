// THE CONTROL PLANE'S LEG TO A HOST EDGE, ENCRYPTED (apps/edge/src/cpTls.ts is the other end).
//
// Every preview this CP relays (HTTP, WebSocket, raw TCP tunnels; CDP and live view ride the
// WebSocket path) reaches the sandbox's host edge on :EDGE_PORT. The CP and its hosts sit at
// different providers, so in clear that leg crosses the public internet with the request, the
// response, the app's cookies and Authorization headers. The route hint and the tunnel claim are
// signed (HMAC) and stay so; this adds confidentiality and server authentication.
//
// A host edge with EDGE_CP_TLS_PORT serves the same handlers over TLS with a key made on the host,
// and publishes its self-signed certificate here (POST /internal/hosts/self/edge-tls, the host's
// own key; validateEdgeTlsCert). It is pinned only once this CP has completed a handshake with it
// on the host's public address (a dropped port never cuts the host off), stored on that host's
// row (hosts.metadata.edgeTls) and read with the route. An edge whose listener is off or failed
// withdraws it. A leg to that host then pins exactly that certificate: the only trust anchor
// (`ca`), and its one name (CP_TLS_NAME, under `.invalid`, which no CA issues) as `serverName`.
// Another host's certificate, a public CA or a forged route cannot stand in for it.
//
// flags.edge_tls, default off:
//   off      every leg in clear, as before (hosts may publish; nothing reads it).
//   prefer   a host with a certificate: TLS, always. A handshake that does not verify, or a
//            refused connection, is that request's 502 and counted; it is never retried in clear.
//            A host without one: in clear, counted and logged (platinum_edge_leg_total
//            {scheme="plain",reason="no_certificate"}), so a rollout shows who is left.
//   require  a host with a certificate: TLS. A host without one: no leg at all (502
//            edge-tls-unavailable), counted and logged.
// Rollout: roll the hosts (each publishes), `prefer`, watch the plaintext count reach zero,
// `require`. Rollback: `off`.

import { createHash, X509Certificate } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { cfgString, K } from './config';
import { db } from './db/client';
import { CP_TLS_NAME, CP_TLS_PORT_REFUSED } from '../../edge/src/cpTls';
import { pinnedTlsOptions, type EdgeLegTls } from '../../edge/src/guestWebSocket';

export { CP_TLS_NAME };
export type EdgeTlsMode = 'off' | 'prefer' | 'require';
export const EDGE_TLS_MODES: readonly EdgeTlsMode[] = ['off', 'prefer', 'require'];

/** The mode now (runtime config, in memory). */
export function edgeTlsMode(): EdgeTlsMode {
  const v = cfgString(K.EDGE_TLS);
  return (EDGE_TLS_MODES as readonly string[]).includes(v) ? (v as EdgeTlsMode) : 'off';
}

/** What the route carries for its host (hosts.metadata.edgeTls), as stored by the publish route. */
export type EdgeTlsPin = { port: number; cert: string };
export const EDGE_TLS_CERT_MAX_CHARS = 4096;

/** The stored record, or null when absent or not one this module wrote. */
export function parseEdgeTlsPin(raw: unknown): EdgeTlsPin | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { port?: unknown; cert?: unknown };
  if (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (typeof r.cert !== 'string' || r.cert.length > EDGE_TLS_CERT_MAX_CHARS || !r.cert.startsWith('-----BEGIN CERTIFICATE-----')
    || (r.cert.match(/-----BEGIN /g) ?? []).length !== 1) return null;
  return { port: r.port, cert: r.cert };
}

export type EdgeLeg =
  | { scheme: 'plain'; port: number }
  | { scheme: 'tls'; port: number; tls: EdgeLegTls }
  | { scheme: 'refused'; reason: 'edge-tls-unavailable' };

// Fleet totals only: a host's address is in the log line, never in a label.
const counts = { plainOff: 0, plainNoCert: 0, tls: 0, refusedNoCert: 0, tlsUnverified: 0, tlsFailed: 0 };
export const edgeLegDiagnostics = () => ({ mode: edgeTlsMode(), ...counts });
/** Test seam. */
export function _resetEdgeLegCounts(): void { for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] = 0; }

const lastWarned = new Map<string, number>();
const WARN_EVERY_MS = 60_000;
function warnOnce(key: string, line: string, now = Date.now()): void {
  const at = lastWarned.get(key);
  if (at !== undefined && now - at < WARN_EVERY_MS) return;
  if (lastWarned.size > 10_000) lastWarned.clear();
  lastWarned.set(key, now);
  console.warn(line);
}

/**
 * How to reach this route's host edge (module comment); its public address names it in logs only.
 * Counted once per call: call it once per connection.
 */
export function edgeLeg(route: { publicIp: string | null; edgeTls?: EdgeTlsPin | null }, plainPort: number, mode: EdgeTlsMode = edgeTlsMode()): EdgeLeg {
  if (mode === 'off') { counts.plainOff++; return { scheme: 'plain', port: plainPort }; }
  const pin = route.edgeTls;
  if (pin) {
    counts.tls++;
    return { scheme: 'tls', port: pin.port, tls: { ca: pin.cert, serverName: CP_TLS_NAME } };
  }
  const host = route.publicIp ?? '?';
  if (mode === 'require') {
    counts.refusedNoCert++;
    warnOnce(`refused:${host}`, `[edge-tls] REFUSED a leg to host edge ${host}: flags.edge_tls=require and the host published no certificate (its edge needs EDGE_CP_TLS_PORT and a per-host key)`);
    return { scheme: 'refused', reason: 'edge-tls-unavailable' };
  }
  counts.plainNoCert++;
  warnOnce(`plain:${host}`, `[edge-tls] PLAINTEXT leg to host edge ${host}: flags.edge_tls=prefer and the host published no certificate (its edge needs EDGE_CP_TLS_PORT and a per-host key)`);
  return { scheme: 'plain', port: plainPort };
}

/** A TLS leg that failed: `unverified` (the handshake did not verify) or any other failure before an answer. Logged, never retried in clear. */
export function noteEdgeTlsFailure(host: string, port: number, kind: 'unverified' | 'failed', detail: string): void {
  if (kind === 'unverified') counts.tlsUnverified++; else counts.tlsFailed++;
  warnOnce(`${kind}:${host}`, `[edge-tls] TLS leg to host edge ${host}:${port} ${kind === 'unverified' ? 'did NOT verify' : 'failed'} (${detail.slice(0, 160)}); not retried in clear`);
}

/** Prometheus lines for /metrics. */
export function edgeLegMetricLines(): string[] {
  const d = edgeLegDiagnostics();
  return [
    '# HELP platinum_edge_tls_mode flags.edge_tls on this process: 1 for the mode in force.',
    '# TYPE platinum_edge_tls_mode gauge',
    ...EDGE_TLS_MODES.map((m) => `platinum_edge_tls_mode{mode="${m}"} ${d.mode === m ? 1 : 0}`),
    '# HELP platinum_edge_leg_total Legs to host edges this process decided (one per preview request, WebSocket or TCP tunnel, before admission), by scheme and why.',
    '# TYPE platinum_edge_leg_total counter',
    `platinum_edge_leg_total{scheme="plain",reason="off"} ${d.plainOff}`,
    `platinum_edge_leg_total{scheme="plain",reason="no_certificate"} ${d.plainNoCert}`,
    `platinum_edge_leg_total{scheme="tls",reason="pinned"} ${d.tls}`,
    `platinum_edge_leg_total{scheme="refused",reason="no_certificate"} ${d.refusedNoCert}`,
    '# HELP platinum_edge_tls_failures_total TLS legs that failed before the edge answered: unverified = the pinned certificate did not verify.',
    '# TYPE platinum_edge_tls_failures_total counter',
    `platinum_edge_tls_failures_total{kind="unverified"} ${d.tlsUnverified}`,
    `platinum_edge_tls_failures_total{kind="failed"} ${d.tlsFailed}`,
  ];
}

export type StoredEdgeTls = { port: number; cert: string; spki: string; notAfter: string; at: string };

/**
 * A host's published certificate, or why not. What is stored is the certificate re-serialized
 * (never the request's bytes). `plainPort` is the CP's EDGE_PORT, which the TLS port may not be.
 */
export function validateEdgeTlsCert(body: unknown, plainPort: number, now = Date.now()): { ok: true; record: StoredEdgeTls } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as { cert?: unknown; port?: unknown };
  const port = b.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'port must be an integer 1-65535' };
  if (CP_TLS_PORT_REFUSED.includes(port) || port === plainPort) return { ok: false, error: `port ${port} is refused (${[...new Set([...CP_TLS_PORT_REFUSED, plainPort])].join(', ')})` };
  const pem = typeof b.cert === 'string' ? b.cert.trim() : '';
  if (!pem || pem.length > EDGE_TLS_CERT_MAX_CHARS) return { ok: false, error: `cert must be one PEM certificate of at most ${EDGE_TLS_CERT_MAX_CHARS} characters` };
  if ((pem.match(/-----BEGIN /g) ?? []).length !== 1 || !pem.startsWith('-----BEGIN CERTIFICATE-----')) return { ok: false, error: 'exactly one PEM certificate, nothing else' };
  let x: X509Certificate;
  try { x = new X509Certificate(pem); } catch { return { ok: false, error: 'not a parsable certificate' }; }
  const key = x.publicKey;
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return { ok: false, error: 'the key must be EC P-256' };
  if (x.subjectAltName !== `DNS:${CP_TLS_NAME}`) return { ok: false, error: `the certificate must name exactly ${CP_TLS_NAME}` };
  if (!x.ca) return { ok: false, error: 'the certificate must be its own CA (basicConstraints CA:TRUE): the CP pins it as the only trust anchor' };
  let selfSigned = false;
  try { selfSigned = x.checkIssued(x) && x.verify(key); } catch {}
  if (!selfSigned) return { ok: false, error: 'the certificate must be self-signed by its own key' };
  const from = Date.parse(x.validFrom), to = Date.parse(x.validTo);
  if (!(from <= now + 5 * 60_000)) return { ok: false, error: 'the certificate is not valid yet' };
  if (!(to > now + 24 * 3600_000)) return { ok: false, error: 'the certificate expires within a day' };
  if (to - from > 825 * 24 * 3600_000) return { ok: false, error: 'the certificate is valid for more than 825 days' };
  const spki = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
  return { ok: true, record: { port, cert: x.toString().trim() + '\n', spki, notAfter: new Date(to).toISOString(), at: new Date(now).toISOString() } };
}

const rowsOf = (r: unknown): any[] => (Array.isArray(r) ? r : ((r as { rows?: any[] })?.rows ?? []));

/** Can this control plane complete a handshake with `address:port` pinned to `tls`? null when it did, else why not. */
export type EdgeTlsReach = (address: string, port: number, tls: EdgeLegTls) => Promise<string | null>;
export const PUBLISH_VERIFY_TIMEOUT_MS = 5_000;
export const verifyEdgeTlsReachable: EdgeTlsReach = (address, port, tls) => new Promise((resolve) => {
  let done = false;
  // The socket is ended on every outcome: a host can point its address at a peer that never
  // answers, and a timed-out dial must not stay open.
  let sock: { terminate(): void } | undefined;
  const drop = () => { try { sock?.terminate(); } catch {} };
  const finish = (why: string | null) => { if (done) return; done = true; clearTimeout(timer); drop(); resolve(why); };
  const timer = setTimeout(() => finish(`no TLS handshake within ${PUBLISH_VERIFY_TIMEOUT_MS} ms`), PUBLISH_VERIFY_TIMEOUT_MS);
  Promise.resolve(Bun.connect({
    hostname: address, port, tls: pinnedTlsOptions(tls),
    socket: {
      open(s) { sock = s; if (done) drop(); },
      handshake(s, ok, err) { sock = s; finish(ok && !err ? null : `handshake: ${(err as any)?.code ?? err?.message ?? 'not verified'}`); },
      data() {},
      close() { finish('closed before the handshake'); },
      error(_s, e) { finish(`error: ${e?.message ?? e}`); },
      connectError(_s, e) { finish(`connect: ${e?.message ?? e}`); },
    },
  })).then((s) => { sock = s; if (done) drop(); }, (e) => finish(`connect: ${e?.message ?? e}`));
});

/**
 * POST /internal/hosts/self/edge-tls (api/hosts.ts): store a host's certificate on its own row,
 * or withdraw it. The caller is that host (its per-host key, never the shared admin token): a host
 * can only ever name the certificate the CP pins for itself.
 *
 *   publish   validated (validateEdgeTlsCert), then this CP dials the host's public address on that
 *             port pinned to it: only a certificate this CP can complete a handshake with is pinned,
 *             so a port the firewall drops or an edge that serves another key never cuts the host
 *             off (409, the edge retries). Stored by one atomic merge into hosts.metadata, as every
 *             other writer of the blob does, so a racing heartbeat neither loses nor restores it.
 *   withdraw  {withdraw: true}: the edge's listener is off or could not start. The pin goes, loudly:
 *             under prefer the host's legs are in clear (counted), under require they are refused.
 */
/** What the route audits for a call that changed (or re-asserted) the pin: never the PEM, only the key's hash prefix. */
export type EdgeTlsAudit = { action: 'host.edge_tls.pinned' | 'host.edge_tls.withdrawn'; metadata: Record<string, unknown> };

export async function recordEdgeTls(hostId: string, body: unknown, plainPort: number, deps: { reach?: EdgeTlsReach } = {}): Promise<{ status: number; body: Record<string, unknown>; audit?: EdgeTlsAudit }> {
  if (body && typeof body === 'object' && (body as { withdraw?: unknown }).withdraw === true) {
    const gone = rowsOf(await db.execute(sql`
      WITH prev AS (SELECT metadata->'edgeTls'->>'spki' AS spki FROM hosts WHERE id = ${hostId})
      UPDATE hosts SET metadata = metadata - 'edgeTls' WHERE id = ${hostId} AND metadata ? 'edgeTls'
      RETURNING (SELECT spki FROM prev) AS prev_spki`));
    if (gone.length) console.warn(`[edge-tls] ${hostId}: its edge WITHDREW its certificate (listener off or not started): legs to it are in clear under flags.edge_tls=prefer, refused under require`);
    return {
      status: 200, body: { ok: true, withdrawn: gone.length > 0 },
      audit: { action: 'host.edge_tls.withdrawn', metadata: { withdrawn: gone.length > 0, prev_spki: (gone[0]?.prev_spki ?? '').slice(0, 16) || null } },
    };
  }
  const v = validateEdgeTlsCert(body, plainPort);
  if (!v.ok) {
    console.warn(`[edge-tls] ${hostId}: refused a published certificate: ${v.error}`);
    return { status: 400, body: { error: v.error } };
  }
  const [h] = rowsOf(await db.execute(sql`SELECT public_ip FROM hosts WHERE id = ${hostId}`)) as Array<{ public_ip: string | null }>;
  if (!h) return { status: 404, body: { error: 'unknown host' } };
  if (!h.public_ip) return { status: 409, body: { error: 'this host has no public address to dial' } };
  if (!deps.reach) {
    const { isDisallowedHostIp } = await import('./net/publicEgress');
    const allowTestLoopback = process.env.NODE_ENV === 'test' && (h.public_ip === '127.0.0.1' || h.public_ip === '::1');
    if (!allowTestLoopback && isDisallowedHostIp(h.public_ip)) {
      console.warn(`[edge-tls] ${hostId}: refusing to dial disallowed host address ${h.public_ip}`);
      return { status: 400, body: { error: 'host public_ip is not a valid dialable host address' } };
    }
  }
  const why = await (deps.reach ?? verifyEdgeTlsReachable)(h.public_ip, v.record.port, { ca: v.record.cert, serverName: CP_TLS_NAME });
  if (why) {
    // The detail stays in this log: answered to the host it would tell, from this CP's network
    // position, what the host's address answers on a port.
    console.warn(`[edge-tls] ${hostId}: not pinned: this control plane could not complete a pinned TLS handshake with ${h.public_ip}:${v.record.port} (${why})`);
    return { status: 409, body: { error: 'this control plane could not complete a TLS handshake with that certificate on that port of this host; see the control plane log' } };
  }
  // `prev` reads the row as it was before this statement (for the log line only).
  const r = rowsOf(await db.execute(sql`
    WITH prev AS (SELECT metadata->'edgeTls' AS e FROM hosts WHERE id = ${hostId})
    UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('edgeTls', ${JSON.stringify(v.record)}::jsonb)
     WHERE id = ${hostId}
     RETURNING (SELECT e->>'spki' FROM prev) AS prev_spki, (SELECT e->>'port' FROM prev) AS prev_port`));
  if (!r.length) return { status: 404, body: { error: 'unknown host' } };
  const prev = r[0] as { prev_spki: string | null; prev_port: string | null };
  if (prev.prev_spki !== v.record.spki || Number(prev.prev_port) !== v.record.port) {
    console.log(`[edge-tls] ${hostId}: pinned certificate ${prev.prev_spki ? `${prev.prev_spki.slice(0, 16)} -> ` : ''}${v.record.spki.slice(0, 16)} on port ${v.record.port} (until ${v.record.notAfter})`);
  }
  const changed = prev.prev_spki !== v.record.spki || Number(prev.prev_port) !== v.record.port;
  return {
    status: 200, body: { ok: true, port: v.record.port, spki: v.record.spki, not_after: v.record.notAfter },
    audit: { action: 'host.edge_tls.pinned', metadata: {
      spki: v.record.spki.slice(0, 16), port: v.record.port, not_after: v.record.notAfter, changed,
      prev_spki: prev.prev_spki ? prev.prev_spki.slice(0, 16) : null,
    } },
  };
}
