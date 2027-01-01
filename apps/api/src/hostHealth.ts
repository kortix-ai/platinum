// CP->host reachability probe. Closes the blind spot that let a network-
// partitioned host keep receiving sandboxes: a host's heartbeat proves host->CP
// works, but exec/files travel CP->host:18048 (the vsock-rpc proxy). A host can
// be `ready` + heartbeating while the CP cannot reach it — sandboxes placed
// there have dead exec/files (the waw-3 partition, 2026-06-02). So every cycle
// the (leader) CP probes the exact proxy path and records hosts.metadata
// .proxy_reachable; the scheduler/status exclude hosts where it is false. Self-
// healing: when the path recovers, the next probe flips it back and the host
// returns to the pool — no manual cordon/uncordon.

// Timer-driven loop: uses the reserved control pool, not the request pool.
import { dbControl as db } from './db/client';
import { hosts } from './db/schema';
import { sql } from 'drizzle-orm';
import { dialsPublic, probeHostProxy, lastHostProbeError, usingPublicPath } from './invmAgent';
import { recordHostEvent } from './hostEvents';
import { isKnownDatacenter } from './regions';
import { regionScope } from './regionSql';
import { edgeAuthority } from './edgePort';
import { resolveRouteHintSecret } from '../../edge/src/routeHint';
import { edgeProbeHeaders, edgeRouteSourceOf } from '../../edge/src/edgeProbe';

// Warn ONCE per unmapped datacenter: a host whose region isn't in the public
// region registry (src/regions.ts) is invisible to public-region placement.
// Flags a newly-added DC that someone forgot to map, loudly, in the CP log.
const _warnedUnmappedDcs = new Set<string>();

// Which address last answered each host's edge probe, so the fallback is
// reported as a TRANSITION and not once per probe cycle. See edgeViaTransition.
const lastEdgeVia = new Map<string, 'public' | 'internal' | null>();

const PROBE_INTERVAL_MS = 30_000;
let started = false;

// How many CONSECUTIVE failed probes before we call it an outage.
//
// A host ROLL restarts platinum-host-agent, so :18048 disappears for a few
// seconds of entirely planned work. Measured on prod across 10 days — every
// Stopping→Started window on the three live hosts, n=38 — the agent is down
// 0.1–20.1s, while the probe cadence is a steady 33.2s (53 consecutive gaps off
// the CP journal). So a roll can fail AT MOST ONE probe. At N=1 (the old
// behaviour) that single probe booked severity='error' and paged: the 2026-08-06
// roll produced two error events, 33.3s and 33.2s wide, for healthy machines.
//
// Every GENUINE host-down in the same window failed at least 8 consecutive
// probes (shortest real outage measured: 259.1s). So N=2 separates them cleanly:
// 0 of 38 rolls alert, 7 of 7 real outages alert. N=3 buys nothing and doubles
// the delay.
//
// What this costs: a real partition is reported one cycle (~33s) later. That is
// only the ALERT — the scheduling exclusion waits only for the first re-probe
// (~5 s, see proxyReachableWrite), and the scheduler/status/placement paths all
// gate on that column. Containment still lands within seconds; only the page
// waits for the full cycle.
const UNREACHABLE_PROBES_TO_ALERT = 2;

// Consecutive failed probes per host, and whether we have already announced the
// outage. In-process, and therefore EMPTY after every CP restart — which is the
// trap this code fell into once already (see decideProxySpeak).
const consecProxyFail = new Map<string, number>();
const announcedProxyDown = new Set<string>();

