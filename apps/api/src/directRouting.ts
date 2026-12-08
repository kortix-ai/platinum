// DIRECT ROUTING, THE CONTROL PLANE'S HALF (apps/edge/src/directRouting.ts says what it is).
//
// A host edge's direct listener serves a preview or a browser's CDP connection without this
// control plane in the byte path, so everything the CP path decides from the database is decided
// here instead, once per connection, and again for every open socket on every sync:
//
//   admitDirect   POST /internal/hosts/self/direct-admit (api/hosts.ts), the host's own key.
//                 For one (sandbox, port, token): the sandbox exists and is placed on the asking
//                 host; its org holds the grant (directRoutingEnabled); the port is exposed and
//                 the token verifies against its generation (rotate and unexpose cut it); the
//                 token is not revoked; and on a browser's CDP port: no handoff is active (the
//                 CP relay holds an agent's commands during one, the direct path cannot), the
//                 browser is not a restricted one awaiting its upgrade (liveRelay.ts refuses
//                 those too), and it is not a session that ends on idle (an open socket must be
//                 seen by the held-socket beat, compat/browsers/heldActivity.ts, which only a
//                 CP relay writes). Answers the route the edge serves with: never one from the
//                 request.
//   syncDirect    POST /internal/hosts/self/direct-sync: the edge's open sockets (grouped by
//                 grant), judged by the same rules but expiry (an open socket is not cut by its
//                 URL's expiry, as on the CP path: sandboxProxy.ts rejudgeProxySockets), and the
//                 requests it served and sandboxes it saw active, metered and counted as activity
//                 for sandboxes placed on that host only, whatever the body claims.
//
// Every refusal answers a reason the edge passes to the client in x-pt-edge-verdict; a refused
// direct request can always take the control-plane URL. The browser handoff's close is
// directClose.ts.

import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes } from './db/schema';
import { previewTokenSecret } from './hmac';
import { previewTokenClaims, verifyPreviewToken } from '../../edge/src/previewToken';
import { directRoutingEnabled } from './config';
import { revokedAmong, tokenRevoked } from './previewRevocation';
import { ROUTE_CACHE_TTL_MS } from './previewRouteCache';
import { bumpRequests } from './requestMeter';
import { touchActivity } from './sandboxProxy';
import { BROWSER_PORT } from './browsers/image';
import { HANDOFF_KEY_PREFIX } from './browsers/handoffKey';
import { isCurrent, RESTRICTED_ENV_SQL } from './browsers/restrictedGate';
import { sandboxesEndingOnIdle } from './compat/browsers/heldActivity';
import { markDirectHost } from './directClose';
import { directSuffixConfig } from './directSuffix';
import { rateAllow } from './rateLimit';

/** How long the edge may keep an open direct socket past the send time of the last sync that
 *  confirmed it (apps/edge/src/directSockets.ts). Said in every sync answer. */
export const DIRECT_LEASE_MS = 30_000;
/** The most requests one sync reports for one sandbox: the edge carries the rest to its next sync
 *  (apps/edge/src/directSockets.ts SYNC_MAX_SERVED_PER_SANDBOX), and this meters every one it is sent. */
export const DIRECT_METER_MAX_PER_SYNC = 10_000;
/** One org's admissions on one control plane process, a second: one tenant's cheap tokens cannot use
 *  up a host's whole admission budget (api/hosts.ts direct-admit). */
export const DIRECT_ADMIT_ORG_RATE_PER_S = 25;
export const DIRECT_ADMIT_ORG_BURST = 100;
const envNum = (name: string, dflt: number) => { const v = Number(process.env[name] ?? ''); return Number.isFinite(v) && v > 0 ? v : dflt; };

const SHORT_ID = /^[0-9a-hjkmnp-tv-z]{26}$/i;
const SANDBOX_ID = /^sbx_[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$/;

export const DirectAdmitBody = z.object({
  short_id: z.string().regex(SHORT_ID),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1).max(8192),
  upgrade: z.boolean().optional(),
  // The domain the edge serves its direct names under: refused unless it is this CP's own direct
  // domain, and that one is allowed (directSuffix.ts).
  suffix: z.string().min(1).max(253),
});

