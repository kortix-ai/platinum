// Runs workflow jobs from .github/workflows in a Platinum sandbox with act.
//
// One unit of work is either a single job (the job runs alone in its own
// sandbox, like on a hosted runner) or a whole workflow run (for workflows
// whose jobs pass outputs through `needs:` or call reusable workflows, which
// only act can wire together). Every unit gets a fresh sandbox that is
// deleted when it finishes.
import { Platinum, type Sandbox } from '../../packages/sdk-ts/src/index.ts';
import { TEMPLATE_NAME } from './template.ts';

export interface Unit {
  workflow: string; // path in the repo, e.g. .github/workflows/tests.yml
  job?: string; // job id; omitted = the whole workflow
  matrix?: Record<string, unknown>; // one leg of the job's matrix
  services: Service[];
  timeoutMinutes: number; // the job's timeout-minutes (act does not enforce it)
}

export interface Service { image: string; env: Record<string, string>; options?: string }

export interface RunInput {
  repo: string; // owner/name
  sha: string;
  ref: string; // refs/heads/main, refs/pull/12/head
  event: string; // push | pull_request | schedule | workflow_dispatch
  payload: Record<string, unknown>;
  unit: Unit;
  cloneToken: string; // read access to the repo, used for the clone only
  secrets: Record<string, string>;
  vars: Record<string, string>;
  size?: { cpu?: number; ramMb?: number; diskGb?: number };
  timeoutMs?: number;
  signal?: AbortSignal; // cancel: stop the job and delete its sandbox
}

export interface JobResult { job: string; name: string; matrix: Record<string, unknown>; result: 'success' | 'failure' | 'skipped' | 'cancelled' }

export interface RunOutput { ok: boolean; jobs: JobResult[]; log: string; error?: string; cancelled?: boolean }

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const dotenv = (m: Record<string, string>) =>
  Object.entries(m).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n') + '\n';

// Matrix legs a job expands to, from plain list axes (the only kind used here).
export function matrixLegs(job: Record<string, unknown>): Array<Record<string, unknown>> {
  const m = ((job.strategy as { matrix?: Record<string, unknown> } | undefined)?.matrix ?? {}) as Record<string, unknown>;
  let legs: Array<Record<string, unknown>> = [{}];
  for (const [k, vals] of Object.entries(m)) {
    if (k === 'include' || k === 'exclude' || !Array.isArray(vals)) continue;
    legs = legs.flatMap(c => vals.map(v => ({ ...c, [k]: v })));
  }
  return legs;
}

// Workflows whose jobs depend on each other run as one unit; everything else
// runs one sandbox per job, and per matrix leg, as on hosted runners (legs
// sharing a machine also race on the setup-* tool cache).
//
// A unit's services include those of the local workflows its jobs call
// (`uses: ./…`); `resolve` looks those up by repo path.
export function unitsFor(
  path: string,
  wf: { jobs?: Record<string, Record<string, unknown>> },
  resolve: (path: string) => { jobs?: Record<string, Record<string, unknown>> } | undefined = () => undefined,
): Unit[] {
  const jobs = Object.entries(wf.jobs ?? {});
  const services = (j: Record<string, unknown>, seen = new Set<string>()): Service[] => {
    if (typeof j.uses === 'string' && j.uses.startsWith('./')) {
      const target = j.uses.slice(2).replace(/@.*$/, '');
      if (seen.has(target)) return [];
      seen.add(target);
      return Object.values(resolve(target)?.jobs ?? {}).flatMap(inner => services(inner, seen));
    }
    return Object.values((j.services ?? {}) as Record<string, { image: string; env?: Record<string, unknown>; options?: string }>)
      .map(s => ({ image: s.image, env: Object.fromEntries(Object.entries(s.env ?? {}).map(([k, v]) => [k, String(v)])), options: s.options }));
  };
  // GitHub's default is 360; a whole-workflow unit gets the sum, since its
  // jobs run one after another.
  const minutes = (j: Record<string, unknown>) => (typeof j['timeout-minutes'] === 'number' ? j['timeout-minutes'] : 360);
  const coupled = jobs.some(([, j]) => j.needs || typeof j.uses === 'string');
  if (coupled) {
    return [{ workflow: path, services: jobs.flatMap(([, j]) => services(j)), timeoutMinutes: jobs.reduce((n, [, j]) => n + minutes(j), 0) }];
  }
  return jobs.flatMap(([id, j]) => matrixLegs(j).map(leg => ({
    workflow: path, job: id, ...(Object.keys(leg).length ? { matrix: leg } : {}), services: services(j), timeoutMinutes: minutes(j),
  })));
}

