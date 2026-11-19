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
  const prov = comps.find((c: any) => c?.key === 'provisioning');
  if (prov?.status === 'major_outage') {
    return { verdict: 'cannot_place', detail: `provisioning major_outage (${String(prov.detail ?? '').slice(0, 160)})` };
  }
  return { verdict: 'ok', detail: 'ok' };
}

export type PeerState = { bad: number; since: number | null; alertedAt: number | null };
export const initialPeerState = (): PeerState => ({ bad: 0, since: null, alertedAt: null });

/** One check's effect on a peer's state, and whether it pages or clears. */
export function stepPeer(
  prev: PeerState, verdict: PeerVerdict, now: number,
): { next: PeerState; action: 'none' | 'alert' | 'recovered' } {
  if (verdict === 'ok') {
    return { next: initialPeerState(), action: prev.alertedAt !== null ? 'recovered' : 'none' };
  }
  const bad = prev.bad + 1;
  const since = prev.since ?? now;
  const due = bad >= PEER_DOWN_AFTER && (prev.alertedAt === null || now - prev.alertedAt >= PEER_REALERT_MS);
  return { next: { bad, since, alertedAt: due ? now : prev.alertedAt }, action: due ? 'alert' : 'none' };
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
      if (r.ok) status = await r.json();
    } catch { /* a status page that cannot answer is not a placement outage on its own */ }
  }
  return verdictFrom(healthOk, status);
}

/** The peers this CP can address: every other public region with a resolvable origin. */
export function peerTargets(): Array<{ region: string; origin: string }> {
  const dc = process.env.PT_REGION?.trim() || null;
  const own = dc ? (publicRegionForDatacenter(dc) ?? dc) : null;
  const out: Array<{ region: string; origin: string }> = [];
  for (const region of regionKeys()) {
    if (region === own) continue;
    const origin = peerOriginForRegion(region);
    if (origin) out.push({ region, origin });
  }
  return out;
}

let started = false;

/** Start watching peer regions. Region-leader only (server.ts), so one page per region pair. */
export function startPeerRegionWatch(): void {
  if (started) return;
  started = true;
  const peers = peerTargets();
  if (!peers.length) {
    console.log('[peer-watch] no addressable peer region (single-region, or no PT_REGIONAL_API/PT_CP_PEER_ORIGINS) — off');
    return;
  }
  console.log(`[peer-watch] watching ${peers.map((p) => `${p.region}=${p.origin}`).join(', ')} every ${PEER_CHECK_MS / 1000}s`);
  const states = new Map<string, PeerState>();
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      for (const p of peers) {
        const { verdict, detail } = await checkPeer(p.origin);
        const prev = states.get(p.region) ?? initialPeerState();
        const { next, action } = stepPeer(prev, verdict, Date.now());
        states.set(p.region, next);
        if (action === 'alert') {
          const mins = Math.round((Date.now() - (next.since ?? Date.now())) / 60_000);
          capabilityLost(
            `region.peer.${p.region}.${verdict}`,
            verdict === 'unreachable'
              ? `the ${p.region} control plane (${p.origin}) has not answered /health for ${next.bad} checks (~${mins} min). ` +
                `Its own alerting runs on that CP and cannot report this. Customers in ${p.region} cannot create, start ` +
                `or reach sandboxes. Check the CP box and its provider (maintenance, power, network) first.`
              : `the ${p.region} control plane answers but reports it cannot place new sandboxes: ${detail}, for ` +
                `${next.bad} checks (~${mins} min). Check its hosts' heartbeat and CP->host :18048 reachability.`,
            { region: p.region, origin: p.origin, verdict, checks: next.bad, since: next.since },
          );
        } else if (action === 'recovered') {
          console.log(`[peer-watch] ${p.region} recovered (${p.origin})`);
          capabilityLost(`region.peer.${p.region}.recovered`, `the ${p.region} control plane is answering and placing again`,
            { region: p.region, origin: p.origin }, 'warning');
        } else if (verdict !== 'ok') {
          console.warn(`[peer-watch] ${p.region} ${verdict} (${next.bad}/${PEER_DOWN_AFTER}): ${detail}`);
        }
      }
    } finally {
      running = false;
    }
  }, PEER_CHECK_MS);
}