export const DirectSyncBody = z.object({
  sockets: z.array(z.object({
    sandbox: z.string().regex(SANDBOX_ID),
    port: z.number().int().min(1).max(65535),
    token: z.string().min(1).max(8192),
    count: z.number().int().min(1).max(1_000_000),
  })).max(2000).default([]),
  served: z.record(z.string().regex(SANDBOX_ID), z.number().int().min(0).max(DIRECT_METER_MAX_PER_SYNC)).default({}),
  active: z.array(z.string().regex(SANDBOX_ID)).max(2000).default([]),
});

type Row = {
  id: string; host_id: string | null; org_id: string; user_id: string | null; internal_org: boolean;
  internal_ip: string | null; exposed_ports: number[] | null; exposures: Record<string, { public?: boolean; generation?: number }> | null;
  state: string; deleted: boolean; auto_resume: boolean | null;
  browser_id: string | null; handoff_active: boolean; restricted: boolean; restricted_version: number | null;
};

/** The sandboxes, with what admission and sync judge: placement, exposure, browser, handoff,
 *  restricted CDP. One statement for any number of ids. */
async function readRows(ids: string[]): Promise<Map<string, Row>> {
  if (!ids.length) return new Map();
  const rows = await db.execute(sql`
    SELECT ${sandboxes.id} AS id, ${sandboxes.hostId} AS host_id, ${sandboxes.orgId} AS org_id, ${sandboxes.createdBy} AS user_id,
           (COALESCE(o.metadata->>'internal', '') = 'true') AS internal_org,
           ${sandboxes.internalIp} AS internal_ip, ${sandboxes.exposedPorts} AS exposed_ports,
           ${sandboxes.metadata}->'exposures' AS exposures, ${sandboxes.state} AS state,
           (${sandboxes.deletedAt} IS NOT NULL) AS deleted, ${sandboxes.autoResume} AS auto_resume,
           b.id AS browser_id,
           COALESCE(h.value->>'status' = 'active' AND (h.value->>'expires_at')::timestamptz > now(), false) AS handoff_active,
           ${RESTRICTED_ENV_SQL} AS restricted, b.restricted_cdp_version AS restricted_version
      FROM ${sandboxes}
      LEFT JOIN browsers b ON b.sandbox_id = ${sandboxes.id} AND b.deleted_at IS NULL
      LEFT JOIN region_state h ON h.key = ${HANDOFF_KEY_PREFIX}::text || ${sandboxes.id}
      LEFT JOIN bauth_organization o ON o.id = ${sandboxes.orgId}
     WHERE ${sandboxes.id} = ANY(${`{${ids.filter((i) => SANDBOX_ID.test(i)).join(',')}}`}::text[])`) as unknown as Row[];
  return new Map(rows.map((r) => [r.id, r]));
}

type Verdict = { ok: true } | { ok: false; status: number; reason: string };

/**
 * The rules both admission and sync apply to one grant on a sandbox `row` for `hostId`, in this
 * order. `nowSec` is the token's expiry clock: an admission judges it, a sync (an open socket)
 * does not (0), as the CP path does. Revocation and the browser's own checks are the callers'
 * (they batch them).
 */
export async function judgeGrant(row: Row | undefined, hostId: string, port: number, token: string, nowSec: number): Promise<Verdict> {
  if (!row || row.deleted) return { ok: false, status: 404, reason: 'no-such-sandbox' };
  if (row.host_id !== hostId) return { ok: false, status: 404, reason: 'sandbox-not-on-this-host' };
  if (!directRoutingEnabled(row.org_id)) return { ok: false, status: 403, reason: 'direct-not-granted' };
  if (!(row.exposed_ports ?? []).includes(port)) return { ok: false, status: 404, reason: 'port-not-exposed' };
  const secret = previewTokenSecret();
  if (!secret) return { ok: false, status: 503, reason: 'direct-unavailable' };
  const generation = row.exposures?.[String(port)]?.generation ?? 0;
  if (!(await verifyPreviewToken(token, secret, row.id, port, generation, nowSec))) return { ok: false, status: 404, reason: 'bad-token' };
  return { ok: true };
}