async function startDockerd(sbx: Sandbox): Promise<void> {
  // A managed process, not exec: exec kills its process group when the call
  // returns, which would take dockerd down with it.
  await sbx.process.start({ cmd: ['bash', '-c', 'exec dockerd >/var/log/dockerd.log 2>&1'] });
  const up = await sbx.sh('for _ in $(seq 120); do docker info >/dev/null 2>&1 && exit 0; sleep 0.5; done; tail -n 30 /var/log/dockerd.log; exit 1', { timeoutMs: 90_000 });
  if (up.exit_code !== 0) throw new Error(`dockerd did not start: ${up.stdout.slice(-500)}`);
}

// `services:` containers, on the host network: a job reaches them on
// localhost at the ports its workflow maps, same as on a hosted runner.
// Every container a previous job left (its services, or ones its steps
// started) goes first, so each job starts from empty databases and ports.
async function startServices(sbx: Sandbox, services: Service[]): Promise<void> {
  await sbx.sh('ids=$(docker ps -aq); [ -z "$ids" ] || docker rm -f $ids >/dev/null', { timeoutMs: 120_000 });
  const seen = new Set<string>();
  for (const [i, s] of services.entries()) {
    const key = JSON.stringify(s);
    if (seen.has(key)) continue;
    seen.add(key);
    const envArgs = Object.entries(s.env).map(([k, v]) => `-e ${sh(`${k}=${v}`)}`).join(' ');
    const opts = (s.options ?? '').replace(/\s+/g, ' ').trim();
    const r = await sbx.sh(`docker run -d --name svc${i} --network host ${envArgs} ${opts} ${sh(s.image)} >/dev/null && \
for _ in $(seq 180); do h=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' svc${i}); \
[ "$h" = healthy ] || [ "$h" = none ] && exit 0; sleep 1; done; docker logs svc${i} 2>&1 | tail -20; exit 1`, { timeoutMs: 280_000 });
    if (r.exit_code !== 0) throw new Error(`service ${s.image} did not become healthy: ${(r.stdout + r.stderr).slice(-500)}`);
  }
}

// act --json prints one object per line; the job results are the lines that
// carry jobResult.
function parseResults(log: string): JobResult[] {
  const out: JobResult[] = [];
  for (const line of log.split('\n')) {
    if (!line.includes('"jobResult"')) continue;
    try {
      const o = JSON.parse(line);
      out.push({ job: o.jobID, name: o.job, matrix: o.matrix ?? {}, result: o.jobResult });
    } catch { /* a job's own output that happens to contain the word */ }
  }
  return out;
}

// act --json log lines, rendered back to the readable form for people.
function renderLog(log: string): string {
  return log.split('\n').map(line => {
    try { const o = JSON.parse(line); return `[${o.job ?? '-'}] ${o.msg ?? ''}`.trimEnd(); } catch { return line; }
  }).join('\n');
}

// Every runs-on label the workflows use runs directly in the sandbox. act
// skips a job whose label has no mapping, silently and with exit 0.
const PLATFORMS = ['ubuntu-latest', 'ubuntu-24.04', 'platinum-2vcpu-ubuntu-2404', 'platinum-4vcpu-ubuntu-2404', 'platinum-8vcpu-ubuntu-2404']
  .map(l => `-P ${l}=-self-hosted`).join(' ');

const CANCELLED: RunOutput = { ok: false, jobs: [], log: '', error: 'cancelled', cancelled: true };

