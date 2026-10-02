import { unitsFor, type Unit } from './run.ts';

// Host executors INSIDE one disposable guest. Service-backed jobs share
// localhost ports (each one's injected setup step removes every service
// container first), so they all stay sequential on lane 0. Every other job is
// spread over ALL lanes, longest first, lane 0 included once its service work
// is done: in a 2-lane guest, putting every non-service job on lane 1 made that
// lane the floor (~900 s of tests + quality) while lane 0 sat idle after its
// database jobs (measured 2026-10-02). Each lane has a separate HOME,
// action cache, tool cache and artifact port. Matrix legs within a lane remain
// sequential, so setup actions cannot replace another job's tools. Coupled
// workflows keep act's dependency/reusable-workflow executor intact.

/** Seconds a unit is expected to take, for balancing lanes. Unknown units weigh `fallback`. */
export type UnitSeconds = (unit: Unit) => number | undefined;

/** The key a unit's measured duration is recorded under (see run.ts jobSeconds). */
export const unitKey = (workflowName: string, job: string, matrix: Record<string, unknown> = {}) =>
  `${workflowName}|${job}|${JSON.stringify(Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, String(v)]).sort()))}`;

/**
 * Lane 0: every service-backed unit, in order, first. Then every other unit,
 * longest-processing-time first, onto the lane that frees up first, lane 0
 * included: it starts loaded with its service work. Ties go to a lane without
 * service work, then to the lowest index, so lane 0 only takes a check when it
 * is genuinely the least loaded. Empty lanes are dropped. `count` below 2 puts
 * everything on one lane.
 */
export function planLanes(units: Unit[], count: number, seconds: UnitSeconds = () => undefined, fallback = 60): Unit[][] {
  const n = Math.max(1, Math.floor(count));
  if (n === 1) return units.length ? [units] : [];
  const weigh = (u: Unit) => seconds(u) ?? fallback;
  const serviceLane = units.filter(u => u.services.length);
  const rest = units.filter(u => !u.services.length)
    .map((u, i) => ({ u, i, w: weigh(u) }))
    .sort((a, b) => b.w - a.w || a.i - b.i); // stable for equal weights
  const lanes = Array.from({ length: n }, (_, i) => i === 0
    ? { i, load: serviceLane.reduce((t, u) => t + weigh(u), 0), units: [...serviceLane], services: serviceLane.length > 0 }
    : { i, load: 0, units: [] as Unit[], services: false });
  const before = (a: typeof lanes[number], b: typeof lanes[number]) =>
    a.load !== b.load ? a.load < b.load : a.services !== b.services ? !a.services : a.i < b.i;
  for (const { u, w } of rest) {
    const lane = lanes.reduce((best, l) => (before(l, best) ? l : best));
    lane.units.push(u);
    lane.load += w;
  }
  return lanes.map(l => l.units).filter(l => l.length);
}

/** Estimated wall seconds of one guest running `units` in `lanes` lanes: its slowest lane. */
export function guestSeconds(units: Unit[], lanes: number, seconds: UnitSeconds = () => undefined, fallback = 60): number {
  const weigh = (u: Unit) => seconds(u) ?? fallback;
  return Math.max(0, ...planLanes(units, lanes, seconds, fallback).map(lane => lane.reduce((t, u) => t + weigh(u), 0)));
}

/**
 * One run's units spread over up to `guests` guests (CI_GUESTS), each of which
 * then runs its share in lanes (planLanes).
 *
 * Service-backed units go first, longest first, each onto the guest with the
 * least service work: given as many guests as service jobs, no guest runs two
 * of them (on one guest they serialize on lane 0, because each one's setup
 * removes every service container). Every other unit then goes, longest
 * first, onto the guest whose estimated finish (guestSeconds) grows least,
 * ties to the lowest index. Empty guests are dropped. `guests` below 2 is one
 * guest with every unit, exactly today's single-guest plan.
 */
