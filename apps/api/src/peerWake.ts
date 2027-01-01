// Cross-control-plane host wake.
//
// THE GAP. commandWake.ts is an in-process bus: "something enqueued a command" is
// connected to "a host is long-polling for one" through a Map in ONE Bun process.
// That was sufficient while every host polled the only CP. With a second region it
// is not: a host long-polls its OWN region's CP (invmAgent.ts forbids any other CP
// from dialling it, and CONTROL_PLANE_URL on the host points at its region), while
// `POST /v1/sandboxes` — the create — is served by whichever CP the client reached,
// normally the apex in the EU. The EU CP inserts the host_commands row (correct, the
// queue is the shared Postgres), fires wakeHost() into its own empty Map, and the US
// host finds the command only when its current poll window expires: up to
// MAX_POLL_WAIT_MS (8 s since 2026-10-14, was 25 s), against a create p50 of 0.38 s. No error, no log line,
// just "the US region feels slow".
//
// THE FIX. When a wake finds no local waiter and the host belongs to another region,
// POST /internal/wake/:hostId to that region's CP. That CP resolves its own waiters
// (wakeLocal — never wakeHost, so a nudge cannot fan out again). The create
// transaction stays on the CP that received it, against the database it sits next
// to; only a 1-byte nudge crosses the Atlantic.
//
// WHAT THIS IS NOT. Not a delivery guarantee. The row is durable before the nudge is
// sent, and the host's wait window is the backstop exactly as commandWake.ts
// promises: a lost nudge costs one window of latency, never a command. So every
// failure here is swallowed, counted, and rate-limit logged.
//
// Cost model, deliberately bounded:
//   - the host→region lookup is one indexed SELECT, cached 60 s per host (a host's
//     region does not change while it is registered; a stale entry costs one window);
//   - one nudge in flight per host — a wake that arrives mid-flight sets `again`
//     and exactly one more nudge follows, so a burst of N enqueues is ≤2 requests;
//   - 3 s send timeout, no retry: by the time a retry would land, the window is
//     nearly over anyway.
import { db } from './db/client';
import { sql } from 'drizzle-orm';
import { setRemoteWakeHook } from './commandWake';
import { PT_REGION } from './cpRegion';
import { apiOriginForRegion, myDatacenters, publicRegionForDatacenter } from './regions';

const REGION_TTL_MS = 60_000;
const NEG_TTL_MS = 5_000;
const SEND_TIMEOUT_MS = 3_000;
const CACHE_CAP = 10_000;
const LOG_EVERY_MS = 30_000;

type Owner = { mine: boolean; pub: string | null; exp: number };
const owners = new Map<string, Owner>();
const inFlight = new Map<string, { again: boolean }>();

/** Counters for /metrics and tests. `skipped` = decided not to send (own host, no origin, no token). */
export const peerWakeStats = { sent: 0, failed: 0, skipped: 0, coalesced: 0, lookups: 0 };

/**
 * Where a peer region's CP is reached.
 *
 * PT_CP_PEER_ORIGINS="us-east=https://us-east.api.platinum.dev,eu-west=https://..."
 * wins when set — it lets a region be nudged before its public hostname exists, or
 * over a private path. Otherwise the regional API origin is used, which is only
 * meaningful once PT_REGIONAL_API=1 has turned it on; before that
 * apiOriginForRegion() returns the apex for every region, and nudging the apex
 * would nudge ourselves, so the answer is "unaddressable" (null) and the wait
 * window stays the delivery path, as today.
 */
export function peerOriginForRegion(pub: string): string | null {
  const raw = process.env.PT_CP_PEER_ORIGINS?.trim();
  if (raw) {
    for (const part of raw.split(',')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      if (k === pub && v) return v.replace(/\/+$/, '');
    }
    return null;
  }
  const origin = apiOriginForRegion(pub);
  return origin === apiOriginForRegion(null) ? null : origin;
}