type SandboxInput = Pick<RunInput, 'repo' | 'sha' | 'cloneToken' | 'size' | 'signal'> & { metadata: Record<string, unknown> };

// A fresh sandbox with the commit checked out at /work/repo and dockerd up.
// null when cancelled while waiting for capacity.
async function openSandbox(pt: Platinum, input: SandboxInput, deadline: number): Promise<Sandbox | null> {
  let sbx: Sandbox | undefined;
  // A full fleet is a queue, not a failure: wait for room like a hosted
  // runner queue would.
  for (let wait = 5_000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      sbx = await pt.sandboxes.create({
        template: TEMPLATE_NAME,
        cpu: input.size?.cpu, ram_mb: input.size?.ramMb, disk_gb: input.size?.diskGb,
        metadata: { ci: 'platinum-ci', repo: input.repo, sha: input.sha, ...input.metadata },
        auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 1,
      }, { waitForRunning: true, waitTimeoutMs: 180_000 });
      break;
    } catch (e) {
      // Also retried: a dropped connection or a 5xx from a busy control plane.
      if (!/no capacity|connection|socket|ServerError/i.test(String(e)) || Date.now() + wait > deadline) throw e;
      await Bun.sleep(wait);
      if (input.signal?.aborted) return null;
    }
  }
  try {
    const auth = Buffer.from(`x-access-token:${input.cloneToken}`).toString('base64');
    // The token goes in a one-shot header, never into .git/config where a
    // workflow step could read it back.
    const clone = await sbx.sh(`set -e
mkdir -p /work/repo && cd /work/repo && git init -q
git remote add origin https://github.com/${input.repo}.git
git -c http.extraHeader=${sh(`Authorization: Basic ${auth}`)} fetch -q origin ${sh(input.sha)} '+refs/heads/*:refs/remotes/origin/*'
git checkout -q --detach ${sh(input.sha)}
git log -1 --format='%h %s'`, { timeoutMs: 280_000 });
    if (clone.exit_code !== 0) throw new Error(`clone failed: ${(clone.stdout + clone.stderr).slice(-500)}`);
    await startDockerd(sbx);
    return sbx;
  } catch (e) {
    await pt.sandboxes.delete(sbx.id).catch(() => {});
    throw e;
  }
}

type ActInput = Pick<RunInput, 'event' | 'payload' | 'secrets' | 'vars' | 'unit' | 'signal'>;

// Runs one unit with act in an open sandbox. Never throws for a job that
// fails; throws only when the sandbox itself stops answering.
async function runAct(sbx: Sandbox, input: ActInput, deadline: number, n: number): Promise<RunOutput> {
  await sbx.files.write('/work/ci/secrets.env', dotenv(input.secrets));
  await sbx.files.write('/work/ci/vars.env', dotenv(input.vars));
  await sbx.files.write('/work/ci/event.json', JSON.stringify(input.payload));
  const logPath = `/work/ci/act-${n}.log`;
  const jobArg = [
    // A whole-workflow unit runs its jobs one at a time: on a hosted runner
    // each job has its own services and tool cache, and here they share one
    // sandbox.
    input.unit.job ? `-j ${sh(input.unit.job)}` : '--concurrent-jobs 1',
    ...Object.entries(input.unit.matrix ?? {}).map(([k, v]) => `--matrix ${sh(`${k}:${v}`)}`),
  ].join(' ');
  // ACT_HOST_NO_PTY: steps get an empty stdin, as on hosted runners (see
  // template.ts).
  const cmd = `cd /work/repo && chmod 600 /work/ci/*.env && \
ACT_HOST_NO_PTY=1 exec act ${sh(input.event)} -W ${sh(input.unit.workflow)} ${jobArg} -e /work/ci/event.json \
  --secret-file /work/ci/secrets.env --var-file /work/ci/vars.env \
  ${PLATFORMS} --artifact-server-path /work/artifacts --json </dev/null > ${logPath} 2>&1`;
  const proc = await sbx.process.start({ cmd: ['bash', '-c', cmd] });
  // A poll that fails (a slow control plane, a network blip) says nothing
  // about the job; only a streak of them does.
  let info = await proc.info();
  for (let misses = 0; info.running && Date.now() < deadline && !input.signal?.aborted;) {
    try {
      info = await proc.info({ waitMs: 10_000 });
      misses = 0;
    } catch (e) {
      if (++misses >= 10) throw e;
      await Bun.sleep(5_000);
    }
  }
  if (info.running) await proc.kill().catch(() => {});
  if (input.signal?.aborted) return CANCELLED;

  const raw = new TextDecoder().decode(await sbx.files.read(logPath));
  const jobs = parseResults(raw);
  const log = renderLog(raw);
  if (info.running) return { ok: false, jobs, log, error: `timed out after ${input.unit.timeoutMinutes} min` };
  const ok = info.exit_code === 0 && jobs.length > 0 && jobs.every(j => j.result !== 'failure');
  return { ok, jobs, log, error: ok ? undefined : `act exited ${info.exit_code}` };
}

