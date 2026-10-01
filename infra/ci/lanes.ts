import { unitsFor, type Unit } from './run.ts';

// Two host executors INSIDE the same disposable guest. Service-backed jobs
// share localhost ports and stay on lane 0; all other jobs use lane 1. Each
// lane has a separate HOME, action cache and tool cache. Matrix legs within a
// lane remain sequential, so setup actions cannot replace another job's tools.
// Coupled workflows keep act's dependency/reusable-workflow executor intact.
export function checkLanes(workflows: Array<{ path: string; doc: any }>): Unit[][] | null {
  if (!workflows.length || workflows.some(w => Object.values(w.doc.jobs ?? {}).some((job: any) => job.needs || job.uses))) return null;
  const lanes: Unit[][] = [[], []];
  for (const w of workflows) {
    for (const unit of unitsFor(w.path, w.doc)) lanes[unit.services.length ? 0 : 1].push(unit);
  }
  return lanes.every(lane => lane.length) ? lanes : null;
}

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function laneCommand(lanes: Unit[][], event: string): string {
  const workers = lanes.map((units, lane) => `(
export HOME=/work/ci/lanes/${lane}/home
export XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$HOME"
result=0
${units.map(unit => `timeout --signal=TERM --kill-after=30s ${unit.timeoutMinutes + 5}m act ${sh(event)} \\
  -W ${sh('/work/ci/workflows/' + unit.workflow.split('/').at(-1))} -j ${sh(unit.job!)} \\
  ${Object.entries(unit.matrix ?? {}).map(([key, value]) => `--matrix ${sh(`${key}:${value}`)}`).join(' ')} \\
  -e /work/ci/event.json --secret-file /work/ci/secrets.env --var-file /work/ci/vars.env \\
  --env PT_BUILD_DOCKER_NETWORK=host -P ubuntu-latest=-self-hosted \\
  --artifact-server-path /work/artifacts --artifact-server-port ${34567 + lane} --json \\
  </dev/null >>/work/ci/lane-${lane}.log 2>&1 || result=1`).join('\n')}
exit "$result"
) &
p${lane}=$!`).join('\n');
  return `cd /work/repo || exit 1
chmod 600 /work/ci/*.env || exit 1
export ACT_HOST_NO_PTY=1
${workers}
result=0
${lanes.map((_, i) => `wait "$p${i}" || result=1`).join('\n')}
cat /work/ci/lane-*.log >/work/ci/act.log
exit "$result"`;
}
