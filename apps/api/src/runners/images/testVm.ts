// Runners: a runner VM, locally, for the run-job.sh tests: run-job.sh and
// the scripts it sources under a temporary root (RUN_JOB_ROOT), stub docker,
// and a stub sudo that records what the runner would start with. Test-only.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const IMAGES_DIR = import.meta.dir;
const RC_MARK = '__ci_test_run_job_rc=';

/** A VM-shaped root: runner dir, /opt/ci, stub docker, ip and sudo. `scripts`: also the sourced scripts the image carries. */
export function makeVmRoot(o: { sticky?: boolean; archive?: boolean; scripts?: string[] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ci-runjob-')));
  for (const d of ['home/runner/actions-runner', 'opt/ci', 'run', 'var/log', 'bin']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'opt/ci/runner-base.env'), 'LANG=C.UTF-8\n');
  if (o.sticky) copyFileSync(join(IMAGES_DIR, 'run-job.sticky.sh'), join(root, 'opt/ci/run-job.sticky.sh'));
  if (o.archive) copyFileSync(join(IMAGES_DIR, 'run-job.archive.sh'), join(root, 'opt/ci/run-job.archive.sh'));
  // Any other file of this directory the image puts in /opt/ci (run-job.eslint.sh, eslint-cache.cjs, ...).
  for (const f of o.scripts ?? []) copyFileSync(join(IMAGES_DIR, f), join(root, 'opt/ci', f));
  const exe = (p: string, body: string) => { writeFileSync(join(root, p), `#!/bin/bash\n${body}\n`); chmodSync(join(root, p), 0o755); };
  // A daemon already answering, on its socket (run-job.sh asks only when there is one).
  exe('bin/docker', 'exit 0');
  mkdirSync(join(root, 'var/run'), { recursive: true });
  writeFileSync(join(root, 'var/run/docker.sock'), '');
  // No default route in the fake VM unless a test says so.
  exe('bin/ip', 'exit 0');
  // sudo --preserve-env=ACTIONS_RUNNER_INPUT_JITCONFIG -u runner -H ./run.sh: what the runner would start with.
  exe('bin/sudo', [
    'printf "%s\\n" "$@" > "$RUN_JOB_ROOT/sudo.args"',
    'cp .env "$RUN_JOB_ROOT/runner.env"',
    'env > "$RUN_JOB_ROOT/sudo.environ"',
    'printf "%s" "${ACTIONS_RUNNER_INPUT_JITCONFIG:-}" > "$RUN_JOB_ROOT/runner.jit"',
    'exit "${RUNNER_EXIT:-0}"',
  ].join('\n'));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, cleanup, exe };
}

/** Boot the "VM": run-job.sh as the controller starts it, with the JIT config on stdin. */
export async function runJob(root: string, envFile: string | null, o: { jit?: string; env?: Record<string, string> } = {}) {
  if (envFile !== null) writeFileSync(join(root, 'home/runner/actions-runner/.env'), envFile);
  // The script's exit code also comes back on stderr, after a marker: bun 1.3
  // on Linux sometimes never notices this child's exit. Once both pipes are
  // closed, the job is over whatever `exited` says.
  const p = Bun.spawn(['bash', '-c', `bash "$1"; rc=$?; printf '\\n${RC_MARK}%d\\n' "$rc" >&2; exit "$rc"`, 'run-job', join(IMAGES_DIR, 'run-job.sh')], {
    env: { PATH: `${join(root, 'bin')}:${process.env.PATH}`, HOME: process.env.HOME ?? '', RUN_JOB_ROOT: root, ...o.env },
    stdin: new TextEncoder().encode((o.jit ?? 'jit-config-blob') + '\n'), stdout: 'pipe', stderr: 'pipe',
  });
  // stdout drained too: a pipe nobody reads blocks the script once it fills.
  const [raw, stdout] = await Promise.all([new Response(p.stderr).text(), new Response(p.stdout).text()]);
  const m = new RegExp(`\\n${RC_MARK}(\\d+)\\n$`).exec(raw);
  const stderr = m ? raw.slice(0, m.index) : raw;
  const code = m ? Number(m[1]) : await p.exited;
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  // The start trace's phases (run-job.sh's ci_trace), name -> guest seconds (the first of each).
  const trace: Record<string, number> = {};
  for (const l of read('run/ci-trace').split('\n')) { const [n, t] = l.split(' '); if (n && t && !(n in trace)) trace[n] = Number(t); }
  return { code, stderr, stdout, args: read('sudo.args'), runnerEnv: read('runner.env'), environ: read('sudo.environ'), jit: read('runner.jit'), trace };
}