export function planGuests(units: Unit[], guests: number, lanes: number, seconds: UnitSeconds = () => undefined, fallback = 60): Unit[][] {
  const n = Math.max(1, Math.floor(guests));
  if (n === 1 || units.length < 2) return units.length ? [units] : [];
  const weigh = (u: Unit) => seconds(u) ?? fallback;
  const longestFirst = (xs: Unit[]) => xs.map((u, i) => ({ u, i, w: weigh(u) })).sort((a, b) => b.w - a.w || a.i - b.i);
  const plan = Array.from({ length: n }, () => ({ units: [] as Unit[], service: 0 }));
  for (const { u, w } of longestFirst(units.filter(u => u.services.length))) {
    const g = plan.reduce((best, p, i) => (p.service < plan[best].service ? i : best), 0);
    plan[g].units.push(u);
    plan[g].service += w;
  }
  for (const { u } of longestFirst(units.filter(u => !u.services.length))) {
    let best = 0, bestT = Infinity;
    plan.forEach((p, i) => {
      const t = guestSeconds([...p.units, u], lanes, seconds, fallback);
      if (t < bestT) { bestT = t; best = i; }
    });
    plan[best].units.push(u);
  }
  return plan.map(p => p.units).filter(us => us.length);
}

/** Every unit of an uncoupled bundle, or null when a workflow is coupled (its own dependency graph). */
export function checkUnits(workflows: Array<{ path: string; doc: any }>): Unit[] | null {
  if (!workflows.length || workflows.some(w => Object.values(w.doc.jobs ?? {}).some((job: any) => job.needs || job.uses))) return null;
  return workflows.flatMap(w => unitsFor(w.path, w.doc));
}

export function checkLanes(workflows: Array<{ path: string; doc: any }>, count = 2, seconds?: UnitSeconds): Unit[][] | null {
  if (!workflows.length || workflows.some(w => Object.values(w.doc.jobs ?? {}).some((job: any) => job.needs || job.uses))) return null;
  const units = workflows.flatMap(w => unitsFor(w.path, w.doc));
  const lanes = planLanes(units, count, seconds);
  // One lane is no parallelism: the plain single-executor path is equivalent.
  return lanes.length > 1 ? lanes : null;
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The guest-side coordinator: one background shell per lane, each running its
 * units in order, all awaited. `dir` holds the prepared workflow files; every
 * lane logs to `<logs>-<lane>.log`, and the joined log lands in `combined`.
 */
export function laneCommand(lanes: Unit[][], event: string, opts: { dir?: string; logs?: string; combined?: string } = {}): string {
  const dir = opts.dir ?? '/work/ci/workflows';
  const logs = opts.logs ?? '/work/ci/lane';
  const combined = opts.combined ?? '/work/ci/act.log';
  const workers = lanes.map((units, lane) => `(
export HOME=/work/ci/lanes/${lane}/home
export XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$HOME"
result=0
${units.map(unit => `timeout --signal=TERM --kill-after=30s ${unit.timeoutMinutes + 5}m act ${sh(event)} \\
  -W ${sh(dir + '/' + unit.workflow.split('/').at(-1))} -j ${sh(unit.job!)} \\
  ${Object.entries(unit.matrix ?? {}).map(([key, value]) => `--matrix ${sh(`${key}:${value}`)}`).join(' ')} \\
  -e /work/ci/event.json --secret-file /work/ci/secrets.env --var-file /work/ci/vars.env \\
  --env PT_BUILD_DOCKER_NETWORK=host -P ubuntu-latest=-self-hosted \\
  --artifact-server-path /work/artifacts --artifact-server-port ${34567 + lane} --json \\
  </dev/null >>${logs}-${lane}.log 2>&1 || result=1`).join('\n')}
exit "$result"
) &
p${lane}=$!`).join('\n');
  return `cd /work/repo || exit 1
chmod 600 /work/ci/*.env || exit 1
export ACT_HOST_NO_PTY=1
${workers}
result=0
${lanes.map((_, i) => `wait "$p${i}" || result=1`).join('\n')}
cat ${logs}-*.log >${combined}
exit "$result"`;
}