/**
 * Should this probe result be announced?
 *
 * Exported and pure so the test exercises THE REAL DECISION. The first version
 * of this shipped with a test that re-implemented the logic locally; changing
 * UNREACHABLE_PROBES_TO_ALERT from 2 to 5 left the suite green, which is how the
 * regression below reached production.
 *
 * `prevReachable` is hosts.proxy_reachable, i.e. DURABLE state written by
 * whichever CP process probed last.
 *
 * THE REGRESSION (prod 2026-08-06, caught 5 minutes after deploy): the counters
 * above are in-process and wiped on every CP restart, while two hosts sit
 * permanently in state='lost' with proxy_reachable=false. 'lost' is not 'gone'
 * (so they are still probed) and not 'quarantined' (so they are not treated as
 * planned) — so every fresh CP counted them from zero, hit N=2 on the second
 * probe, and paged. Two error events 44s after the deploy, twice more on the
 * blue-green swap. At 53 CP restarts in 7 days that is ~106 spurious error
 * events per week to remove ~5 roll events: 20x worse than the problem.
 *
 * So a host whose DURABLE state is already "unreachable" is adopted as
 * already-announced instead of being re-announced by every new process.
 *
 * The residual trade-off, stated plainly: if the CP restarts inside the ~33s
 * window between probe 1 and probe 2 of a BRAND-NEW outage, prev is already
 * false and that single alert is lost. host_silent (on last_heartbeat) and
 * host_lost both cover the same condition independently. One missed alert in a
 * narrow race beats a hundred spurious ones.
 */
/**
 * Whether this probe's edge verdict is worth a line.
 *
 * The private-address fallback is a persistent condition, not an event: a host
 * whose public address is firewalled from this vantage point answers on the
 * private one on EVERY cycle, and the warning was printing every 30s per host
 * for as long as that stayed true. A condition logged at its own rate is how a
 * channel stops being read.
 *
 * So: speak on the change. The fallback announces once when it starts, and the
 * return to the public address announces once when it ends — which is the line
 * an operator actually wants and which the unconditional version never printed,
 * because a recovery looks exactly like every quiet cycle before the fault.
 *
 * A dead edge (via null) is UNKNOWN here, not a third state to transition
 * through: it is a different fault with its own cordon path and its own event.
 * Recording it would re-announce the fallback every time a host with a
 * firewalled public address flapped, and a host that went dark from the
 * fallback would come back claiming it had recovered.
 */
export function edgeViaTransition(hostId: string, via: 'public' | 'internal' | null): 'entered' | 'recovered' | null {
  if (via === null) return null;
  const prev = lastEdgeVia.get(hostId) ?? null;
  lastEdgeVia.set(hostId, via);
  if (via === 'internal') return prev === 'internal' ? null : 'entered';
  return prev === 'internal' ? 'recovered' : null;
}

export function decideProxySpeak(hostId: string, reachable: boolean, prevReachable: boolean): boolean {
  if (!consecProxyFail.has(hostId) && !prevReachable) {
    consecProxyFail.set(hostId, UNREACHABLE_PROBES_TO_ALERT);
    announcedProxyDown.add(hostId);
  }
  const fails = reachable ? 0 : (consecProxyFail.get(hostId) ?? 0) + 1;
  if (reachable) consecProxyFail.delete(hostId);
  else consecProxyFail.set(hostId, fails);
  const speak = reachable
    // Recovery is only news if we announced the outage.
    ? announcedProxyDown.delete(hostId)
    // === not >=, so a long outage announces exactly once.
    : fails === UNREACHABLE_PROBES_TO_ALERT;
  if (!reachable && speak) announcedProxyDown.add(hostId);
  return speak;
}

/** Test-only: clear the in-process debounce state. */
export function __resetProxyDebounce(): void {
  consecProxyFail.clear();
  announcedProxyDown.clear();
  consecEdgeFail.clear();
  announcedEdgeDown.clear();
  lastEdgeVia.clear();
}

/**
 * How long a host stays worth probing after it goes 'lost'.
 *
 * Prod carries two permanently dead rows — .119 (retired node-2) and .122 (a
 * Scaleway box that never completed its install). Both were probed every 30 s
 * for DAYS: an edge probe, a proxy dial with a 4 s timeout, and a DB write per
 * host per cycle, forever. ~5,760 pointless writes a day against a database
 * that spent 2026-08-08 at its connection ceiling, and 4 s of dial timeout in a
 * loop that also probes the hosts that matter.
 *
 * Safe to stop, because probing is NOT how a host comes back. Recovery is
 * heartbeat-driven: POST /internal/hosts/:id/heartbeat writes
 *   state = CASE WHEN state = 'lost' THEN 'ready' ELSE state END
 *   (or the operator state the demotion displaced: hostState.ts stateOnHeartbeat)
 * (api/hosts.ts), so a machine that returns from the dead re-registers itself
 * and lands back in this query on the very next cycle. An hour is far longer
 * than any real blip — the demotion threshold is five minutes — so this only
 * ever skips hosts that are genuinely gone.
 */
