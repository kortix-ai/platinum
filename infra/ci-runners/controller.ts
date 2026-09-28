// Platinum-hosted GitHub Actions runners: a workflow moves a job onto Platinum
// by changing one line, `runs-on: platinum-2vcpu-ubuntu-2404` (or 4vcpu, 8vcpu).
// GitHub Actions still runs the workflow; only the machine is Platinum's.
//
// One sandbox runs exactly one job: the controller boots a sandbox from the
// runner template (template.ts), mints a just-in-time runner config for it,
// and starts run-job.sh. The runner takes one job and exits, and the next tick
// deletes the sandbox. Nothing a job leaves behind outlives it.
//
// Each tick:
//   1. delete sandboxes whose runner exited, never started, or ran too long
//   2. delete registered runners whose sandbox is gone
//   3. per label, boot sandboxes until idle runners >= MIN_IDLE + queued jobs
//      (capped by MAX_RUNNERS across all labels)
//
// State lives in Platinum (sandbox metadata) and GitHub (runner names), so a
// restarted controller picks up where the last one stopped.
//
// Required env:
//   PT_API_URL, PT_TOKEN   Platinum API and an API key for the org that owns the runners
//   GH_REPO                owner/repo whose queued jobs the controller serves
//   GH_APP_ID, GH_APP_KEY_FILE
//                          a GitHub App installed on GH_ORG (or GH_REPO) with
//                          repository Actions: read (sees queued jobs) and the
//                          organization permission Self-hosted runners: read and
//                          write (registers runners). Without GH_ORG, runners
//                          register to the repository, which needs repository
//                          Administration: write instead.
//   GH_TOKEN               instead of the App: a token with the same permissions.
//                          Only an organization owner's token can hold them.
//   GH_ORG                 register runners at this organization (recommended: it
//                          needs only the runners permission)
// Optional env:
//   RUNNER_TEMPLATE (template.ts), MIN_IDLE (0 per label), MAX_RUNNERS (20),
//   MAX_SPAWNING (6),
//   IDLE_TTL_MINUTES (10), POLL_MS (10000), MAX_JOB_MINUTES (360),
//   ONCE=1 (single tick, for testing)
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Platinum, type SandboxState } from '../../packages/sdk-ts/src/index.ts';
import { TEMPLATE_NAME } from './template.ts';

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined || v === '') throw new Error(`${k} is required`);
  return v;
};

const REPO = env('GH_REPO');
const ORG = process.env.GH_ORG;
// Where runners register: the organization needs only its narrow
// Self-hosted runners permission; a repository needs Administration.
const RUNNERS = ORG ? `/orgs/${ORG}/actions/runners` : `/repos/${REPO}/actions/runners`;
const GH_APP_ID = process.env.GH_APP_ID;
const GH_APP_KEY = GH_APP_ID ? readFileSync(env('GH_APP_KEY_FILE'), 'utf8') : undefined;
const GH_TOKEN = GH_APP_ID ? undefined : env('GH_TOKEN');
const TEMPLATE = env('RUNNER_TEMPLATE', TEMPLATE_NAME);
const MIN_IDLE = Number(env('MIN_IDLE', '0'));
const MAX_RUNNERS = Number(env('MAX_RUNNERS', '20'));
// Sandbox creations in flight at once. A push queues every job together, and
// creating them all at once runs into the control plane's own limit on
// concurrent creations, which other tenants share.
const MAX_SPAWNING = Number(env('MAX_SPAWNING', '6'));
// The labels a workflow can put in runs-on, and the sandbox each one gets.
// 2 vCPU / 8 GB / 14 GB is GitHub's standard Linux runner.
const SIZES: Record<string, { cpu: number; ramMb: number; diskGb: number }> = {
  'platinum-2vcpu-ubuntu-2404': { cpu: 2, ramMb: 8192, diskGb: 14 },
  'platinum-4vcpu-ubuntu-2404': { cpu: 4, ramMb: 16384, diskGb: 28 },
  'platinum-8vcpu-ubuntu-2404': { cpu: 8, ramMb: 32768, diskGb: 56 },
};
const LABELS = Object.keys(SIZES);
const POLL_MS = Number(env('POLL_MS', '10000'));
const MAX_JOB_MS = Number(env('MAX_JOB_MINUTES', '360')) * 60_000;
const IDLE_TTL_MS = Number(env('IDLE_TTL_MINUTES', '10')) * 60_000;
// GitHub's jobs API lags the runners API by up to about a minute: a job a
// runner has already taken can still read as queued. A runner that turned
// busy within this window is taken to be serving one of the "queued" jobs.
const QUEUE_LAG_MS = 90_000;
const busySince = new Map<string, number>();
// A sandbox with no runner process after this long failed somewhere in spawn.
const START_GRACE_MS = 3 * 60_000;
// Tags our sandboxes; a controller for another repo never touches these.
const POOL = REPO;
// Scoped to the repository: organization runners from another repository's
// controller never match, so neither controller reaps the other's.
const RUNNER_PREFIX = `pt-${REPO.split('/')[1]}-`;

const pt = new Platinum();
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