export async function runUnit(pt: Platinum, input: RunInput): Promise<RunOutput> {
  // The job's own budget plus room for boot, clone and services.
  const deadline = Date.now() + (input.timeoutMs ?? (input.unit.timeoutMinutes + 10) * 60_000);
  let sbx: Sandbox | null = null;
  try {
    sbx = await openSandbox(pt, { ...input, metadata: { workflow: input.unit.workflow, job: input.unit.job ?? '*' } }, deadline);
    if (!sbx) return CANCELLED;
    await startServices(sbx, input.unit.services);
    return await runAct(sbx, input, deadline, 0);
  } catch (e) {
    return { ok: false, jobs: [], log: '', error: String(e).slice(0, 1000) };
  } finally {
    if (sbx) await pt.sandboxes.delete(sbx.id).catch(() => {});
  }
}

export interface BatchHooks {
  start(i: number): Promise<void> | void;
  done(i: number, out: RunOutput, secs: number): Promise<void> | void;
}

// Several units in ONE sandbox, one after another: one boot, one clone, and
// warm package and toolchain caches for every job after the first. Each unit
// still starts from fresh services and a clean checkout, and is reported on
// its own as soon as it finishes.
export async function runBatch(pt: Platinum, input: Omit<RunInput, 'unit'>, units: Unit[], hooks: BatchHooks): Promise<void> {
  const budget = units.reduce((n, u) => n + u.timeoutMinutes, 0) + 10;
  let sbx: Sandbox | null = null;
  let next = 0;
  try {
    sbx = await openSandbox(pt, { ...input, metadata: { batch: units.length } }, Date.now() + budget * 60_000);
    for (; next < units.length; next++) {
      const unit = units[next];
      if (!sbx || input.signal?.aborted) { await hooks.done(next, CANCELLED, 0); continue; }
      await hooks.start(next);
      const t0 = Date.now();
      let out: RunOutput;
      try {
        // Back to the commit as cloned. act gives each job its own working
        // copy and removes it afterwards; its tool cache and the package
        // managers' caches stay warm.
        await sbx.sh('cd /work/repo && git reset -q --hard && git clean -qfdx && rm -rf /work/artifacts', { timeoutMs: 120_000 });
        await startServices(sbx, unit.services);
        out = await runAct(sbx, { ...input, unit }, Date.now() + (unit.timeoutMinutes + 5) * 60_000, next);
      } catch (e) {
        out = { ok: false, jobs: [], log: '', error: String(e).slice(0, 1000) };
      }
      await hooks.done(next, out, Math.round((Date.now() - t0) / 1000));
    }
  } catch (e) {
    // The sandbox never came up: every unit not yet reported did not run.
    const out = { ok: false, jobs: [], log: '', error: String(e).slice(0, 1000) };
    for (; next < units.length; next++) await hooks.done(next, out, 0);
  } finally {
    if (sbx) await pt.sandboxes.delete(sbx.id).catch(() => {});
  }
}