const PROBE_GIVE_UP_AFTER_MS = 60 * 60_000;

/**
 * Is this host still worth spending a probe on?
 *
 * Pure and exported: the cost of getting it wrong is a host that is never
 * probed again, which would look exactly like a healthy fleet.
 */
export function shouldProbeHost(args: {
  state: string; lastHeartbeatMs: number | null; nowMs: number;
}): boolean {
  const { state, lastHeartbeatMs, nowMs } = args;
  if (state !== 'lost') return true;
  // A 'lost' host with NO heartbeat at all has never been up; treat unknown as
  // recent so a freshly-registered row is not skipped on a technicality.
  if (lastHeartbeatMs === null) return true;
  return nowMs - lastHeartbeatMs < PROBE_GIVE_UP_AFTER_MS;
}

/**
 * What one probe sample writes to hosts.proxy_reachable: the new value, or
 * null to leave it.
 *
 * One failed sample is not an outage. A loaded host can miss a single 4 s dial
 * while it still polls for and acks its commands, and excluding it on that one
 * sample took it out of scheduling and volume work for a whole cycle. So a host
 * that was reachable is excluded on its SECOND consecutive failure (the first
 * re-probe, ~5 s later); one already excluded stays excluded; any success
 * restores it.
 */
export function proxyReachableWrite(ok: boolean, prevReachable: boolean, prevSampleFailed: boolean): boolean | null {
  if (ok) return true;
  return !prevReachable || prevSampleFailed ? false : null;
}

// A failed probe is re-tried a few times at a short interval: the second
// consecutive failure is what excludes the host (proxyReachableWrite), and a
// host roll is down for seconds, not a probe cycle, so the first success puts
// it back. Only proxy_reachable moves here; the alerting count above still
// advances once per full cycle.
const REPROBE_EVERY_MS = 5_000;
const REPROBE_TRIES = 5;
const reprobing = new Set<string>();
function reprobeSoon(h: { id: string; public_ip: string; internal_ip: string | null }): void {
  if (reprobing.has(h.id)) return;
  reprobing.add(h.id);
  (async () => {
    try {
      for (let i = 0; i < REPROBE_TRIES; i++) {
        await Bun.sleep(REPROBE_EVERY_MS);
        // Every re-probe follows a failed sample, so a failure here is a consecutive one.
        const ok = await probeHostProxy(h.public_ip, 4000, h.internal_ip);
        const via = ok && usingPublicPath(h.public_ip) ? 'public' : null;
        await db.execute(sql`UPDATE ${hosts} SET proxy_reachable = ${ok}, proxy_checked_at = now(), proxy_via = ${via}
          WHERE id = ${h.id} AND (COALESCE(proxy_reachable, true) <> ${ok} OR proxy_via IS DISTINCT FROM ${via}::text)`);
        if (ok) return;
      }
    } catch (e: any) {
      console.warn(`[host-health] re-probe ${h.id}: ${e?.message ?? e}`);
    } finally {
      reprobing.delete(h.id);
    }
  })();
}

export function startHostReachabilityProbe(): void {
  if (started) return;
  started = true;
  console.log('[host-health] CP->host:18048 reachability probe starting (every 30s)');
  (async () => {
    while (true) {
      try { await probeAllHosts(); } catch (e: any) { console.warn(`[host-health] probe cycle err: ${e?.message ?? e}`); }
      await Bun.sleep(PROBE_INTERVAL_MS);
    }
  })();
}

