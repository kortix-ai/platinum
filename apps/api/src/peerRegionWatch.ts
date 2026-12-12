// A region's control plane cannot page about its own absence.
//
// prod us-east 2026-11-19: the provider's VPS migration powered the region's only
// CP off at 05:25 and it stayed off 95 min. Nothing paged: every alert path for
// us-east (alert-cron, capabilityLost, the status sampler) runs ON that CP. When
// it came back it could not reach its host and logged "provisioning
// major_outage" 72 times to Sentry, and the first human to hear of any of it was
// a customer, five hours in.
//
// So every region's leader watches its peers from the outside, over the public
// endpoints a customer would use: /health answering, and /status.json not saying
// provisioning is in major outage. Three bad checks in a row (about 3 min) page
// through capabilityLost, the same channel as every other production error, with
// the fingerprint region.peer.<region>.<verdict>. EU (Scaleway) watches us-east
// (Hivelocity) and the reverse: different providers, so one maintenance window
// cannot silence both the outage and its alarm.

import { regionKeys, publicRegionForDatacenter } from './regions';
import { peerOriginForRegion } from './peerWake';
import { capabilityLost } from './capabilityLoss';

export type PeerVerdict = 'ok' | 'unreachable' | 'cannot_place';

export const PEER_CHECK_MS = 60_000;
/** Consecutive bad checks before paging: about 3 min, past a blue-green swap. */
export const PEER_DOWN_AFTER = 3;
/** A peer still down is re-paged this often, so a page acknowledged and forgotten comes back. */
export const PEER_REALERT_MS = 30 * 60_000;
const HEALTH_TIMEOUT_MS = 8_000;
const STATUS_TIMEOUT_MS = 10_000;

/** What one check of a peer says. `status` is its parsed /status.json, or null. */
export function verdictFrom(healthOk: boolean, status: unknown): { verdict: PeerVerdict; detail: string } {
  if (!healthOk) return { verdict: 'unreachable', detail: '/health did not answer 2xx' };
  const comps = Array.isArray((status as any)?.components) ? (status as any).components : [];
  // /status.json answers 503 {overall:'major_outage', error} when the peer cannot
  // compute its own status (server.ts): the peer is saying it is in outage.
  if (!comps.length && (status as any)?.overall === 'major_outage') {
    return { verdict: 'cannot_place', detail: `status unavailable: ${String((status as any).error ?? '').slice(0, 160)}` };
  }
  const prov = comps.find((c: any) => c?.key === 'provisioning');
  if (prov?.status === 'major_outage') {
    return { verdict: 'cannot_place', detail: `provisioning major_outage (${String(prov.detail ?? '').slice(0, 160)})` };
  }
  return { verdict: 'ok', detail: 'ok' };
}

export type PeerState = { verdict: PeerVerdict; bad: number; since: number | null; alertedAt: number | null };
export const initialPeerState = (): PeerState => ({ verdict: 'ok', bad: 0, since: null, alertedAt: null });

export type PeerAction = { kind: 'alert' | 'recovered'; verdict: Exclude<PeerVerdict, 'ok'> };

/**
 * One check's effect on a peer. State is per verdict: unreachable and
 * cannot_place are different outages with different fingerprints, so a peer that
 * comes back unable to place (the 11-19 shape: off 95 min, then up without its
 * private network for 3 h) resolves the first page and pages the second on its
 * own third check, rather than waiting out the first one's re-alert interval.
 */
export function stepPeer(prev: PeerState, verdict: PeerVerdict, now: number): { next: PeerState; actions: PeerAction[] } {
  const actions: PeerAction[] = [];
  const changed = verdict !== prev.verdict;
  if (changed && prev.verdict !== 'ok' && prev.alertedAt !== null) actions.push({ kind: 'recovered', verdict: prev.verdict });
  if (verdict === 'ok') return { next: initialPeerState(), actions };
  const base = changed ? { bad: 0, since: now, alertedAt: null as number | null } : prev;
  const bad = base.bad + 1;
  const since = base.since ?? now;
  const due = bad >= PEER_DOWN_AFTER && (base.alertedAt === null || now - base.alertedAt >= PEER_REALERT_MS);
  if (due) actions.push({ kind: 'alert', verdict });
  return { next: { verdict, bad, since, alertedAt: due ? now : base.alertedAt }, actions };
}