/** A browser's CDP port: what only a CP relay can do for it (module comment). */
function browserRefusal(row: Row, idleHeld: Set<string>): Verdict {
  if (row.handoff_active) return { ok: false, status: 409, reason: 'handoff-active' };
  if (row.restricted && !isCurrent(row.restricted_version)) return { ok: false, status: 409, reason: 'restricted-stale' };
  if (idleHeld.has(row.id)) return { ok: false, status: 409, reason: 'idle-held' };
  return { ok: true };
}

export type DirectAnswer = { status: number; body: Record<string, unknown> };
const refuse = (status: number, reason: string): DirectAnswer => ({ status, body: { ok: false, reason, cache_ms: status >= 500 || status === 429 ? 0 : ROUTE_CACHE_TTL_MS } });

export async function admitDirect(hostId: string, raw: unknown): Promise<DirectAnswer> {
  const parsed = DirectAdmitBody.safeParse(raw);
  if (!parsed.success) return refuse(400, 'bad-request');
  const { short_id, port, token, upgrade } = parsed.data;
  // The domain first: a direct name inside the dashboard's or the API's domain is never served, and
  // an edge serving another domain than this CP's direct one is not this CP's to admit.
  const dom = directSuffixConfig();
  if (dom.problem !== null) {
    console.warn(`[direct-routing] admission refused: ${dom.problem}`);
    return refuse(403, 'direct-suffix-refused');
  }
  if (parsed.data.suffix.toLowerCase().replace(/^\.+|\.+$/g, '') !== dom.suffix) return refuse(403, 'direct-suffix-refused');
  const secret = previewTokenSecret();
  if (!secret) return refuse(503, 'direct-unavailable');
  // The sandbox is the one the token names, read by its exact id: a token for another sandbox, or
  // one this installation did not sign, never costs the read.
  const claims = await previewTokenClaims(token, secret);
  if (!claims || claims.s.toLowerCase() !== `sbx_${short_id.toLowerCase()}` || claims.p !== port) return refuse(404, 'bad-token');
  // A WebSocket that may be an agent's on a browser marks this host BEFORE the handoff is read:
  // a handoff whose row commits after that read finds the mark when it looks (it looks after its
  // row commits), and tells the edge to close (directClose.ts). Marked after the read, a handoff
  // committing in between would find no mark and open its input over this socket. No mark, no
  // socket.
  if (upgrade && port === BROWSER_PORT) {
    try { await markDirectHost(hostId); } catch { return refuse(503, 'direct-unavailable'); }
  }
  const row = (await readRows([claims.s])).get(claims.s);
  const v = await judgeGrant(row, hostId, port, token, Math.floor(Date.now() / 1000));
  if (!v.ok) return refuse(v.status, v.reason);
  let revoked: boolean;
  try { revoked = await tokenRevoked(token); } catch { return refuse(503, 'revocation-unavailable'); }
  if (revoked) return refuse(404, 'bad-token');
  // The org pays only for an admission it would get: a token sent to every host's listener (placed
  // on one), a revoked one, or one for a port no longer exposed costs it nothing, so a shared preview
  // link cannot drive the org to 429 everywhere. The edge caches what it is granted (1 s).
  if (!rateAllow(`direct-admit-org:${row!.org_id}`, envNum('PT_DIRECT_ADMIT_ORG_RATE_PER_S', DIRECT_ADMIT_ORG_RATE_PER_S), envNum('PT_DIRECT_ADMIT_ORG_BURST', DIRECT_ADMIT_ORG_BURST))) {
    return refuse(429, 'rate-limited');
  }
  const browser = !!row!.browser_id && port === BROWSER_PORT;
  if (browser) {
    let idleHeld: Set<string>;
    try { idleHeld = await sandboxesEndingOnIdle([row!.id]); } catch { return refuse(503, 'direct-unavailable'); }
    const b = browserRefusal(row!, idleHeld);
    if (!b.ok) return refuse(b.status, b.reason);
  }
  const r = row!;
  return {
    status: 200,
    body: {
      ok: true, browser, cache_ms: ROUTE_CACHE_TTL_MS,
      route: {
        id: r.id, internal_ip: r.internal_ip, ports: r.exposed_ports ?? [], org_id: r.org_id, state: r.state,
        deleted: r.deleted, exposures: r.exposures ?? {}, auto_resume: r.auto_resume !== false,
      },
    },
  };
}