// Consecutive failed edge probes per host, and whether we have already
// announced the outage. Mirrors the :18048 debounce above: a host roll restarts
// the edge for seconds of planned work, while the probe cadence is ~33s, so a
// roll can fail at most one probe. At N=1 (the old behaviour) that single sample
// cordoned the host and booked severity='error' (edge_unreachable), which paged.
// Two consecutive failures confirm a real outage; a success on either side
// resets the count.
const consecEdgeFail = new Map<string, number>();
const announcedEdgeDown = new Set<string>();

/**
 * What one edge probe sample means for a host.
 *
 * Exported and pure so the test exercises THE REAL DECISION, like
 * decideProxySpeak. `prevOk` is the durable hosts.metadata.edgeOk:
 *   true  — the edge answered on the previous probe cycle
 *   false — a previous cycle confirmed it down (possibly by another CP process)
 *   null  — never observed before
 *
 * `down` is true only after UNREACHABLE_PROBES_TO_ALERT consecutive failures
 * (or when durable state already says down), so containment waits for
 * confirmation instead of cordoning on one timeout. `speak` is true on the
 * single transition that announces a confirmed outage (from durable ok=true)
 * or its recovery. A durable false adopted after a CP restart is already
 * announced and is never re-announced.
 */
export function decideEdgeHealth(
  hostId: string,
  ok: boolean,
  prevOk: boolean | null,
): { down: boolean; speak: boolean } {
  if (prevOk === false && !announcedEdgeDown.has(hostId)) {
    // Already down in durable state (another CP process, or before a restart):
    // adopt it as announced so a fresh process never re-pages it.
    if (!consecEdgeFail.has(hostId)) consecEdgeFail.set(hostId, UNREACHABLE_PROBES_TO_ALERT);
    announcedEdgeDown.add(hostId);
  }
  if (ok) {
    consecEdgeFail.delete(hostId);
    return { down: false, speak: prevOk === false && announcedEdgeDown.delete(hostId) };
  }
  const fails = (consecEdgeFail.get(hostId) ?? 0) + 1;
  consecEdgeFail.set(hostId, fails);
  const down = fails >= UNREACHABLE_PROBES_TO_ALERT || prevOk === false;
  const speak = prevOk === true && fails === UNREACHABLE_PROBES_TO_ALERT;
  if (speak) announcedEdgeDown.add(hostId);
  return { down, speak };
}