async function checkPeer(origin: string): Promise<{ verdict: PeerVerdict; detail: string }> {
  let healthOk = false;
  try {
    const r = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    healthOk = r.ok;
  } catch { /* unreachable is the verdict */ }
  let status: unknown = null;
  if (healthOk) {
    try {
      const r = await fetch(`${origin}/status.json`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      status = await r.json().catch(() => null);
    } catch { /* a status page that cannot answer is not a placement outage on its own */ }
  }
  return verdictFrom(healthOk, status);
}

/** The peers this CP can address: every other public region with a resolvable origin. */
export function peerTargets(): Array<{ region: string; origin: string }> {
  const dc = process.env.PT_REGION?.trim() || null;
  // Without our own region we cannot tell a peer from ourselves; watching our own
  // origin would page about ourselves through our own (possibly broken) path.
  if (!dc) return [];
  const own = publicRegionForDatacenter(dc) ?? dc;
  const out: Array<{ region: string; origin: string }> = [];
  for (const region of regionKeys()) {
    if (region === own) continue;
    const origin = peerOriginForRegion(region);
    if (origin) out.push({ region, origin });
  }
  return out;
}

let started = false;

function alertDetail(region: string, origin: string, verdict: Exclude<PeerVerdict, 'ok'>): string {
  // STABLE TEXT: Sentry groups by message, so counts and durations live in the
  // event context, never here (observability.ts captureMessage).
  return verdict === 'unreachable'
    ? `the ${region} control plane (${origin}) is not answering /health from this region. Its own alerting runs on ` +
      `that CP and cannot report this. New creates, starts, exec and API calls in ${region} fail; sandboxes already ` +
      `running there may keep serving. Check the CP box and its provider (maintenance, power, network) first.`
    : `the ${region} control plane (${origin}) answers but reports it cannot place new sandboxes (provisioning ` +
      `major_outage). Check its hosts' heartbeats and the CP->host :18048 path.`;
}

/** Start watching peer regions. Region-leader only (server.ts), so one page per region pair. */
export function startPeerRegionWatch(): void {
  if (started) return;
  started = true;
  const initial = peerTargets();
  console.log(initial.length
    ? `[peer-watch] watching ${initial.map((p) => `${p.region}=${p.origin}`).join(', ')} every ${PEER_CHECK_MS / 1000}s`
    : '[peer-watch] no addressable peer region (no PT_REGION, single-region, or no PT_REGIONAL_API/PT_CP_PEER_ORIGINS) — idle, re-checked each minute');
  const states = new Map<string, PeerState>();
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      // Re-resolved every tick: the region map and api_origin are editable live.
      for (const p of peerTargets()) {
        const { verdict, detail } = await checkPeer(p.origin);
        const prev = states.get(p.region) ?? initialPeerState();
        const { next, actions } = stepPeer(prev, verdict, Date.now());
        states.set(p.region, next);
        for (const a of actions) {
          const key = `region.peer.${p.region}.${a.verdict}`;
          if (a.kind === 'alert') {
            capabilityLost(key, alertDetail(p.region, p.origin, a.verdict), {
              alertKey: key, region: p.region, origin: p.origin, verdict: a.verdict, detail,
              checks: next.bad, since: next.since ? new Date(next.since).toISOString() : null,
            });
          } else {
            console.log(`[peer-watch] ${p.region} ${a.verdict} cleared (${p.origin})`);
            capabilityLost(`${key}.recovered`, `the ${p.region} control plane is no longer ${a.verdict === 'unreachable' ? 'unreachable' : 'unable to place'}`,
              { alertKey: `${key}.recovered`, region: p.region, origin: p.origin }, 'warning');
          }
        }
        if (verdict !== 'ok' && !actions.length) console.warn(`[peer-watch] ${p.region} ${verdict} (${next.bad}/${PEER_DOWN_AFTER}): ${detail}`);
      }
    } finally {
      running = false;
    }
  }, PEER_CHECK_MS);
}