export function peerToken(): string | null {
  return process.env.PT_CP_PEER_TOKEN ?? process.env.ADMIN_TOKEN ?? null;
}

async function ownerOf(hostId: string): Promise<Owner> {
  const now = Date.now();
  const hit = owners.get(hostId);
  if (hit && hit.exp > now) return hit;
  peerWakeStats.lookups++;
  const rows = await db.execute(sql`SELECT region FROM hosts WHERE id = ${hostId} LIMIT 1`) as Array<{ region: string | null }>;
  const dc = rows[0]?.region ?? null;
  const dcs = myDatacenters();
  // Fail-open to "mine" whenever we cannot prove otherwise — unknown host, host
  // with no region, single-region CP. "Mine" means no nudge, which is today's
  // behaviour, never a nudge to the wrong place.
  const mine = !dc || !dcs || dcs.includes(dc);
  const owner: Owner = { mine, pub: mine ? null : publicRegionForDatacenter(dc), exp: now + (rows.length ? REGION_TTL_MS : NEG_TTL_MS) };
  if (owners.size >= CACHE_CAP) owners.clear();
  owners.set(hostId, owner);
  return owner;
}

async function send(hostId: string, origin: string): Promise<void> {
  const token = peerToken();
  if (!token) { peerWakeStats.skipped++; warn('no-token', 'PT_CP_PEER_TOKEN/ADMIN_TOKEN unset — cannot nudge a peer control plane'); return; }
  const res = await fetch(`${origin}/internal/wake/${encodeURIComponent(hostId)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  peerWakeStats.sent++;
}

const lastLog = new Map<string, number>();
function warn(key: string, msg: string): void {
  const now = Date.now();
  if ((lastLog.get(key) ?? 0) + LOG_EVERY_MS > now) return;
  lastLog.set(key, now);
  console.warn(`[peer-wake] ${msg}`);
}

/**
 * The hook commandWake.ts calls when a wake found no local waiter. Synchronous,
 * never throws, never blocks the enqueue that triggered it.
 */
export function remoteWake(hostId: string): void {
  if (!myDatacenters()) return;                       // single-region CP: every host is ours
  const state = inFlight.get(hostId);
  if (state) { state.again = true; peerWakeStats.coalesced++; return; }
  const mine = { again: false };
  inFlight.set(hostId, mine);
  void (async () => {
    try {
      do {
        mine.again = false;
        let owner: Owner;
        try { owner = await ownerOf(hostId); }
        catch (e: any) { peerWakeStats.failed++; warn('lookup', `host ${hostId} region lookup failed: ${e?.message ?? e}`); break; }
        if (owner.mine || !owner.pub) { peerWakeStats.skipped++; break; }
        const origin = peerOriginForRegion(owner.pub);
        if (!origin) { peerWakeStats.skipped++; warn(`origin:${owner.pub}`, `host ${hostId} is in ${owner.pub} but that region has no reachable control plane (set PT_CP_PEER_ORIGINS or PT_REGIONAL_API=1); its poll window is the delivery path`); break; }
        try { await send(hostId, origin); }
        catch (e: any) { peerWakeStats.failed++; warn(`send:${origin}`, `nudge to ${origin} for host ${hostId} failed: ${e?.message ?? e}`); }
      } while (mine.again);
    } finally {
      inFlight.delete(hostId);
    }
  })();
}

/** Wire the hook. A no-op on a single-region CP (PT_REGION unset), so nothing changes there. */
export function installPeerWake(): void {
  if (!PT_REGION) return;
  setRemoteWakeHook(remoteWake);
  console.log(`[peer-wake] installed: wakes for hosts outside ${PT_REGION} are handed to their region's control plane`);
}

/** Test-only. */
export function resetPeerWakeForTests(): void {
  owners.clear();
  inFlight.clear();
  lastLog.clear();
  for (const k of Object.keys(peerWakeStats) as Array<keyof typeof peerWakeStats>) peerWakeStats[k] = 0;
}