// Apply the edge verdict. Records the transition, and contains a dead edge with
// a cordon — reversible, self-healing, and never applied while it would take the
// last serving host out.
async function reconcileEdgeHealth(
  h: { id: string; state: string },
  ok: boolean,
  anyEdgeHealthy: boolean,
): Promise<void> {
  const [row] = (await db.execute(sql`
    SELECT COALESCE(metadata->>'edgeOk', '')        AS prev,
           COALESCE(metadata->>'cordonReason', '')  AS cordon_reason
      FROM ${hosts} WHERE id = ${h.id}
  `)) as Array<{ prev: string; cordon_reason: string }>;
  const prev = !row || row.prev === '' ? null : row.prev === 'true';
  const cordonedForEdge = row?.cordon_reason === 'edge_down';
  const decision = decideEdgeHealth(h.id, ok, prev);
  // A single failed sample is not an outage: leave durable state, cordon and
  // events untouched so the next healthy probe makes it as if nothing happened.
  if (!ok && !decision.down) return;

  // ::text is REQUIRED on the bound parameter. Inside jsonb_build_object()
  // Postgres cannot infer a bare $1's type and fails the whole statement with
  // "could not determine data type of parameter $1" — which the .catch() below
  // then swallows into a log line, leaving the probe silently inert. Caught on
  // prod within minutes of deploy: every host logged it and edgeOk was never
  // written, so the containment would never have fired.
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'edgeOk', ${ok ? 'true' : 'false'}::text, 'edgeCheckedAt', now()::text)
     WHERE id = ${h.id}
  `).catch((e: any) => console.warn(`[host-health] edge state ${h.id}: ${e?.message ?? e}`));

  if (!ok && !cordonedForEdge && h.state === 'ready' && anyEdgeHealthy) {
    await db.execute(sql`
      UPDATE ${hosts}
         SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'cordoned', 'true', 'cordonReason', 'edge_down', 'cordonedAt', now()::text)
       WHERE id = ${h.id}
         AND COALESCE(metadata->>'cordoned', '') <> 'true'
    `).catch((e: any) => console.warn(`[host-health] edge cordon ${h.id}: ${e?.message ?? e}`));
  }
  // Self-heal: the moment the edge answers again, the cordon it caused is lifted.
  if (ok && cordonedForEdge) {
    await db.execute(sql`
      UPDATE ${hosts}
         SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'cordoned' - 'cordonReason' - 'cordonedAt' - 'cordonAlertedAt')
       WHERE id = ${h.id} AND COALESCE(metadata->>'cordonReason', '') = 'edge_down'
    `).catch((e: any) => console.warn(`[host-health] edge uncordon ${h.id}: ${e?.message ?? e}`));
  }

  if (!decision.speak) return;   // only speak on the confirmed transition
  const planned = h.state === 'quarantined';
  recordHostEvent({
    hostId: h.id,
    kind: ok ? 'edge_reachable' : 'edge_unreachable',
    severity: ok || planned ? 'info' : 'error',
    message: ok
      ? 'host edge proxy (:80) answering again — public previews restored'
      : planned
        ? 'quarantined host edge proxy (:80) not answering — expected (operator took it out of service)'
        : anyEdgeHealthy
          ? 'host edge proxy (:80) not answering — every preview URL and exposed port on this host is dead; cordoned'
          : 'host edge proxy (:80) not answering AND no host in the fleet has a healthy edge — NOT cordoning (that would take the whole public datapath out); investigate the edge deploy',
    context: { anyEdgeHealthy },
  });
}

// Record where a host's edge takes its routes from, and speak on a transition.
// Durable in hosts.metadata.edgeRouteSource, so a CP restart does not re-announce.
// alert-cron pages on it (edge_routes_from_database).
async function reconcileEdgeRouteSource(
  h: { id: string; state: string },
  source: 'hint' | 'db' | 'db-unavailable',
): Promise<void> {
  const [row] = (await db.execute(sql`
    SELECT COALESCE(metadata->>'edgeRouteSource', '') AS prev FROM ${hosts} WHERE id = ${h.id}
  `).catch(() => [])) as Array<{ prev: string }>;
  const prev = row?.prev ?? '';
  if (prev === source) return;
  await db.execute(sql`
    UPDATE ${hosts}
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('edgeRouteSource', ${source}::text)
     WHERE id = ${h.id}
  `).catch((e: any) => console.warn(`[host-health] edge route source ${h.id}: ${e?.message ?? e}`));
  const fromHint = source === 'hint';
  if (fromHint && prev === '') return;   // first sighting of a healthy edge: nothing to say
  recordHostEvent({
    hostId: h.id,
    kind: fromHint ? 'edge_hints_accepted' : 'edge_hints_refused',
    severity: fromHint ? 'info' : h.state === 'quarantined' ? 'info' : source === 'db-unavailable' ? 'error' : 'warn',
    message: fromHint
      ? 'host edge accepts this control plane\'s route hints again: previews no longer wait on its database'
      : source === 'db-unavailable'
        ? 'host edge refused this control plane\'s route hint AND its database lookup gave no answer: every preview on this host is failing (503 route-lookup-unavailable)'
        : 'host edge refused this control plane\'s route hint and asked its own database: every preview on this host waits on that database (kortix-ai/platinum#3249); EDGE_HINT_SECRET / EDGE_HMAC_SECRET differ between this CP and the host',
    context: { source, prev: prev || null },
  });
}

// Does the host's EDGE proxy answer on :80?
//
// The :18048 probe above covers exec/files. NOTHING covered the edge, which is
// the entire public datapath: every preview URL and every exposed sandbox port
// is served by the per-host edge proxy. A host with a dead edge stays 'ready',
// keeps taking placements, and 502s every preview on it — invisibly.
//
// PROD 2026-08-05: node-2's replacement ran for hours with an EMPTY
// /etc/platinum/edge-proxy.env. Its edge fell back to :8080 with no database,
// so it was listening on the wrong port and serving nothing, while the host's
// 11-check self-test passed, it registered 'ready', and it accepted workloads.
// The install script hard-requires PT_EDGE_HMAC_SECRET/PT_DATABASE_URL for
// exactly this reason, but nothing verified the RESULT afterwards.
//
// Any HTTP status counts as alive: the edge answers 404 for an unrouted Host
// header, which is a healthy answer. Only a connection failure/timeout is dead.
//
// ONE 404 IS DEAD: `peer-not-trusted`. With EDGE_PEER_GATE=enforce the edge
// serves :80 only to loopback and EDGE_TRUSTED_PEERS (apps/edge/src/peerGate.ts).
// This probe dials from the same address the preview proxy does, so an edge that
// refuses it refuses every preview on the host. Counting that answer as alive
// meant a changed control-plane address, or a second control plane missing from
// the list, took down every preview on the host with no cordon and no alert.
export function edgeAnswerIsAlive(status: number, verdict: string | null): boolean {
  return status > 0 && verdict !== 'peer-not-trusted';
}

// THE PROBE ASKS FOR A SANDBOX, THE WAY A PREVIEW DOES (kortix-ai/platinum#3249):
// apps/edge/src/edgeProbe.ts has the request, the reasons and the verdicts.
// A hung edge times out, and that is what cordons and pages now. The key is
// the one this CP signs real hints with (sandboxProxy.ts).
const EDGE_PROBE_HINT_SECRET = process.env.PT_EDGE_ROUTE_HINTS === 'off' ? '' : resolveRouteHintSecret(process.env);

// The verdict each address last gave, read by probeAllHosts for the route-source
// transition (a host whose edge stopped accepting this CP's hints).
const lastEdgeVerdict = new Map<string, string | null>();

async function edgeAnswersAt(address: string, timeoutMs: number): Promise<boolean> {
  try {
    // On PT_EDGE_PORT, the port the previews are dialled on (edgePort.ts).
    const res = await fetch(`http://${edgeAuthority(address)}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: await edgeProbeHeaders(EDGE_PROBE_HINT_SECRET),
    });
    await res.arrayBuffer().catch(() => {});
    // The literal, not sandboxProxy's EDGE_VERDICT_HEADER: that module is the
    // whole request path and this one runs in the reconciler.
    const verdict = res.headers.get('x-pt-edge-verdict');
    lastEdgeVerdict.set(address, verdict);
    const alive = typeof res.status === 'number' && edgeAnswerIsAlive(res.status, verdict);
    if (!alive && verdict === 'peer-not-trusted') {
      console.warn(`[host-health] edge at ${address} refuses this control plane (peer-not-trusted): ` +
        'add this CP\'s address to EDGE_TRUSTED_PEERS on the host, or every preview there is down');
    }
    return alive;
  } catch {
    lastEdgeVerdict.set(address, null);
    return false;
  }
}