export async function syncDirect(hostId: string, raw: unknown): Promise<DirectAnswer> {
  const parsed = DirectSyncBody.safeParse(raw);
  if (!parsed.success) return { status: 400, body: { error: 'bad-request' } };
  const { sockets, served, active } = parsed.data;
  const ids = [...new Set([...sockets.map((s) => s.sandbox), ...Object.keys(served), ...active])];
  const rows = await readRows(ids);
  // Metering and activity only for sandboxes on this host, whatever the body claims.
  for (const [id, n] of Object.entries(served)) {
    const r = rows.get(id);
    if (!r || r.deleted || r.host_id !== hostId || !n) continue;
    // n is at most DIRECT_METER_MAX_PER_SYNC (the body's schema): every request reported is metered.
    for (let i = 0; i < n; i++) bumpRequests(r.id, r.org_id, r.user_id ?? null, r.internal_org === true);
  }
  for (const id of new Set(active)) {
    const r = rows.get(id);
    if (r && !r.deleted && r.host_id === hostId) touchActivity(r.id);
  }
  if (!sockets.length) return { status: 200, body: { close: [], lease_ms: DIRECT_LEASE_MS } };
  // A direct domain refused now (directSuffix.ts) ends every open socket.
  const dom = directSuffixConfig();
  if (dom.problem !== null) {
    return { status: 200, body: { close: sockets.map((s) => ({ sandbox: s.sandbox, port: s.port, token: s.token, reason: 'direct-suffix-refused' })), lease_ms: DIRECT_LEASE_MS } };
  }
  // A database that cannot say what is revoked confirms nothing: the edge's leases run out.
  const revoked = await revokedAmong(sockets.map((s) => s.token));
  const browserIds = sockets.filter((s) => s.port === BROWSER_PORT && rows.get(s.sandbox)?.browser_id).map((s) => s.sandbox);
  const idleHeld = browserIds.length ? await sandboxesEndingOnIdle([...new Set(browserIds)]) : new Set<string>();
  const close: { sandbox: string; port: number; token: string; reason: string }[] = [];
  let agentSockets = false;
  for (const s of sockets) {
    const row = rows.get(s.sandbox);
    const v = await judgeGrant(row, hostId, s.port, s.token, 0);
    if (!v.ok) { close.push({ sandbox: s.sandbox, port: s.port, token: s.token, reason: v.reason }); continue; }
    if (revoked.has(s.token)) { close.push({ sandbox: s.sandbox, port: s.port, token: s.token, reason: 'revoked' }); continue; }
    if (row!.browser_id && s.port === BROWSER_PORT) {
      const b = browserRefusal(row!, idleHeld);
      if (!b.ok) { close.push({ sandbox: s.sandbox, port: s.port, token: s.token, reason: b.reason }); continue; }
      agentSockets = true;
    }
  }
  // Still holding an agent's socket on a browser: keep the host marked for a handoff's close.
  if (agentSockets) await markDirectHost(hostId);
  return { status: 200, body: { close, lease_ms: DIRECT_LEASE_MS } };
}
