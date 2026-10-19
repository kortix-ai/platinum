// Which host a template build goes to (api/templates.ts pickHealthyBuildHost).
//
// THE BUG (giga L10 `load.template_build_storm`, load lane 2026-10-18). Eight
// concurrent from-spec builds took 3x as long as one build alone while the
// hosts sat at ~30% CPU. host_commands for both storms:
//
//   all 8 builds of each storm went to ONE host (195.154.103.228); the other
//   ready host (.233) got none.
//   buildActiveMs (time from taking a build slot to done) was 10.0-11.0 s for
//   every build, the same as the solo build's 10.0 s. Nothing contended.
//   Time spent waiting for a slot: 0.9 / 8.5 / 16.4 / 24.3 s, two builds per
//   step. That is the host's 2-wide buildGate (host-agent buildio.go) draining
//   four waves of ~8 s each, and it is the whole 3x.
//
// The pick was `ORDER BY last_heartbeat DESC LIMIT 1`: every build went to
// whichever host had heartbeated last. Heartbeats come every ~15 s, so a burst
// that arrives inside one heartbeat window lands on one host, however many
// hosts are idle. Prod shows the same thing at lower volume: in the 14 days to
// 2026-10-18, 21 of 872 builds waited > 5 s for a slot, up to 226 s, and each
// of the long waits came from 4-6 builds within five minutes landing on 1-4 of
// the 5 general hosts.
//
// THE FIX. Order candidates by how many builds each host already has queued or
// running (live template-build host_commands), and break ties on the heartbeat
// as before. The cordon and liveness preferences still come first, unchanged.
//
// WHY A RESERVATION. A burst's requests all read the live-build counts before
// any of them has enqueued its command, so on counts alone they would all see
// "0, 0" and still pick the same host. So each pick also counts the builds THIS
// process has placed on a host but not yet committed to host_commands, and the
// choice plus the reservation happen synchronously after the query returns. Bun
// runs one request at a time between awaits, so within a process two picks can
// never take the same "free" slot. Prod runs one CP process per region (EU:
// platinum-control-plane@blue on one node), so this is exact there. Across
// processes the committed counts still balance everything already enqueued.
//
// A reservation is released once its host command is committed, after a short
// settle window that covers a pick whose query snapshot predates the commit. A
// path that never enqueues (dedup, quota, an error) lets it expire on its own.

export interface BuildHostCandidate {
  id: string;
  region: string | null;
  /** Heartbeat inside BUILD_HOST_FRESH_S. Stale-but-tolerated hosts are a fallback tier. */
  fresh: boolean;
  cordoned: boolean;
  /** Pending + in-progress template builds already queued on the host. */
  liveBuilds: number;
  /** Heartbeat time, epoch ms. Newer wins a tie. */
  heartbeatMs: number;
}

/** A pick that is never followed by an enqueue lets go after this long. */
export const BUILD_RESERVATION_TTL_MS = 30_000;
/** After the command commits, the reservation stays this long, so a pick whose
 *  query read the counts just before the commit still sees it. */
export const BUILD_RESERVATION_SETTLE_MS = 2_000;

// hostId -> expiry (epoch ms) of each outstanding reservation on that host.
const reservations = new Map<string, number[]>();

function live(hostId: string, now: number): number[] {
  const list = (reservations.get(hostId) ?? []).filter((exp) => exp > now);
  if (list.length) reservations.set(hostId, list);
  else reservations.delete(hostId);
  return list;
}

/** Builds this process has placed on hostId that may not be in host_commands yet. */
export function reservedBuilds(hostId: string, now = Date.now()): number {
  return live(hostId, now).length;
}

/** Count one more build on hostId until it is enqueued or the TTL passes. */
export function reserveBuild(hostId: string, now = Date.now()): void {
  const list = live(hostId, now);
  list.push(now + BUILD_RESERVATION_TTL_MS);
  reservations.set(hostId, list);
}

/** The build's host command is committed: keep the reservation only for the
 *  settle window. Releasing a host with no reservation is a no-op. */
export function settleBuild(hostId: string, now = Date.now()): void {
  const list = live(hostId, now);
  if (!list.length) return;
  // Shorten the reservation that would have lived longest; any one will do,
  // they are interchangeable counts.
  let i = 0;
  for (let j = 1; j < list.length; j++) if (list[j] > list[i]) i = j;
  list[i] = Math.min(list[i], now + BUILD_RESERVATION_SETTLE_MS);
}

/** Test hook: forget every reservation. */
export function resetBuildReservations(): void {
  reservations.clear();
}

/**
 * The best host for the next build, or null when there are no candidates.
 *
 * Order, most important first:
 *   1. a fresh heartbeat over a tolerated-stale one (the two-tier liveness);
 *   2. not cordoned over cordoned (a preference, not an exclusion);
 *   3. fewest builds queued or running, counting this process's reservations;
 *   4. the newest heartbeat (the old and only key).
 */
export function chooseBuildHost(
  candidates: readonly BuildHostCandidate[],
  reserved: (hostId: string) => number = () => 0,
): BuildHostCandidate | null {
  let best: BuildHostCandidate | null = null;
  let bestLoad = 0;
  for (const c of candidates) {
    const load = c.liveBuilds + reserved(c.id);
    if (!best || better(c, load, best, bestLoad)) {
      best = c;
      bestLoad = load;
    }
  }
  return best;
}

function better(a: BuildHostCandidate, aLoad: number, b: BuildHostCandidate, bLoad: number): boolean {
  if (a.fresh !== b.fresh) return a.fresh;
  if (a.cordoned !== b.cordoned) return !a.cordoned;
  if (aLoad !== bLoad) return aLoad < bLoad;
  return a.heartbeatMs > b.heartbeatMs;
}

/** Choose a host and reserve a build on it, with no await in between. */
export function chooseAndReserveBuildHost(
  candidates: readonly BuildHostCandidate[],
  now = Date.now(),
): BuildHostCandidate | null {
  const pick = chooseBuildHost(candidates, (id) => reservedBuilds(id, now));
  if (pick) reserveBuild(pick.id, now);
  return pick;
}
