import { unitsFor, type Unit } from './run.ts';

// Host executors INSIDE one disposable guest. Service-backed jobs share
// localhost ports (each one's injected setup step removes every service
// container first), so they all stay sequential on lane 0. Every other job is
// spread over the remaining lanes, longest first. Each lane has a separate HOME,
// action cache, tool cache and artifact port. Matrix legs within a lane remain
// sequential, so setup actions cannot replace another job's tools. Coupled
// workflows keep act's dependency/reusable-workflow executor intact.

/** Seconds a unit is expected to take, for balancing lanes. Unknown units weigh `fallback`. */
export type UnitSeconds = (unit: Unit) => number | undefined;

/** The key a unit's measured duration is recorded under (see run.ts jobSeconds). */
export const unitKey = (workflowName: string, job: string, matrix: Record<string, unknown> = {}) =>
  `${workflowName}|${job}|${JSON.stringify(Object.fromEntries(Object.entries(matrix).map(([k, v]) => [k, String(v)]).sort()))}`;

/**
 * Lane 0: every service-backed unit, in order. Lanes 1..count-1: the rest,
 * longest-processing-time first, each onto the lane that frees up first.
 * Empty lanes are dropped. `count` below 2 puts everything on one lane.
 */
export function planLanes(units: Unit[], count: number, seconds: UnitSeconds = () => undefined, fallback = 60): Unit[][] {
  const n = Math.max(1, Math.floor(count));
  if (n === 1) return units.length ? [units] : [];
  const serviceLane = units.filter(u => u.services.length);
  const weigh = (u: Unit) => seconds(u) ?? fallback;
  const rest = units.filter(u => !u.services.length)
    .map((u, i) => ({ u, i, w: weigh(u) }))
    .sort((a, b) => b.w - a.w || a.i - b.i); // stable for equal weights
  const lanes = Array.from({ length: n - 1 }, () => ({ load: 0, units: [] as Unit[] }));
  for (const { u, w } of rest) {
    const lane = lanes.reduce((best, l) => (l.load < best.load ? l : best));
    lane.units.push(u);
    lane.load += w;
  }
  return [serviceLane, ...lanes.map(l => l.units)].filter(l => l.length);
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