/**
 * Which addresses count as "the edge answered", and why there are two.
 *
 * This probe only ever tried public_ip, while the :18048 probe next to it
 * PREFERS internal_ip precisely because the public address is not always a path
 * the control plane has (probeHostProxy in invmAgent.ts). So a host whose edge
 * process was perfectly healthy, but that this control plane reaches over a
 * private/tailnet path, failed the edge probe, was cordoned `edge_down`, was
 * dropped by hostHealthGate, and produced exactly one symptom anywhere:
 * {"error":"no capacity"}. Measured on the two-host rig — the second host was
 * unschedulable for that reason alone.
 *
 * The cordon exists to stop placing work on a host whose edge is DEAD. An edge
 * that answers on any address this control plane can reach is not dead, so
 * either address clears it. The public probe still runs FIRST and its result is
 * still what `edgeOk` reports when it succeeds, so the original signal — a host
 * serving nothing on :80, which is what this was built for — is unchanged.
 */
export async function probeHostEdgeAddresses(
  publicIp: string | null, internalIp: string | null, timeoutMs = 4000,
  probe: (address: string, timeoutMs: number) => Promise<boolean> = edgeAnswersAt,
): Promise<{ ok: boolean; via: 'public' | 'internal' | null }> {
  if (publicIp && await probe(publicIp, timeoutMs)) return { ok: true, via: 'public' };
  if (internalIp && internalIp !== publicIp && await probe(internalIp, timeoutMs)) {
    return { ok: true, via: 'internal' };
  }
  return { ok: false, via: null };
}