// ─── GitHub ────────────────────────────────────────────────────────────────

// Conditional GETs: a 304 does not count against the rate limit, and between
// pushes nearly every poll is a 304.
const etags = new Map<string, { etag: string; body: unknown }>();

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

// An installation token lives an hour; renew it with five minutes to spare.
let appToken: { token: string; expires: number } | undefined;

async function ghToken(): Promise<string> {
  if (GH_TOKEN) return GH_TOKEN;
  if (appToken && appToken.expires - Date.now() > 5 * 60_000) return appToken.token;
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: GH_APP_ID }))}`;
  const jwt = `${unsigned}.${b64url(createSign('RSA-SHA256').update(unsigned).sign(GH_APP_KEY!))}`;
  const app = async <T>(method: string, path: string): Promise<T> => {
    const r = await fetch(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`GitHub App ${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  };
  const inst = await app<{ id: number }>('GET', ORG ? `/orgs/${ORG}/installation` : `/repos/${REPO}/installation`);
  const t = await app<{ token: string; expires_at: string }>('POST', `/app/installations/${inst.id}/access_tokens`);
  appToken = { token: t.token, expires: Date.parse(t.expires_at) };
  return t.token;
}

async function gh<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await ghToken()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const cached = method === 'GET' ? etags.get(path) : undefined;
  if (cached) headers['If-None-Match'] = cached.etag;
  const r = await fetch(`https://api.github.com${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (r.status === 304 && cached) return cached.body as T;
  if (r.status === 204) return undefined as T;
  const text = await r.text();
  if (!r.ok) throw new Error(`GitHub ${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
  const parsed = text ? JSON.parse(text) : undefined;
  const etag = r.headers.get('etag');
  if (method === 'GET' && etag) etags.set(path, { etag, body: parsed });
  return parsed as T;
}

type GhRunner = { id: number; name: string; status: 'online' | 'offline'; busy: boolean };

async function listRunners(): Promise<GhRunner[]> {
  const out: GhRunner[] = [];
  for (let page = 1; ; page++) {
    const r = await gh<{ runners: GhRunner[] }>('GET', `${RUNNERS}?per_page=100&page=${page}`);
    out.push(...r.runners.filter(x => x.name.startsWith(RUNNER_PREFIX)));
    if (r.runners.length < 100) return out;
  }
}

// Jobs waiting for a runner, per label. A run is `in_progress` as soon as its
// first job starts, so its later jobs are only visible under that status.
async function queuedJobs(): Promise<Map<string, number>> {
  const n = new Map<string, number>();
  for (const status of ['queued', 'in_progress']) {
    const runs = await gh<{ workflow_runs: Array<{ id: number }> }>(
      'GET', `/repos/${REPO}/actions/runs?status=${status}&per_page=50`);
    for (const run of runs.workflow_runs) {
      const jobs = await gh<{ jobs: Array<{ status: string; labels: string[] }> }>(
        'GET', `/repos/${REPO}/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
      for (const j of jobs.jobs) {
        const label = j.status === 'queued' ? j.labels.find(l => l in SIZES) : undefined;
        if (label) n.set(label, (n.get(label) ?? 0) + 1);
      }
    }
  }
  return n;
}

async function deleteRunner(r: GhRunner): Promise<void> {
  // A runner mid-job refuses deletion (422); it deregisters itself when done.
  await gh('DELETE', `${RUNNERS}/${r.id}`).catch(e => log('runner delete failed', { runner: r.name, err: String(e) }));
}

// ─── Platinum ──────────────────────────────────────────────────────────────

async function listBoxes(): Promise<SandboxState[]> {
  const out: SandboxState[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await pt.sandboxes.list({ limit: 100, offset });
    out.push(...page.rows.filter(s => s.metadata?.ci_pool === POOL && !s.deletedAt));
    if (!page.has_more) return out;
  }
}

const runnerName = (sandboxId: string) => `${RUNNER_PREFIX}${sandboxId}`;

// Why a box should go, or null to keep it.
async function verdict(box: SandboxState): Promise<string | null> {
  const age = Date.now() - Date.parse(box.createdAt);
  if (age > MAX_JOB_MS) return 'exceeded MAX_JOB_MINUTES';
  if (['failed', 'error', 'stopped', 'archived'].includes(box.state)) return `sandbox ${box.state}`;
  if (box.state !== 'running') return age > START_GRACE_MS ? `stuck in ${box.state}` : null;
  let procs;
  try {
    procs = await (await pt.sandboxes.connect(box.id)).process.list();
  } catch (e) {
    return age > START_GRACE_MS ? `unreachable: ${String(e).slice(0, 120)}` : null;
  }
  const job = procs.find(p => p.cmd.includes('/opt/ci/run-job.sh'));
  if (!job) return age > START_GRACE_MS ? 'runner never started' : null;
  if (!job.running) return `runner exited ${job.exit_code}`;
  return null;
}

const spawning = new Map<string, number>();
const spawningTotal = () => [...spawning.values()].reduce((a, b) => a + b, 0);

async function spawn(label: string): Promise<void> {
  spawning.set(label, (spawning.get(label) ?? 0) + 1);
  let id: string | undefined;
  try {
    const size = SIZES[label];
    const sbx = await pt.sandboxes.create({
      template: TEMPLATE, cpu: size.cpu, ram_mb: size.ramMb, disk_gb: size.diskGb,
      metadata: { ci_pool: POOL, ci_label: label },
      // The controller owns the lifecycle. The one-day delete is a backstop
      // for a controller that is gone for good.
      auto_stop_minutes: 0, auto_archive_days: 0, auto_delete_days: 1,
    }, { waitForRunning: true, waitTimeoutMs: 120_000 });
    id = sbx.id;
    // GitHub's hosted runners work in /home/runner/work. actions/cache stores
    // paths relative to the workspace, so a cache saved there (setup-bun's
    // ~/.bun, Go's module cache) restores to the wrong place from any other
    // depth.
    const jit = await gh<{ encoded_jit_config: string }>('POST', `${RUNNERS}/generate-jitconfig`, {
      name: runnerName(sbx.id), runner_group_id: 1, labels: [label], work_folder: '/home/runner/work',
    });
    const proc = await sbx.process.start({ cmd: ['/opt/ci/run-job.sh'] });
    await proc.stdin(jit.encoded_jit_config + '\n', { close: true });
    log('runner started', { sandbox: sbx.id, label });
  } catch (e) {
    log('spawn failed', { sandbox: id, label, err: String(e).slice(0, 300) });
    if (id) await pt.sandboxes.delete(id).catch(() => {});
  } finally {
    spawning.set(label, spawning.get(label)! - 1);
  }
}

// ─── loop ──────────────────────────────────────────────────────────────────

async function tick(): Promise<void> {
  const [boxes, runners, queued] = await Promise.all([listBoxes(), listRunners(), queuedJobs()]);
  const byName = new Map(runners.map(r => [r.name, r]));
  const now = Date.now();
  for (const r of runners) if (r.busy && !busySince.has(r.name)) busySince.set(r.name, now);
  for (const name of busySince.keys()) if (!byName.has(name)) busySince.delete(name);

  const live: SandboxState[] = [];
  await Promise.all(boxes.map(async box => {
    const label = String(box.metadata?.ci_label ?? '');
    const r = byName.get(runnerName(box.id));
    // An idle runner nothing is waiting for goes after IDLE_TTL: deregister
    // first, so GitHub cannot hand it a job while the sandbox is deleted. A
    // runner that took a job in the meantime refuses deregistration.
    if (r && !r.busy && r.status === 'online' && !(queued.get(label) ?? 0) && MIN_IDLE === 0
        && now - Date.parse(box.createdAt) > IDLE_TTL_MS) {
      const gone = await gh('DELETE', `${RUNNERS}/${r.id}`).then(() => true, () => false);
      if (gone) {
        log('reaping idle runner', { sandbox: box.id, label });
        await pt.sandboxes.delete(box.id).catch(e => log('sandbox delete failed', { sandbox: box.id, err: String(e) }));
        return;
      }
    }
    const why = await verdict(box);
    if (!why) { live.push(box); return; }
    log('deleting runner sandbox', { sandbox: box.id, why });
    await pt.sandboxes.delete(box.id).catch(e => log('sandbox delete failed', { sandbox: box.id, err: String(e) }));
    if (r) await deleteRunner(r);
  }));

  // Registered but sandbox gone (deleted out from under us, or a crash between
  // mint and start). Offline only: a fresh runner's box is always listed.
  const liveNames = new Set(live.map(b => runnerName(b.id)));
  await Promise.all(runners.filter(r => !liveNames.has(r.name) && r.status === 'offline').map(deleteRunner));

  let room = Math.min(MAX_RUNNERS - live.length, MAX_SPAWNING) - spawningTotal();
  for (const label of LABELS) {
    const mine = live.filter(b => b.metadata?.ci_label === label);
    const busy = mine.filter(b => byName.get(runnerName(b.id))?.busy).length;
    const idle = mine.length - busy + (spawning.get(label) ?? 0);
    const justTaken = mine.filter(b => now - (busySince.get(runnerName(b.id)) ?? 0) < QUEUE_LAG_MS).length;
    const waiting = Math.max(0, (queued.get(label) ?? 0) - justTaken);
    const want = Math.min(MIN_IDLE + waiting - idle, room);
    if (want <= 0) continue;
    log('scaling up', { label, queued: waiting, idle, busy, spawn: want });
    for (let i = 0; i < want; i++) void spawn(label);
    room -= want;
  }
}

log('ci-runners controller up', { repo: REPO, runners: RUNNERS, labels: LABELS, template: TEMPLATE, minIdle: MIN_IDLE, max: MAX_RUNNERS, api: pt.apiUrl });
for (;;) {
  try {
    await tick();
  } catch (e) {
    log('tick failed', { err: String(e).slice(0, 300) });
  }
  if (process.env.ONCE === '1') {
    while (spawningTotal() > 0) await Bun.sleep(500);
    break;
  }
  await Bun.sleep(POLL_MS);
}