async function probeAllHosts(): Promise<void> {
  // Region scope: a regional CP probes only ITS region's hosts. probeHostProxy
  // dials the host's internal_ip (region-local, private-network) — a US CP probing
  // an EU host would mark it proxy_reachable=false and the scheduler would drop
  // the whole remote region. Single-region CP → regionScope=sql`true` → probe all.
  const all = (await db.execute(sql`
    SELECT id, public_ip, internal_ip, region, state, last_heartbeat,
           COALESCE(proxy_reachable, true) AS prev
      FROM ${hosts}
     WHERE state <> 'gone'
       AND ${regionScope(sql`region`)}
  `)) as Array<{ id: string; public_ip: string; internal_ip: string | null; region: string; state: string; last_heartbeat: any; prev: boolean }>;
  // Drop hosts that have been dead for an hour — see shouldProbeHost. The row
  // stays (the admin panel and history need it); we just stop spending a 4 s
  // dial and a DB write on it every 30 s, for ever.
  const now = Date.now();
  const rows = all.filter((h) => shouldProbeHost({
    state: h.state,
    lastHeartbeatMs: h.last_heartbeat ? new Date(h.last_heartbeat).getTime() : null,
    nowMs: now,
  }));
  if (rows.length !== all.length) {
    const skipped = all.length - rows.length;
    // Once per cycle at most, and only when it actually skips something.
    console.log(`[host-health] skipping ${skipped} long-dead host(s); they return via /heartbeat, not via this probe`);
  }

  for (const h of rows) {
    if (h.region && !isKnownDatacenter(h.region) && !_warnedUnmappedDcs.has(h.region)) {
      _warnedUnmappedDcs.add(h.region);
      console.warn(`[regions] datacenter '${h.region}' (host ${h.id}) is not mapped to any public region in src/regions.ts — public-region placement will SKIP it. Add it to a region's datacenters.`);
    }
  }

  // Edge health, probed for every host FIRST so the cordon decision below can
  // see the whole fleet at once. Cordoning a host whose edge is down is only
  // safe while some OTHER host can still serve the public datapath — a bad edge
  // deploy that breaks every host at once must not cordon the entire fleet and
  // turn a degradation into a total outage.
  const edgeOk = new Map<string, boolean>();
  const edgeVia = new Map<string, 'public' | 'internal' | null>();
  await Promise.all(rows.map(async (h) => {
    if (!h.public_ip) return;
    const verdict = await probeHostEdgeAddresses(h.public_ip, h.internal_ip);
    edgeOk.set(h.id, verdict.ok);
    edgeVia.set(h.id, verdict.via);
    // Worth one line: the edge is up, but this control plane could not reach it
    // on the address that serves public preview URLs. That is real information
    // about the datapath, and it used to be indistinguishable from a dead edge
    // because both simply cordoned the host. One line per transition, not per
    // 30s cycle for as long as the condition lasts.
    const transition = edgeViaTransition(h.id, verdict.via);
    if (transition === 'entered') {
      console.warn(`[host-health] host ${h.id} edge answered on its private address but not on ${h.public_ip} — public preview URLs from this vantage point may be unreachable; NOT cordoning a live edge`);
    } else if (transition === 'recovered') {
      console.log(`[host-health] host ${h.id} edge answers on ${h.public_ip} again — public preview URLs are reachable from this vantage point`);
    }
  }));
  const anyEdgeHealthy = [...edgeOk.values()].some(Boolean);
  // Where each live edge took the probe's route from (edgeRouteSourceOf). Only
  // meaningful when this CP signs hints: then `db` means the edge refused the
  // hint, the drift that put Postgres on every prod preview until #3249.
  if (EDGE_PROBE_HINT_SECRET) {
    await Promise.all(rows.map(async (h) => {
      if (!edgeOk.get(h.id)) return;
      const via = edgeVia.get(h.id);
      const addr = via === 'internal' ? h.internal_ip : h.public_ip;
      const source = addr ? edgeRouteSourceOf(lastEdgeVerdict.get(addr) ?? null) : null;
      if (source) await reconcileEdgeRouteSource(h, source);
    }));
  }

  await Promise.all(rows.map(async (h) => {
    if (!h.public_ip) return;
    await reconcileEdgeHealth(h, edgeOk.get(h.id) ?? true, anyEdgeHealthy);
    const reachable = await probeHostProxy(h.public_ip, 4000, h.internal_ip);
    // A re-probe still running means the sample before this one failed.
    const write = proxyReachableWrite(reachable, h.prev, reprobing.has(h.id));
    // Which address answered, for every CP process's RPC lookup (invmAgent
    // cacheProxyRow): 'public' only while the private path is down.
    // A leader that dials public (PT_VSOCK_DIAL_PUBLIC) never probed the private path: it leaves proxy_via as the
    // region's private-network nodes last found it.
    const via = reachable && usingPublicPath(h.public_ip) ? 'public' : null;
    const viaSet = dialsPublic() ? sql`` : sql`, proxy_via = ${via}`;
    // Dedicated CP-owned columns — never touched by the heartbeat's metadata write.
    await db.execute(sql`
      UPDATE ${hosts} SET ${write === null ? sql`` : sql`proxy_reachable = ${write}, `}proxy_checked_at = now()${viaSet} WHERE id = ${h.id}
    `).catch((e: any) => console.warn(`[host-health] update ${h.id}: ${e?.message ?? e}`));
    if (!reachable) reprobeSoon(h);
    // Loud on a CONFIRMED outage, and on its recovery — not on a single missed
    // probe, which is all a planned host roll ever produces. See
    // UNREACHABLE_PROBES_TO_ALERT above for the measurements behind N=2.
    const speak = decideProxySpeak(h.id, reachable, h.prev);
    if (speak) {
      // A QUARANTINED host being unreachable is the operator's own instruction
      // taking effect, not a partition. Quarantine is what you set before the
      // datacentre reboots a machine into rescue, reseats it, or takes it for an
      // RMA — so the probe failing is the outcome you asked for. Paging for it is
      // the noise that trains people to ignore this channel, and this channel
      // reports real network partitions.
      //
      // Caught live on 2026-08-05: node-2 was quarantined and rebooted into
      // rescue for a CPU RMA. host_lost correctly logged at 'info' (it already
      // knows about quarantine) while this probe fired at 'error' seconds
      // earlier — the same event, two severities, one of them wrong.
      //
      // Still RECORDED, because the scheduling exclusion must stay visible in the
      // timeline; only the severity reflects that it was planned.
      const planned = h.state === 'quarantined';
      recordHostEvent({
        hostId: h.id,
        kind: reachable ? 'proxy_reachable' : 'proxy_unreachable',
        severity: reachable || planned ? 'info' : 'error',
        message: reachable
          ? 'CP->host:18048 reachable again — host returns to scheduling'
          // FAA: include the probe failure reason so a silent exclusion explains
          // itself (e.g. "self-signed certificate" = the host's :18048 cert isn't
          // CA:TRUE / not in the CP's trust bundle) instead of a generic message.
          : planned
            ? `quarantined host unreachable on :18048 — expected (operator took it out of service; rescue boot / maintenance / RMA)`
            : `CP cannot reach host vsock-rpc proxy (:18048) — excluded from scheduling (exec/files would fail)${lastHostProbeError.get(h.public_ip) ? ` — ${lastHostProbeError.get(h.public_ip)}` : ''}`,
      });
    }
  }));
}
