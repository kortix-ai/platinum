// Dev tools › Runners: fake /v1/runners bodies for the dashboard's Runners page (RunnersTab.tsx). LOCAL ONLY, like
// the rest of devtools.tsx, which calls mockRunners() for every GET under /v1/runners while the route is on Mock.
//
// One account, "acme" (plus "acme-labs"), with GitHub Actions on Platinum for ~75 days. Every body is added up from
// one generated set of runs and jobs, the way the control plane adds up its tables (apps/api/src/runners/history.ts,
// insights.ts, rightsize.ts), so the run list, the chart, the facets, performance, usage, labels and repositories
// agree with each other. Runs sit on absolute 10-minute slots seeded by the slot number: ids never change between
// polls, and a job's state (queued, running, finished) is read against the clock at each request. A few runs are
// pinned to the current minute so there is always something running and queued.
//
// Shapes follow the API handlers; where the page reads a field the handler does not name, the page wins.

const MIN = 60_000, HR = 3_600_000, DAY = 86_400_000;
const GiB = 1024 ** 3;

/* ── helpers ──────────────────────────────────────────────────────────────── */

/** mulberry32: a small seeded PRNG, so everything is the same for the same seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(xs: T[], i: number) => xs[((i % xs.length) + xs.length) % xs.length];
const iso = (t: number | null | undefined) => (t == null ? null : new Date(t).toISOString());
const round2 = (n: number) => Math.round(n * 100) / 100;
const hex = (r: () => number, n: number) => Array.from({ length: n }, () => Math.floor(r() * 16).toString(16)).join('');
/** Nearest-rank percentile, like percentile_disc. */
function pctl(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}

/* ── machines and prices (apps/api/src/runners/labels.ts) ─────────────────── */

const VCPUS = [2, 4, 8, 16, 32];
const HOSTED: Record<number, number> = { 2: 0.006, 4: 0.012, 8: 0.022, 16: 0.042, 32: 0.082 };
const freeDisk = (v: number) => Math.min(14 * (v / 2), 150);
const billedDisk = (v: number) => Math.ceil((11 + freeDisk(v) + 3) * 1.05);
// The list rates: $0.0324 per vCPU-hour, $0.0108 per GiB-hour of memory, $0.0526 per GB-month of disk.
const breakdown = (v: number) => ({ cpu: v * 0.0324 / 60, memory: v * 4 * 0.0108 / 60, disk: billedDisk(v) * 0.0526 / 730 / 60 });
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const perMinute = (v: number) => { const b = breakdown(v); return r6(b.cpu + b.memory + b.disk); };
const IMAGES: Array<[string, string, 'x64' | 'arm64']> = [['2404', 'Ubuntu 24.04', 'x64'], ['2204', 'Ubuntu 22.04', 'x64'], ['2404-arm', 'Ubuntu 24.04', 'arm64'], ['2204-arm', 'Ubuntu 22.04', 'arm64']];
const LABELS = IMAGES.flatMap(([img]) => VCPUS.map((v) => `platinum-${v}vcpu-ubuntu-${img}`));
function parseLabel(label: string) {
  const m = /^platinum-(\d+)vcpu-ubuntu-(\d{4})(-arm)?$/.exec(label);
  if (!m || !VCPUS.includes(Number(m[1]))) return null;
  const vcpu = Number(m[1]);
  return { vcpu, ramBytes: vcpu * 4 * GiB, os: `Ubuntu ${m[2].slice(0, 2)}.${m[2].slice(2)}`, arm: !!m[3] };
}
const machineOf = (label: string) => { const l = parseLabel(label); return l ? `${l.vcpu} vCPU · ${l.vcpu * 4} GB · ${l.os}` : null; };
const ARM_WAIT = { short: 'No arm64 machines', long: 'no arm64 machines: the job stays queued' };
const NEXT = { short: 'Next free machine', long: 'Waiting for the next free machine.' };
const waits = (label: string) => (parseLabel(label)?.arm ? ARM_WAIT : NEXT);

/* ── the account ──────────────────────────────────────────────────────────── */

const INSTALLS = [
  { installation_id: 58213947, account_login: 'acme', account_type: 'Organization', repository_selection: 'selected', link_method: 'install', linked_at: '2026-09-11T09:42:17.000Z' },
  { installation_id: 61047782, account_login: 'acme-labs', account_type: 'Organization', repository_selection: 'all', link_method: 'install', linked_at: '2026-10-02T14:05:51.000Z' },
];
type Repo = { full_name: string; repo_id: number; private: boolean; installation_id: number; enabled: boolean; added_at: string; sticky_disk: boolean; debug_hold_minutes: number };
const REPOS: Repo[] = [
  { full_name: 'acme/web', repo_id: 702113845, private: true, installation_id: 58213947, enabled: true, added_at: '2026-09-11T09:42:20.000Z', sticky_disk: true, debug_hold_minutes: 0 },
  { full_name: 'acme/api', repo_id: 702114012, private: true, installation_id: 58213947, enabled: true, added_at: '2026-09-11T09:42:20.000Z', sticky_disk: false, debug_hold_minutes: 30 },
  { full_name: 'acme/infra', repo_id: 688402219, private: true, installation_id: 58213947, enabled: true, added_at: '2026-09-11T09:42:20.000Z', sticky_disk: false, debug_hold_minutes: 0 },
  { full_name: 'acme/design-system', repo_id: 731550190, private: false, installation_id: 58213947, enabled: false, added_at: '2026-09-11T09:42:20.000Z', sticky_disk: false, debug_hold_minutes: 0 },
  { full_name: 'acme/legacy-billing', repo_id: 512998034, private: true, installation_id: 58213947, enabled: false, added_at: '2026-09-11T09:42:20.000Z', sticky_disk: false, debug_hold_minutes: 0 },
  { full_name: 'acme-labs/ml-pipeline', repo_id: 745120876, private: true, installation_id: 61047782, enabled: true, added_at: '2026-10-02T14:05:55.000Z', sticky_disk: false, debug_hold_minutes: 15 },
];
const repoId = (name: string) => REPOS.find((r) => r.full_name === name)?.repo_id ?? null;

/** A job of a workflow: its machine, how long it takes, how often it fails, what it uses, what it runs. */
type JobT = {
  name: string; label: string; secs: number; fail: number;
  /** CPU: vCPUs busy on average, and its peak; memory peak in GB. */
  cpu: number; peak: number; mem: number;
  cmds: string[];
};
type WfT = { repo: string; workflow: string; file: string; weight: number; prOnly?: boolean; mainOnly?: boolean; jobs: JobT[] };
const SETUP_NODE = ['actions/checkout@v4', 'pnpm/action-setup@v4', 'actions/setup-node@v4', 'pnpm install --frozen-lockfile'];
const WORKFLOWS: WfT[] = [
  { repo: 'acme/web', workflow: 'CI', file: 'ci.yml', weight: 5, jobs: [
    { name: 'lint', label: 'platinum-4vcpu-ubuntu-2404', secs: 72, fail: 0.02, cpu: 0.7, peak: 1.2, mem: 2.1, cmds: [...SETUP_NODE, 'pnpm lint'] },
    { name: 'typecheck', label: 'platinum-4vcpu-ubuntu-2404', secs: 96, fail: 0.03, cpu: 1.6, peak: 2.3, mem: 3.4, cmds: [...SETUP_NODE, 'pnpm typecheck'] },
    { name: 'test', label: 'platinum-8vcpu-ubuntu-2404', secs: 245, fail: 0.07, cpu: 6.4, peak: 7.7, mem: 7.8, cmds: [...SETUP_NODE, 'pnpm test -- --reporter=junit --outputFile=reports/junit.xml'] },
    { name: 'build', label: 'platinum-8vcpu-ubuntu-2404', secs: 188, fail: 0.02, cpu: 4.1, peak: 5.6, mem: 9.2, cmds: [...SETUP_NODE, 'pnpm build'] },
  ] },
  { repo: 'acme/web', workflow: 'E2E', file: 'e2e.yml', weight: 2, jobs: [
    { name: 'playwright (1/2)', label: 'platinum-4vcpu-ubuntu-2404', secs: 410, fail: 0.1, cpu: 3.3, peak: 3.95, mem: 6.1, cmds: [...SETUP_NODE, 'pnpm exec playwright install --with-deps chromium', 'pnpm e2e --shard=1/2'] },
    { name: 'playwright (2/2)', label: 'platinum-4vcpu-ubuntu-2404', secs: 380, fail: 0.08, cpu: 3.2, peak: 3.9, mem: 5.8, cmds: [...SETUP_NODE, 'pnpm exec playwright install --with-deps chromium', 'pnpm e2e --shard=2/2'] },
  ] },
  { repo: 'acme/web', workflow: 'Deploy preview', file: 'preview.yml', weight: 2, prOnly: true, jobs: [
    { name: 'deploy', label: 'platinum-2vcpu-ubuntu-2404', secs: 84, fail: 0.02, cpu: 0.9, peak: 1.4, mem: 2.6, cmds: [...SETUP_NODE, 'pnpm dlx vercel deploy --prebuilt'] },
  ] },
  { repo: 'acme/api', workflow: 'CI', file: 'ci.yml', weight: 4, jobs: [
    { name: 'lint', label: 'platinum-2vcpu-ubuntu-2404', secs: 46, fail: 0.02, cpu: 1.1, peak: 1.5, mem: 1.4, cmds: ['actions/checkout@v4', 'actions/setup-go@v5', 'golangci-lint run ./...'] },
    { name: 'test', label: 'platinum-4vcpu-ubuntu-2404', secs: 205, fail: 0.06, cpu: 2.2, peak: 2.9, mem: 5.9, cmds: ['actions/checkout@v4', 'actions/setup-go@v5', 'go test -race ./... 2>&1 | go-junit-report > report.xml'] },
    { name: 'integration', label: 'platinum-8vcpu-ubuntu-2404', secs: 352, fail: 0.05, cpu: 2.1, peak: 3.0, mem: 6.8, cmds: ['actions/checkout@v4', 'actions/setup-go@v5', 'docker compose up -d postgres redis', 'go test -tags=integration ./internal/...'] },
  ] },
  { repo: 'acme/api', workflow: 'Docker', file: 'docker.yml', weight: 1, mainOnly: true, jobs: [
    { name: 'build-image', label: 'platinum-16vcpu-ubuntu-2404', secs: 292, fail: 0.02, cpu: 9.5, peak: 12.2, mem: 19.5, cmds: ['actions/checkout@v4', 'docker/setup-buildx-action@v3', 'docker buildx build --push -t ghcr.io/acme/api:${GITHUB_SHA::7} .'] },
  ] },
  { repo: 'acme/infra', workflow: 'Terraform', file: 'terraform.yml', weight: 1.5, jobs: [
    { name: 'plan (staging)', label: 'platinum-2vcpu-ubuntu-2204', secs: 118, fail: 0.04, cpu: 0.4, peak: 0.6, mem: 1.1, cmds: ['actions/checkout@v4', 'hashicorp/setup-terraform@v3', 'terraform init -input=false', 'terraform plan -input=false -var-file=staging.tfvars'] },
    { name: 'plan (prod)', label: 'platinum-2vcpu-ubuntu-2204', secs: 131, fail: 0.04, cpu: 0.4, peak: 0.7, mem: 1.2, cmds: ['actions/checkout@v4', 'hashicorp/setup-terraform@v3', 'terraform init -input=false', 'terraform plan -input=false -var-file=prod.tfvars'] },
  ] },
  { repo: 'acme-labs/ml-pipeline', workflow: 'CI', file: 'ci.yml', weight: 1, jobs: [
    { name: 'pytest', label: 'platinum-4vcpu-ubuntu-2404', secs: 298, fail: 0.06, cpu: 2.6, peak: 3.3, mem: 9.8, cmds: ['actions/checkout@v4', 'astral-sh/setup-uv@v5', 'uv sync --frozen', 'uv run pytest -n auto --junitxml=reports/pytest.xml'] },
  ] },
  { repo: 'acme-labs/ml-pipeline', workflow: 'Train smoke', file: 'train-smoke.yml', weight: 0.5, mainOnly: true, jobs: [
    { name: 'train-small', label: 'platinum-32vcpu-ubuntu-2404', secs: 820, fail: 0.05, cpu: 27, peak: 30.5, mem: 88, cmds: ['actions/checkout@v4', 'astral-sh/setup-uv@v5', 'uv sync --frozen', 'uv run python -m train --config configs/smoke.yaml'] },
  ] },
];
const ARM_JOB: JobT = { name: 'pytest (arm64)', label: 'platinum-8vcpu-ubuntu-2404-arm', secs: 300, fail: 0, cpu: 3, peak: 4, mem: 8, cmds: [] };

const BRANCHES: Record<string, string[]> = {
  'acme/web': ['feat/checkout-v2', 'fix/hydration-warning', 'jay/pricing-page', 'renovate/next-16.x', 'feat/dark-mode-tokens', 'fix/flaky-cart-e2e'],
  'acme/api': ['feat/webhook-retries', 'fix/n-plus-one-orders', 'dependabot/go_modules/golang.org/x/net-0.38.0', 'feat/rate-limit-v2'],
  'acme/infra': ['ops/bump-eks-1.32', 'ops/cloudflare-waf-rules', 'fix/staging-dns'],
  'acme-labs/ml-pipeline': ['exp/lora-rank-sweep', 'fix/dataloader-oom', 'feat/eval-harness'],
};
const DEFAULT_BRANCH = 'main';
const ACTORS = ['grace-h', 'ada-l', 'linus-t', 'margaret-h', 'ken-t', 'barbara-l', 'renovate[bot]', 'dependabot[bot]'];
const TITLES = [
  'Checkout v2: validate the address step before payment', 'Fix hydration warning on the pricing table', 'Bump next from 16.0.2 to 16.0.3',
  'Retry webhooks with exponential backoff', 'Fix N+1 query in the orders list', 'Add rate limiter v2 behind a flag', 'Bump EKS to 1.32',
  'Cloudflare WAF: block the scanner ASN', 'Dark mode tokens for the design system', 'Stabilise the cart E2E test', 'Sweep LoRA rank 8-64',
  'Fix dataloader OOM on long sequences', 'Eval harness: add the regression suite', 'Merge pull request #2187 from acme/feat/checkout-v2',
  'Refactor the session middleware', 'Cache the product catalog for 60 s', 'Drop the legacy billing client', 'Speed up the test suite with sharding',
];
const PR_OF = (branch: string) => (branch === DEFAULT_BRANCH ? null : 1800 + (Array.from(branch).reduce((a, c) => a * 31 + c.charCodeAt(0), 7) % 600));

/* ── the generated runs ───────────────────────────────────────────────────── */

type Job = {
  id: number; run_id: number; repo: string; workflow: string; name: string; label: string; t: JobT;
  created: number; started: number | null; completed: number | null; conclusion: 'success' | 'failure' | 'cancelled';
  boot: number; pickup: number; teardown: number; sandbox_id: string; runner_name: string; seed: number;
};
type Run = {
  id: number; repo: string; workflow: string; file: string; run_number: number; event: string; title: string; actor: string;
  branch: string; sha: string; pr: number | null; created: number; jobs: Job[];
};

const SLOT = 10 * MIN;
const HISTORY_DAYS = 75;
const ID0 = 19_000_000_000;
/** Runs an hour of the week gets, against the week's mean: office hours (UTC) busy, nights and weekends quiet. */
function shape(t: number) {
  const d = new Date(t), h = d.getUTCHours(), dow = d.getUTCDay();
  const base = h >= 8 && h < 19 ? 1.8 : h >= 19 && h < 24 ? 0.6 : 0.15;
  return (dow === 0 || dow === 6 ? 0.3 : 1) * base / 0.855;
}
const sandboxOf = (seed: number) => { const r = rng(seed ^ 0x5bd1e995); return `sbx_${hex(r, 20)}`; };
const runnerOf = (seed: number) => { const r = rng(seed ^ 0x2c1b3c6d); return `platinum-${hex(r, 12)}`; };

function makeJob(run: { id: number; repo: string; workflow: string; created: number }, t: JobT, k: number, r: () => number, cancelAt: number | null): Job {
  const id = 50_000_000_000 + (run.id - ID0) * 8 + k;
  const created = run.created + 800 + Math.floor(r() * 2500);
  const boot = 1800 + Math.floor(r() * 2600), pickup = 700 + Math.floor(r() * 900);
  const slowQueue = r() < 0.04 ? 12_000 + Math.floor(r() * 30_000) : 0;
  const started = created + 300 + boot + pickup + slowQueue;
  let secs = t.secs * (0.82 + r() * 0.4) * (r() < 0.05 ? 1.7 : 1);
  let conclusion: Job['conclusion'] = 'success';
  if (cancelAt != null) { conclusion = 'cancelled'; secs = Math.max(4, (cancelAt - started) / 1000); }
  else if (r() < t.fail) { conclusion = 'failure'; secs *= 0.45 + r() * 0.5; }
  const seed = id % 2_147_483_647;
  return {
    id, run_id: run.id, repo: run.repo, workflow: run.workflow, name: t.name, label: t.label, t, created, started,
    completed: started + Math.round(secs * 1000), conclusion, boot, pickup, teardown: 1500 + Math.floor(r() * 2500),
    sandbox_id: sandboxOf(seed), runner_name: runnerOf(seed), seed,
  };
}

function makeRun(id: number, created: number, r: () => number): Run {
  const total = WORKFLOWS.reduce((a, w) => a + w.weight, 0);
  let x = r() * total, wf = WORKFLOWS[0];
  for (const w of WORKFLOWS) { x -= w.weight; if (x <= 0) { wf = w; break; } }
  const onMain = wf.mainOnly ? true : wf.prOnly ? false : r() < 0.4;
  const branch = onMain ? DEFAULT_BRANCH : pick(BRANCHES[wf.repo], Math.floor(r() * 97));
  const bot = branch.startsWith('renovate/') ? 'renovate[bot]' : branch.startsWith('dependabot/') ? 'dependabot[bot]' : null;
  const actor = bot || pick(ACTORS.slice(0, 6), Math.floor(r() * 61));
  const title = branch.startsWith('renovate/') ? 'Bump next from 16.0.2 to 16.0.3' : pick(TITLES, Math.floor(r() * 113));
  const sha = hex(r, 40);
  const run = { id, repo: wf.repo, workflow: wf.workflow, created };
  // A pull request's run cancelled by a newer push (concurrency: cancel-in-progress) now and then.
  const cancelAt = !onMain && r() < 0.05 ? created + 20_000 + Math.floor(r() * 60_000) : null;
  const jobs = wf.jobs.map((t, k) => makeJob(run, t, k, r, cancelAt));
  return {
    ...run, file: wf.file, run_number: 2000 + Math.floor((id - ID0) / 3), event: onMain ? 'push' : 'pull_request',
    title, actor, branch, sha, pr: PR_OF(branch), jobs,
  };
}

/** Runs pinned to the current minute: always a few running and queued. [queue s, duration s] per job; no duration = queued. */
type LiveJob = [string, number, number | null, Job['conclusion']?];
const LIVE: Array<{ id: number; wf: [string, string]; branch: string; actor: string; title: string; ago: number; jobs: LiveJob[] }> = [
  { id: ID0 - 1, wf: ['acme/web', 'CI'], branch: 'feat/checkout-v2', actor: 'grace-h', title: 'Checkout v2: validate the address step before payment', ago: 150,
    jobs: [['lint', 4, 66], ['typecheck', 5, 98], ['test', 5, 370], ['build', 6, 290]] },
  { id: ID0 - 2, wf: ['acme/api', 'CI'], branch: 'feat/webhook-retries', actor: 'linus-t', title: 'Retry webhooks with exponential backoff', ago: 265,
    jobs: [['lint', 3, 44], ['test', 4, 210], ['integration', 4, 395]] },
  { id: ID0 - 3, wf: ['acme-labs/ml-pipeline', 'CI'], branch: 'feat/eval-harness', actor: 'margaret-h', title: 'Eval harness: add the regression suite', ago: 720,
    jobs: [['pytest', 5, 290], ['pytest (arm64)', 0, null]] },
  { id: ID0 - 4, wf: ['acme/web', 'E2E'], branch: 'fix/flaky-cart-e2e', actor: 'ada-l', title: 'Stabilise the cart E2E test', ago: 20,
    jobs: [['playwright (1/2)', 0, null], ['playwright (2/2)', 0, null]] },
];

function liveRuns(anchor: number): Run[] {
  return LIVE.map((l) => {
    const wf = WORKFLOWS.find((w) => w.repo === l.wf[0] && w.workflow === l.wf[1])!;
    const created = anchor - l.ago * 1000, r = rng(l.id % 100_000);
    const jobs = l.jobs.map(([name, q, secs, c], k): Job => {
      const t = name === ARM_JOB.name ? ARM_JOB : wf.jobs.find((j) => j.name === name)!;
      const id = 50_000_000_000 - 100 + (ID0 - l.id) * 8 + k, seed = id % 2_147_483_647;
      const jc = created + 900 + k * 300, started = secs == null ? null : jc + q * 1000;
      return {
        id, run_id: l.id, repo: wf.repo, workflow: wf.workflow, name, label: t.label, t, created: jc, started,
        completed: started == null || secs == null ? null : started + secs * 1000, conclusion: c || 'success',
        // A queued job's VM is still booting: its machine comes up after the pinned minute ends.
        boot: secs == null ? 90_000 : Math.max(1500, q * 1000 - 1400), pickup: 1100, teardown: 2200, sandbox_id: sandboxOf(seed), runner_name: runnerOf(seed), seed,
      };
    });
    return { id: l.id, repo: wf.repo, workflow: wf.workflow, file: wf.file, run_number: 9000 - (ID0 - l.id), event: 'pull_request', title: l.title,
      actor: l.actor, branch: l.branch, sha: hex(r, 40), pr: PR_OF(l.branch), created, jobs };
  });
}

let memo: { key: string; runs: Run[] } | null = null;
/** Every run of the history, newest first, and the pinned live ones. */
function universe(count: number, now: number): Run[] {
  const perDay = Math.max(10, Math.min(80, count * 5));
  const anchor = Math.floor(now / MIN) * MIN;
  const key = `${perDay}:${anchor}`;
  if (memo?.key === key) return memo.runs;
  const runs: Run[] = [];
  const k0 = Math.floor((now - HISTORY_DAYS * DAY) / SLOT), k1 = Math.floor(now / SLOT);
  for (let k = k0; k <= k1; k++) {
    const r = rng(k * 7919 + 13);
    const lambda = (perDay / 144) * shape(k * SLOT);
    const n = Math.floor(lambda) + (r() < lambda % 1 ? 1 : 0);
    for (let j = 0; j < Math.min(n, 8); j++) {
      const created = k * SLOT + Math.floor(r() * SLOT);
      if (created > now) continue;
      runs.push(makeRun(ID0 + (k - 2_900_000) * 8 + j, created, r));
    }
  }
  runs.push(...liveRuns(anchor));
  runs.sort((a, b) => b.created - a.created || b.id - a.id);
  memo = { key, runs };
  return runs;
}
const jobsOf = (runs: Run[]) => runs.flatMap((r) => r.jobs);

/* ── state at a moment (history.ts stateOf) ───────────────────────────────── */

type State = 'ok' | 'fail' | 'cancelled' | 'running' | 'queued';
function jobState(j: Job, now: number): State {
  if (j.started == null || j.started > now) return 'queued';
  if (j.completed == null || j.completed > now) return 'running';
  return j.conclusion === 'success' ? 'ok' : j.conclusion === 'cancelled' ? 'cancelled' : 'fail';
}
const statusOf = (s: State) => (s === 'queued' ? 'queued' : s === 'running' ? 'in_progress' : 'completed');
const conclusionOf = (j: Job, s: State) => (statusOf(s) === 'completed' ? j.conclusion : null);
function runState(r: Run, now: number): State {
  const st = r.jobs.map((j) => jobState(j, now));
  if (st.every((s) => s === 'queued')) return 'queued';
  if (st.some((s) => s === 'running' || s === 'queued')) return 'running';
  return st.includes('fail') ? 'fail' : st.includes('cancelled') ? 'cancelled' : 'ok';
}
const runCompleted = (r: Run, now: number) => (['ok', 'fail', 'cancelled'].includes(runState(r, now)) ? Math.max(...r.jobs.map((j) => j.completed!)) : null);
const jobQueue = (j: Job, now: number) => (j.started != null && j.started <= now ? j.started - j.created : now - j.created);
const jobDur = (j: Job, now: number) => (j.started != null && j.started <= now ? Math.min(j.completed ?? now, now) - j.started : null);
const runDur = (r: Run, now: number) => (runCompleted(r, now) ?? now) - r.created;
/** A job a runner took (history.ts PICKED_UP). */
const pickedUp = (j: Job, now: number) => j.started != null && j.started <= now;
const finished = (j: Job, now: number) => j.started != null && j.completed != null && j.completed <= now;
const ghRun = (r: { repo: string; id: number }) => `https://github.com/${r.repo}/actions/runs/${r.id}`;
const ghJob = (j: Job) => `https://github.com/${j.repo}/actions/runs/${j.run_id}/job/${j.id}`;

/* ── run history: filters (history.ts parseFilters) ───────────────────────── */

const RANGES: Record<string, number> = { '1h': HR, '2h': 2 * HR, '4h': 4 * HR, '12h': 12 * HR, '1d': DAY, '2d': 2 * DAY, '7d': 7 * DAY };
const DIMS = ['repo', 'workflow', 'branch', 'actor', 'label'] as const;
type Dim = (typeof DIMS)[number];
type Filters = { view: 'jobs' | 'workflows'; from: number; to: number; dims: Record<Dim, string[]>; status: State[]; q: string; limit: number; cursor: string | null; y: 'duration' | 'queue' };

function parseFilters(p: URLSearchParams, now: number): Filters {
  const list = (k: string) => [...new Set(p.getAll(k).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean))];
  const time = (s: string | null) => { if (!s) return null; const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s); return Number.isFinite(n) ? n : null; };
  let to = time(p.get('to')), from = time(p.get('from'));
  if (from == null || to == null) { to = to ?? now; from = from ?? to - (RANGES[p.get('range') ?? '1d'] ?? DAY); }
  if (to <= from) to = from + MIN;
  if (to - from > 31 * DAY) from = to - 31 * DAY;
  return {
    view: p.get('view') === 'jobs' ? 'jobs' : 'workflows', from, to,
    dims: Object.fromEntries(DIMS.map((d) => [d, list(d)])) as Record<Dim, string[]>,
    status: list('status').filter((s): s is State => ['ok', 'fail', 'cancelled', 'running', 'queued'].includes(s)),
    q: (p.get('q') ?? '').trim().toLowerCase(), limit: Math.max(1, Math.min(200, Number(p.get('limit')) || 50)),
    cursor: p.get('cursor'), y: p.get('y') === 'queue' ? 'queue' : 'duration',
  };
}

/** One row of either view, with what the filters look at. */
type Item = { kind: 'job' | 'run'; id: number; run: Run; job: Job | null; created: number; state: State; vals: Record<Dim, string[]> };
function items(f: Filters, runs: Run[], now: number): Item[] {
  if (f.view === 'jobs') {
    return runs.flatMap((r) => r.jobs.map((j): Item => ({
      kind: 'job', id: j.id, run: r, job: j, created: j.created, state: jobState(j, now),
      vals: { repo: [j.repo], workflow: [j.workflow], branch: [r.branch], actor: [r.actor], label: [j.label] },
    }))).sort((a, b) => b.created - a.created || b.id - a.id);
  }
  return runs.map((r): Item => ({
    kind: 'run', id: r.id, run: r, job: null, created: r.created, state: runState(r, now),
    vals: { repo: [r.repo], workflow: [r.workflow], branch: [r.branch], actor: [r.actor], label: [...new Set(r.jobs.map((j) => j.label))] },
  }));
}
function matches(it: Item, f: Filters, o: { omit?: Dim; status?: boolean } = {}) {
  if (it.created < f.from || it.created >= f.to) return false;
  for (const d of DIMS) if (d !== o.omit && f.dims[d].length && !it.vals[d].some((v) => f.dims[d].includes(v))) return false;
  if (o.status !== false && f.status.length && !f.status.includes(it.state)) return false;
  if (f.q) {
    const pr = /^#(\d{1,9})$/.exec(f.q);
    if (pr) return it.run.pr === Number(pr[1]);
    const r = it.run, names = it.job ? [it.job.name] : r.jobs.map((j) => j.name);
    const hay = [r.workflow, r.title, r.branch, r.actor, r.repo, ...names].join('\n').toLowerCase();
    if (!hay.includes(f.q) && !(/^[0-9a-f]{4,40}$/.test(f.q) && r.sha.startsWith(f.q))) return false;
  }
  return true;
}

/** Each workflow's successful-run p50 and p90 over 14 days (history.ts workflowBaselines). */
function baselines(runs: Run[], now: number) {
  const by = new Map<string, number[]>();
  for (const r of runs) {
    if (r.created < now - 14 * DAY || runState(r, now) !== 'ok') continue;
    const k = `${r.repo}\n${r.workflow}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push(runDur(r, now));
  }
  return new Map([...by].map(([k, v]) => [k, { p50: pctl(v, 0.5)!, p90: pctl(v, 0.9)!, n: v.length }]));
}
function labelQueueP90(runs: Run[], now: number) {
  const by = new Map<string, number[]>();
  for (const j of jobsOf(runs)) {
    if (j.created < now - 7 * DAY || !pickedUp(j, now)) continue;
    if (!by.has(j.label)) by.set(j.label, []);
    by.get(j.label)!.push(j.started! - j.created);
  }
  return new Map([...by].map(([k, v]) => [k, pctl(v, 0.9)]));
}

function jobRow(it: Item, now: number, lq: Map<string, number | null>) {
  const j = it.job!, r = it.run, s = it.state, picked = pickedUp(j, now);
  return {
    kind: 'job', id: j.id, run_id: r.id, repo: j.repo, workflow: j.workflow, name: j.name, label: j.label,
    state: s, status: statusOf(s), conclusion: conclusionOf(j, s), html_url: ghJob(j), branch: r.branch, sha: r.sha,
    created_at: iso(j.created), started_at: picked ? iso(j.started) : null, completed_at: statusOf(s) === 'completed' ? iso(j.completed) : null,
    queue_ms: jobQueue(j, now), duration_ms: jobDur(j, now), sandbox_id: picked || (s === 'queued' && !parseLabel(j.label)?.arm) ? j.sandbox_id : null,
    actor: r.actor, avatar: null, title: r.title, pr: r.pr,
    label_queue_p90_ms: lq.get(j.label) ?? null, waiting: s === 'queued' ? waits(j.label).short : null,
  };
}
function runRow(it: Item, now: number, base: Map<string, { p50: number; p90: number; n: number }>) {
  const r = it.run, s = it.state, b = base.get(`${r.repo}\n${r.workflow}`);
  const failed = r.jobs.filter((j) => jobState(j, now) === 'fail').sort((a, z) => a.completed! - z.completed!)[0];
  const queued = r.jobs.filter((j) => jobState(j, now) === 'queued').sort((a, z) => a.created - z.created)[0];
  return {
    kind: 'run', id: r.id, run_id: r.id, repo: r.repo, workflow: r.workflow, run_number: r.run_number, attempt: 1, event: r.event,
    title: r.title, actor: r.actor, avatar: null, branch: r.branch, sha: r.sha, pr: r.pr, state: s, html_url: ghRun(r),
    created_at: iso(r.created), completed_at: iso(runCompleted(r, now)), duration_ms: runDur(r, now),
    failed_job: s === 'fail' ? failed?.name ?? null : null,
    waiting: s === 'queued' ? (queued ? waits(queued.label).short : NEXT.short) : null,
    workflow_p50_ms: b?.p50 ?? null, workflow_p90_ms: b?.p90 ?? null, workflow_runs_14d: b?.n ?? 0,
  };
}

/** GET /runs: newest first. The first page names a cursor when there is more; the page after it is the last. */
function listRuns(url: URL, runs: Run[], now: number) {
  const f = parseFilters(url.searchParams, now);
  const all = items(f, runs, now).filter((it) => matches(it, f));
  const offset = f.cursor ? f.limit : 0;
  const page = all.slice(offset, offset + f.limit);
  const lq = f.view === 'jobs' ? labelQueueP90(runs, now) : new Map();
  const base = f.view === 'workflows' ? baselines(runs, now) : new Map();
  const filtered = !!f.q || f.status.length > 0 || DIMS.some((d) => f.dims[d].length);
  return {
    view: f.view, coverage: 1,
    rows: page.map((it) => (it.kind === 'job' ? jobRow(it, now, lq) : runRow(it, now, base))),
    next: !f.cursor && all.length > f.limit ? 'devtools-page-2' : null,
    empty: page.length || f.cursor ? null : filtered ? 'filters' : 'range',
  };
}

/** GET /runs/summary: counts by state (every filter but status), percentiles and the chart's points (every filter). */
function runsSummary(url: URL, runs: Run[], now: number) {
  const f = parseFilters(url.searchParams, now);
  const its = items(f, runs, now);
  const counts: Record<State, number> = { ok: 0, fail: 0, cancelled: 0, running: 0, queued: 0 };
  for (const it of its) if (matches(it, f, { status: false })) counts[it.state]++;
  const sel = its.filter((it) => matches(it, f));
  const jobs = f.view === 'jobs';
  const dur = (it: Item) => (jobs ? jobDur(it.job!, now) ?? 0 : runDur(it.run, now));
  const queue = (it: Item) => (it.job ? jobQueue(it.job, now) : 0);
  const done = sel.filter((it) => ['ok', 'fail', 'cancelled'].includes(it.state));
  const queueY = f.y === 'queue' && jobs;
  const plotted = sel.filter((it) => it.state !== 'queued');
  const dict = { names: [] as string[], branches: [] as string[], titles: [] as string[] };
  const idx = (list: string[], v: string | null) => { if (v == null) return -1; let i = list.indexOf(v); if (i < 0) { i = list.length; list.push(v); } return i; };
  const points = plotted.map((it) => [it.created, Math.max(0, queueY ? queue(it) : dur(it)), it.state, it.id, it.run.id,
    idx(dict.names, jobs ? `${it.job!.workflow} › ${it.job!.name}` : it.run.workflow), idx(dict.branches, it.run.branch), idx(dict.titles, it.run.title.slice(0, 120))])
    .sort((a, b) => (a[0] as number) - (b[0] as number));
  const byReason = new Map<string, number>();
  for (const it of its) {
    if (it.state !== 'queued' || !matches(it, f, { status: false })) continue;
    const q = it.job ?? it.run.jobs.find((j) => jobState(j, now) === 'queued');
    const why = q ? waits(q.label).short : NEXT.short;
    byReason.set(why, (byReason.get(why) ?? 0) + 1);
  }
  return {
    view: f.view, coverage: 1, from: iso(f.from), to: iso(f.to), counts,
    p50_ms: pctl(done.map(dur), 0.5), p90_ms: pctl(done.map(dur), 0.9),
    p99_ms: pctl(queueY ? sel.filter((it) => pickedUp(it.job!, now)).map(queue) : done.map(dur), 0.99),
    queue_p50_ms: jobs ? pctl(sel.filter((it) => pickedUp(it.job!, now)).map(queue), 0.5) : null,
    total: points.length, sampled: false, points, dict,
    waiting: [...byReason].sort((a, b) => b[1] - a[1]).map(([reason, n]) => ({ reason, n })),
  };
}

/** GET /runs/facets: each filter's top values with counts, under the other filters. */
function runsFacets(url: URL, runs: Run[], now: number) {
  const f = parseFilters(url.searchParams, now);
  const its = items(f, runs, now);
  const out: Record<string, unknown> = { view: f.view };
  for (const d of DIMS) {
    const n = new Map<string, number>();
    for (const it of its) if (matches(it, f, { omit: d })) for (const v of it.vals[d]) n.set(v, (n.get(v) ?? 0) + 1);
    out[d] = [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 50).map(([value, c]) => ({ value, n: c }));
  }
  return out;
}

/** GET /runs/:id: the run and its jobs (failed, running, queued, then by start), each with its machine, VM and timeline. */
function runDetail(id: number, runs: Run[], now: number) {
  const r = runs.find((x) => x.id === id);
  if (!r) return undefined;
  const order: Record<State, number> = { fail: 0, running: 1, queued: 2, ok: 3, cancelled: 3 };
  const jobs = r.jobs.map((j) => {
    const s = jobState(j, now), picked = pickedUp(j, now), arm = !!parseLabel(j.label)?.arm;
    const vmCreated = arm ? null : j.created + 300, vmReady = vmCreated == null ? null : vmCreated + j.boot;
    const timeline: Array<{ key: string; ms: number }> = [];
    const add = (key: string, v: number | null) => { if (v != null && v > 0) timeline.push({ key, ms: Math.round(v) }); };
    if (vmCreated != null) {
      add('queue', vmCreated - j.created);
      add('boot', vmReady! <= now ? j.boot : now - vmCreated);
      if (picked) add('pickup', j.started! - vmReady!);
    } else add('queue', now - j.created);
    if (picked) add('run', Math.min(j.completed ?? now, now) - j.started!);
    if (s !== 'running' && s !== 'queued' && j.completed! + j.teardown <= now) add('teardown', j.teardown);
    const vmState = arm ? null : s === 'queued' ? (vmReady! <= now ? 'idle' : 'booting') : s === 'running' ? 'busy' : j.completed! + j.teardown <= now ? 'done' : 'reaping';
    return {
      id: j.id, name: j.name, workflow: j.workflow, label: j.label, state: s, status: statusOf(s), conclusion: conclusionOf(j, s),
      html_url: ghJob(j), created_at: iso(j.created), started_at: picked ? iso(j.started) : null, completed_at: statusOf(s) === 'completed' ? iso(j.completed) : null,
      queue_ms: jobQueue(j, now), duration_ms: jobDur(j, now), machine: machineOf(j.label),
      sandbox_id: arm ? null : j.sandbox_id, runner_name: picked ? j.runner_name : null, vm_state: vmState,
      waiting: s === 'queued' ? waits(j.label).long : null, timeline,
    };
  }).sort((a, z) => order[a.state] - order[z.state] || Date.parse(a.started_at ?? a.created_at!) - Date.parse(z.started_at ?? z.created_at!));
  const s = runState(r, now);
  return {
    run: {
      id: r.id, repo: r.repo, workflow: r.workflow, run_number: r.run_number, attempt: 1, event: r.event, title: r.title, actor: r.actor,
      avatar: null, branch: r.branch, sha: r.sha, pr: r.pr, state: s, html_url: ghRun(r), created_at: iso(r.created),
      completed_at: iso(runCompleted(r, now)), duration_ms: runDur(r, now),
    },
    repo: r.repo, workflow: r.workflow, branch: r.branch, sha: r.sha, html_url: ghRun(r), jobs,
  };
}

/* ── one job's log (logs.ts), GitHub's plain-text format ──────────────────── */

const FAILURES: Record<string, string[]> = {
  test: [
    ' FAIL  src/cart/cart.test.ts > Cart > applies the discount code once',
    'AssertionError: expected 89.1 to be 99 // Object.is equality',
    '    at src/cart/cart.test.ts:142:31',
    ' Test Files  1 failed | 211 passed (212)',
    '      Tests  1 failed | 1843 passed | 4 skipped (1848)',
  ],
  playwright: [
    '  1) [chromium] › checkout/address.spec.ts:58:5 › address step › rejects an empty postcode ──────────',
    '    Error: Timed out 5000ms waiting for expect(locator).toBeVisible()',
    "    Locator: getByRole('alert').filter({ hasText: 'Enter a postcode' })",
    '  1 failed',
    '    [chromium] › checkout/address.spec.ts:58:5 › address step › rejects an empty postcode',
    '  96 passed (5.9m)',
  ],
  go: [
    '--- FAIL: TestWebhookRetry/gives_up_after_5_attempts (0.42s)',
    '    retry_test.go:88: attempts = 6, want 5',
    'FAIL\tgithub.com/acme/api/internal/webhooks\t1.284s',
    'ok  \tgithub.com/acme/api/internal/orders\t3.902s',
  ],
  default: ['Error: the command exited with a non-zero status'],
};
function jobLogText(j: Job, run: Run, now: number) {
  const r = rng(j.seed);
  const s = jobState(j, now);
  const end = Math.min(j.completed ?? now, now);
  const cmds = j.t.cmds.length ? j.t.cmds : ['actions/checkout@v4', 'make test'];
  let t = j.started ?? j.created;
  const lines: string[] = [];
  const at = () => new Date(t).toISOString().replace('Z', '0000Z');
  const out = (s2: string) => { lines.push(`${at()} ${s2}`); t += 40 + Math.floor(r() * 400); };
  const l = parseLabel(j.label);
  out('Current runner version: \'2.329.0\'');
  out(`Runner name: '${j.runner_name}'`);
  out('Runner group name: \'Default\'');
  out(`Machine name: '${j.runner_name}'`);
  out('##[group]Operating System');
  out('Ubuntu'); out(`${l?.os.slice(7) ?? '24.04'}.1`); out('LTS');
  out('##[endgroup]');
  out('##[group]Runner Image');
  out(`Image: platinum-ubuntu-${(l?.os.slice(7) ?? '24.04').replace('.', '')}`); out('Version: 20261118.4');
  out('##[endgroup]');
  out('##[group]GITHUB_TOKEN Permissions');
  out('Contents: read'); out('Metadata: read');
  out('##[endgroup]');
  out('Secret source: Actions');
  out('Prepare workflow directory');
  out('Prepare all required actions');
  out('Getting action download info');
  for (const c of cmds.filter((c) => /^[\w-]+\/[\w-]+@v\d/.test(c))) out(`Download action repository '${c}' (SHA:${hex(r, 40)})`);
  out(`Complete job name: ${j.name}`);
  const steps = cmds.length;
  const slice = Math.max(1000, (end - t) / Math.max(1, steps + 1));
  const failing = s === 'fail' ? steps - 1 : -1;
  cmds.forEach((c, i) => {
    const action = /^[\w-]+\/[\w-]+@v\d/.test(c);
    out(`##[group]Run ${c}`);
    if (action) out('with:'); else { out(c); out('shell: /usr/bin/bash -e {0}'); }
    out('##[endgroup]');
    const stop = t + slice * (0.6 + r() * 0.8);
    if (c.startsWith('actions/checkout')) {
      out('Syncing repository: ' + j.repo);
      out('[command]/usr/bin/git version'); out('git version 2.51.0');
      out(`[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --depth=1 origin ${run.sha}`);
      out(`HEAD is now at ${run.sha.slice(0, 7)} ${run.title}`);
    } else if (c.includes('setup-node')) {
      out('Found in cache @ /opt/hostedtoolcache/node/22.21.0/x64'); out('Environment details'); out('  node: v22.21.0'); out('  npm: 10.9.4');
    } else if (c.includes('install')) {
      out('Lockfile is up to date, resolution step is skipped'); out('Progress: resolved 1287, reused 1287, downloaded 0, added 1287, done');
      out('##[warning]The `pnpm.overrides` field in package.json is deprecated: move it to pnpm-workspace.yaml');
      out(`Done in ${(3 + r() * 6).toFixed(1)}s using pnpm v10.20.0`);
    } else if (i === failing) {
      const key = j.name.startsWith('playwright') ? 'playwright' : j.repo === 'acme/api' ? 'go' : j.name === 'test' ? 'test' : 'default';
      for (let n = 0; n < 18; n++) out(`  ✓ ${pick(['renders the price', 'handles an empty cart', 'keeps the session', 'retries on 503', 'formats the date'], n)} (${Math.floor(r() * 90) + 3} ms)`);
      for (const f of FAILURES[key]) out(f);
      out('##[error]Process completed with exit code 1.');
    } else {
      const n = 6 + Math.floor(r() * 10);
      for (let k = 0; k < n && t < stop; k++) out(pick([`${c.split(' ')[0]}: step ${k + 1}/${n}`, '  ✓ ok', `  compiled ${Math.floor(r() * 400) + 20} modules`, `  ${Math.floor(r() * 99)}% done`], k));
    }
    t = Math.max(t, stop);
  });
  out('Post job cleanup.');
  out('[command]/usr/bin/git version'); out('git version 2.51.0');
  out('Cleaning up orphan processes');
  return lines.join('\n') + '\n';
}
function jobLog(j: Job, run: Run, now: number) {
  const text = jobLogText(j, run, now), s = jobState(j, now);
  return {
    job_id: j.id, run_id: j.run_id, repo: j.repo, name: j.name, conclusion: conclusionOf(j, s), html_url: ghJob(j),
    completed_at: statusOf(s) === 'completed' ? iso(j.completed) : null, bytes: text.length, truncated: false, fetched_at: iso(now), text,
  };
}

/* ── resources and rightsize (rightsize.ts) ───────────────────────────────── */

const SAMPLE_MS = 30_000;
/** One job's peaks: its template's, with a little run-to-run spread. */
function peaksOf(j: Job) {
  const r = rng(j.seed ^ 0x9e3779b9);
  const vcpu = parseLabel(j.label)?.vcpu ?? 2;
  return { cpu: Math.min(vcpu, j.t.peak * (0.86 + r() * 0.14)), mem: j.t.mem * GiB * (0.82 + r() * 0.18) };
}
function hint(label: string, peakCpu: number | null, p95Cpu: number | null, peakMem: number | null, samples: number) {
  const l = parseLabel(label);
  const vcpu = l?.vcpu ?? 0, ramBytes = l?.ramBytes ?? 0;
  const base = { vcpu, ram_bytes: ramBytes, guest_vcpu: vcpu };
  const withV = (v: number) => label.replace(/-(\d+)vcpu-/, `-${v}vcpu-`);
  if (!l) return { ...base, kind: 'unknown', message: `Not a runner label: ${label}`, suggest: null };
  if (peakCpu == null || peakMem == null || samples < 4) return { ...base, kind: 'unknown', message: 'Not enough samples to size this job yet.', suggest: null };
  const f = (x: number) => (x >= 10 ? x.toFixed(0) : x.toFixed(1));
  const used = `Peaked at ${f(peakCpu)} of ${vcpu} vCPU and ${f(peakMem / GiB)} of ${ramBytes / GiB} GB`;
  const cpuBound = (p95Cpu ?? peakCpu) >= vcpu * 0.85, memBound = peakMem >= ramBytes * 0.9;
  const bigger = VCPUS.find((v) => v > vcpu);
  if ((cpuBound || memBound) && bigger) {
    return { ...base, kind: 'upsize', suggest: withV(bigger), message: `${used}: ${memBound ? 'memory is nearly full' : 'CPU-bound'}. Try ${withV(bigger)}.` };
  }
  const fit = VCPUS.find((v) => v >= peakCpu * 1.25 && v * 4 * GiB >= peakMem * 1.25) ?? 32;
  if (fit < vcpu) return { ...base, kind: 'downsize', suggest: withV(fit), message: `${used}: try ${withV(fit)} (about ${Math.round((1 - fit / vcpu) * 100)}% cheaper per minute).` };
  return { ...base, kind: 'ok', suggest: null, message: `${used}: the size fits.` };
}

/** The job's samples, every 30 s while it ran: CPU around its average with spikes to its peak, memory and disk climbing. */
function samples(j: Job, now: number) {
  if (!pickedUp(j, now)) return [];
  const r = rng(j.seed ^ 0x85ebca6b), pk = peaksOf(j);
  const end = Math.min(j.completed ?? now, now), out: Array<{ t: number; cpu: number; mem: number; disk: number }> = [];
  const n = Math.floor((end - j.started!) / SAMPLE_MS);
  const disk0 = 11.4 * GiB, diskGrow = (1.5 + r() * 4) * GiB;
  for (let i = 0; i <= n; i++) {
    const f = n ? i / n : 1, warm = Math.min(1, (i + 1) / 3);
    const cpu = Math.min(pk.cpu, Math.max(0.05, j.t.cpu * warm * (0.8 + r() * 0.35) + (r() < 0.12 ? pk.cpu * 0.3 : 0)));
    out.push({ t: j.started! + 12_000 + i * SAMPLE_MS, cpu: Math.round(cpu * 100) / 100, mem: Math.round(pk.mem * (0.35 + 0.65 * Math.sqrt(f)) * (0.94 + r() * 0.06)), disk: Math.round(disk0 + diskGrow * f) });
  }
  if (out.length > 2) { const k = 1 + Math.floor(r() * (out.length - 2)); out[k].cpu = Math.round(pk.cpu * 100) / 100; }
  return out;
}

function jobResources(j: Job, now: number) {
  const s = jobState(j, now), points = samples(j, now), l = parseLabel(j.label);
  const peakCpu = points.length ? Math.max(...points.map((p) => p.cpu)) : null;
  const peakMem = points.length ? Math.max(...points.map((p) => p.mem)) : null;
  return {
    job: {
      id: j.id, run_id: j.run_id, name: j.name, repo: j.repo, workflow: j.workflow, label: j.label, status: statusOf(s),
      conclusion: conclusionOf(j, s), sandbox_id: j.sandbox_id, started_at: pickedUp(j, now) ? iso(j.started) : null,
      completed_at: statusOf(s) === 'completed' ? iso(j.completed) : null, html_url: ghJob(j),
    },
    vm: l ? { vcpu: l.vcpu, guest_vcpu: l.vcpu, ram_bytes: l.ramBytes, sample_ms: SAMPLE_MS, peak_cpu: peakCpu, peak_mem_bytes: peakMem } : null,
    points,
    hint: hint(j.label, peakCpu, pctl(points.map((p) => p.cpu), 0.95), peakMem, points.length),
  };
}

function rightsize(url: URL, runs: Run[], now: number) {
  const days = Math.min(14, Math.max(1, Math.floor(Number(url.searchParams.get('days') ?? 14)) || 14));
  const since = now - days * DAY;
  const groups = new Map<string, Job[]>();
  for (const j of jobsOf(runs)) {
    if (j.created < since || !pickedUp(j, now) || parseLabel(j.label)?.arm) continue;
    const k = `${j.repo}\0${j.workflow}\0${j.name}\0${j.label}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(j);
  }
  const out = [...groups.values()].map((js) => {
    js.sort((a, b) => b.created - a.created);
    const g = js[0], peaks = js.map(peaksOf);
    const nSamples = js.reduce((a, j) => a + Math.max(1, Math.floor((Math.min(j.completed!, now) - j.started!) / SAMPLE_MS) + 1), 0);
    const peakCpu = Math.max(...peaks.map((p) => p.cpu)), p95 = pctl(peaks.map((p) => p.cpu), 0.95), peakMem = Math.max(...peaks.map((p) => p.mem));
    const h = hint(g.label, peakCpu, p95, peakMem, nSamples);
    const done = js.filter((j) => finished(j, now));
    const minutes = done.length ? done.reduce((a, j) => a + Math.ceil((j.completed! - j.started!) / 1000) / 60, 0) / done.length : null;
    const from = parseLabel(g.label)!.vcpu, to = h.suggest ? parseLabel(h.suggest)?.vcpu : undefined;
    const monthly = to && minutes != null ? done.length * (30 / days) * minutes * (perMinute(to) - perMinute(from)) : null;
    return {
      repo: g.repo, workflow: g.workflow, name: g.name, label: g.label, runs: js.length,
      peak_cpu: Math.round(peakCpu * 100) / 100, p95_cpu: p95 == null ? null : Math.round(p95 * 100) / 100, peak_mem_bytes: Math.round(peakMem),
      last_at: iso(g.created), latest_job_id: g.id, minutes_per_run: minutes == null ? null : round2(minutes),
      monthly_usd: monthly == null ? null : round2(monthly), hint: h,
    };
  }).sort((a, b) => Date.parse(b.last_at!) - Date.parse(a.last_at!));
  return { days, sample_ms: SAMPLE_MS, groups: out };
}

/* ── performance, usage, overview (insights.ts) ───────────────────────────── */

const PERF: Record<string, { ms: number; bucket: number }> = { '1d': { ms: DAY, bucket: HR }, '7d': { ms: 7 * DAY, bucket: DAY }, '30d': { ms: 30 * DAY, bucket: DAY } };
function performance(url: URL, runs: Run[], now: number) {
  const range = PERF[url.searchParams.get('range') ?? '7d'] ? url.searchParams.get('range') ?? '7d' : '7d';
  const { ms, bucket } = PERF[range], start = now - ms, prev = start - ms, n = Math.round(ms / bucket);
  type R = { t0: number; ms: number | null; done: boolean; failed: boolean; cancelled: boolean; repo: string; workflow: string };
  const rs: R[] = runs.filter((r) => r.created >= prev && r.created < now).map((r) => {
    const st = r.jobs.map((j) => jobState(j, now)), done = st.every((s) => s === 'ok' || s === 'fail' || s === 'cancelled');
    return { t0: Math.min(...r.jobs.map((j) => j.created)), ms: done ? Math.max(...r.jobs.map((j) => j.completed!)) - Math.min(...r.jobs.map((j) => j.created)) : null,
      done, failed: st.includes('fail'), cancelled: st.includes('cancelled'), repo: r.repo, workflow: r.workflow };
  });
  const js = jobsOf(runs).filter((j) => j.created >= prev && j.created < now && pickedUp(j, now));
  const ok = (r: R) => r.done && !r.failed && !r.cancelled;
  const totals = (cur: boolean) => {
    const sel = rs.filter((r) => (r.t0 >= start) === cur), q = js.filter((j) => (j.created >= start) === cur).map((j) => j.started! - j.created);
    return {
      runs: sel.length, ok: sel.filter(ok).length, failed: sel.filter((r) => r.failed).length, cancelled: sel.filter((r) => r.cancelled && !r.failed).length,
      duration_p50_ms: pctl(sel.filter((r) => r.ms != null).map((r) => r.ms!), 0.5), queue_p50_ms: pctl(q, 0.5), queue_p90_ms: pctl(q, 0.9),
    };
  };
  const buckets = Array.from({ length: n }, (_, i) => {
    const a = start + i * bucket, b = a + bucket;
    const sel = rs.filter((r) => r.t0 >= a && r.t0 < b), d = sel.filter((r) => r.ms != null).map((r) => r.ms!);
    const q = js.filter((j) => j.created >= a && j.created < b).map((j) => j.started! - j.created);
    return {
      t: iso(a), ok: sel.filter(ok).length, failed: sel.filter((r) => r.failed).length, cancelled: sel.filter((r) => r.cancelled && !r.failed).length,
      duration_p50_ms: pctl(d, 0.5), duration_p90_ms: pctl(d, 0.9), queue_p50_ms: pctl(q, 0.5), queue_p90_ms: pctl(q, 0.9),
    };
  });
  const wf = new Map<string, R[]>();
  for (const r of rs) { const k = `${r.repo}\n${r.workflow}`; if (!wf.has(k)) wf.set(k, []); wf.get(k)!.push(r); }
  const workflows = [...wf.values()].map((list) => {
    const cur = list.filter((r) => r.t0 >= start), old = list.filter((r) => r.t0 < start);
    const p50 = pctl(cur.filter((r) => r.ms != null).map((r) => r.ms!), 0.5), prevP50 = pctl(old.filter((r) => r.ms != null).map((r) => r.ms!), 0.5);
    return {
      repo: list[0].repo, workflow: list[0].workflow, runs: cur.length, failed: cur.filter((r) => r.failed).length,
      p50_ms: p50, p95_ms: pctl(cur.filter((r) => r.ms != null).map((r) => r.ms!), 0.95), previous_p50_ms: prevP50,
      change: p50 != null && prevP50 ? (p50 - prevP50) / prevP50 : null,
    };
  }).filter((w) => w.runs > 0 && w.p50_ms != null).sort((a, b) => b.p50_ms! - a.p50_ms!).slice(0, 10);
  return { range, start: iso(start), end: iso(now), bucket_ms: bucket, current: totals(true), previous: totals(false), buckets, workflows };
}

type Spend = { jobs: number; minutes: number; cost_usd: number; hosted_usd: number };
const zero = (): Spend => ({ jobs: 0, minutes: 0, cost_usd: 0, hosted_usd: 0 });
const spendOut = (a: Spend) => ({ jobs: a.jobs, minutes: round2(a.minutes), cost_usd: round2(a.cost_usd), hosted_usd: round2(a.hosted_usd), saved_usd: round2(a.hosted_usd - a.cost_usd) });
function usageWindow(runs: Run[], now: number, start: number, end: number, bucket: number, buckets?: number) {
  const n = buckets ?? Math.round((end - start) / bucket);
  const total = zero(), byB = Array.from({ length: n }, zero);
  const by = { repo: new Map<string, Spend>(), label: new Map<string, Spend>(), workflow: new Map<string, Spend>() };
  const add = (a: Spend, m: number, c: number, hcost: number) => { a.jobs++; a.minutes += m; a.cost_usd += c; a.hosted_usd += hcost; };
  for (const j of jobsOf(runs)) {
    if (j.created < start || j.created >= end || !finished(j, now)) continue;
    const l = parseLabel(j.label);
    if (!l) continue;
    const m = (j.completed! - j.started!) / MIN, c = m * perMinute(l.vcpu), hc = m * HOSTED[l.vcpu];
    add(total, m, c, hc);
    const b = Math.floor((j.created - start) / bucket);
    if (b >= 0 && b < n) add(byB[b], m, c, hc);
    for (const [k, map] of [[j.repo, by.repo], [j.label, by.label], [j.workflow, by.workflow]] as const) {
      if (!map.has(k)) map.set(k, zero());
      add(map.get(k)!, m, c, hc);
    }
  }
  const ranked = (m: Map<string, Spend>, key: string) => [...m].map(([k, v]) => ({ [key]: k, ...spendOut(v) })).sort((a, b) => b.cost_usd - a.cost_usd);
  return {
    start: iso(start), end: iso(end), bucket_ms: bucket, total: spendOut(total),
    buckets: byB.map((v, i) => ({ t: iso(start + i * bucket), ...spendOut(v) })),
    by_repo: [...by.repo].map(([k, v]) => ({ repo: k, repo_id: repoId(k), ...spendOut(v) })).sort((a, b) => b.cost_usd - a.cost_usd),
    by_label: ranked(by.label, 'label'), by_workflow: ranked(by.workflow, 'workflow'),
  };
}
function usage(url: URL, runs: Run[], now: number) {
  const period = url.searchParams.get('period');
  if (period && /^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    const start = Date.parse(`${period}-01T00:00:00Z`), next = new Date(start);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const days = Math.round((next.getTime() - start) / DAY);
    return { period, current: next.getTime() > now, ...usageWindow(runs, now, start, Math.min(next.getTime(), now), DAY, days) };
  }
  const range = PERF[url.searchParams.get('range') ?? '7d'] ? url.searchParams.get('range') ?? '7d' : '7d';
  const { ms, bucket } = PERF[range];
  return { range, ...usageWindow(runs, now, now - ms, now, bucket) };
}
function overview(runs: Run[], now: number) {
  const start = now - DAY;
  const js = jobsOf(runs).filter((j) => j.created >= start && j.created <= now);
  const jobs: Record<State, number> = { ok: 0, fail: 0, cancelled: 0, running: 0, queued: 0 };
  for (const j of js) jobs[jobState(j, now)]++;
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const sel = js.filter((j) => j.created >= start + i * HR && j.created < start + (i + 1) * HR).map((j) => jobState(j, now));
    return { t: iso(start + i * HR), ok: sel.filter((s) => s === 'ok').length, fail: sel.filter((s) => s === 'fail').length, other: sel.filter((s) => s !== 'ok' && s !== 'fail').length };
  });
  const week = usageWindow(runs, now, now - 7 * DAY, now, DAY).total;
  return {
    start: iso(start), end: iso(now), jobs,
    queue_p50_ms: pctl(js.filter((j) => pickedUp(j, now)).map((j) => j.started! - j.created), 0.5),
    boot_p50_ms: pctl(js.filter((j) => !parseLabel(j.label)?.arm).map((j) => j.boot), 0.5), hourly,
    saved_7d: { cost_usd: week.cost_usd, hosted_usd: week.hosted_usd, saved_usd: week.saved_usd },
  };
}

/* ── labels, repositories, VMs, sticky disks ──────────────────────────────── */

function labels(runs: Run[], now: number) {
  const by = new Map<string, { jobs: number; q: number[] }>();
  for (const j of jobsOf(runs)) {
    if (j.created < now - 7 * DAY) continue;
    if (!by.has(j.label)) by.set(j.label, { jobs: 0, q: [] });
    const u = by.get(j.label)!;
    u.jobs++;
    if (pickedUp(j, now)) u.q.push(j.started! - j.created);
  }
  return {
    labels: LABELS.map((label) => {
      const l = parseLabel(label)!, b = breakdown(l.vcpu), u = by.get(label);
      const reason = l.arm ? ARM_WAIT.long : null;
      return {
        label, vcpu: l.vcpu, memory_gb: l.vcpu * 4, disk_gb: freeDisk(l.vcpu), os: l.os, arch: l.arm ? 'arm64' : 'x64',
        price_per_minute_usd: perMinute(l.vcpu), price_breakdown_per_minute_usd: { cpu: r6(b.cpu), memory: r6(b.memory), disk: r6(b.disk) },
        billed_disk_gb: billedDisk(l.vcpu), hosted_price_per_minute_usd: HOSTED[l.vcpu], available: reason == null, unavailable_reason: reason,
        jobs_7d: u?.jobs ?? 0, queue_p50_ms: u ? pctl(u.q, 0.5) : null,
      };
    }),
    billing_note: 'Billed as an ordinary sandbox of this size: per second the runner VM exists, with no minimum and no rounding up. ' +
      'Compute and memory are billed while it runs, so boot and the wait for its job count as well as the job itself. ' +
      'Disk is billed at the VM\'s full size (the free disk shown plus the runner image) until the VM is deleted. ' +
      'Network egress is billed separately at the egress rate. The GitHub-hosted price is the published list price per job minute, for comparison.',
  };
}

function repos(runs: Run[], now: number) {
  const act = new Map<string, { jobs: number; last: number }>();
  for (const j of jobsOf(runs)) {
    if (j.created < now - 7 * DAY) continue;
    const a = act.get(j.repo) ?? { jobs: 0, last: 0 };
    a.jobs++; a.last = Math.max(a.last, j.created);
    act.set(j.repo, a);
  }
  const rows = [...REPOS].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.full_name.localeCompare(b.full_name));
  return { repos: rows.map((r) => ({ ...r, default_branch: DEFAULT_BRANCH, jobs_7d: act.get(r.full_name)?.jobs ?? 0, last_job_at: iso(act.get(r.full_name)?.last || null) })) };
}

function installations() {
  return {
    installations: INSTALLS.map((i) => {
      const rs = REPOS.filter((r) => r.installation_id === i.installation_id);
      return { ...i, suspended_at: null, repos: rs.length, enabled_repos: rs.filter((r) => r.enabled).length };
    }),
  };
}

/** The runner VMs: one per live job (busy, or booting for a queued one), a spare idling, then the latest finished. */
function vms(runs: Run[], now: number) {
  const js = jobsOf(runs).filter((j) => j.created >= now - DAY && j.created <= now && !parseLabel(j.label)?.arm).sort((a, b) => b.created - a.created);
  const view = (j: Job, state: string, reason: string | null, finishedAt: number | null) => {
    const created = j.created + 300, ready = created + j.boot;
    return {
      runner_name: j.runner_name, sandbox_id: j.sandbox_id, repo: j.repo, label: j.label, state,
      job_id: state === 'booting' || state === 'creating' ? null : j.id, reason, spawn_why: `job ${j.id} queued`,
      decided_at: iso(j.created + 120), created_at: iso(created), create_requested_at: iso(created),
      running_at: ready <= now ? iso(ready - 400) : null, ready_at: ready <= now ? iso(ready) : null,
      busy_at: pickedUp(j, now) ? iso(j.started) : null, finished_at: iso(finishedAt), held_at: null, hold_until: null,
    };
  };
  const live: any[] = [], past: any[] = [];
  for (const j of js) {
    const s = jobState(j, now);
    if (s === 'running') live.push(view(j, 'busy', null, null));
    else if (s === 'queued') live.push(view(j, j.created + 300 + j.boot <= now ? 'idle' : 'booting', null, null));
    else if (past.length < 18) {
      const end = j.completed! + j.teardown;
      past.push(view(j, end <= now ? 'done' : 'reaping', s === 'cancelled' ? 'job cancelled' : 'job completed', end <= now ? end : null));
    }
  }
  // A spare a webhook spawned whose job another VM took: idle, waiting for the next one.
  const anchor = Math.floor(now / MIN) * MIN, r = rng(424242);
  live.push({
    runner_name: `platinum-${hex(r, 12)}`, sandbox_id: `sbx_${hex(r, 20)}`, repo: 'acme/api', label: 'platinum-4vcpu-ubuntu-2404', state: 'idle',
    job_id: null, reason: null, spawn_why: 'pool warm: 1 queued', decided_at: iso(anchor - 41_000), created_at: iso(anchor - 40_000),
    create_requested_at: iso(anchor - 40_000), running_at: iso(anchor - 37_500), ready_at: iso(anchor - 37_000), busy_at: null,
    finished_at: null, held_at: null, hold_until: null,
  });
  // One spawn that never came up, among the finished.
  const f = past[3];
  if (f) past.splice(3, 0, { ...f, runner_name: f.runner_name.slice(0, -4) + 'e0f1', sandbox_id: null, state: 'failed', job_id: null,
    reason: 'spawn failed: the runner did not register with GitHub within 120 s', busy_at: null, ready_at: null });
  return { vms: [...live, ...past] };
}

function spawnFailures(now: number) {
  const anchor = Math.floor(now / MIN) * MIN;
  return {
    failures: [
      { id: 'rsf_01JDEV0000000000000000001', failed_at: iso(anchor - 11 * MIN), repo: 'acme-labs/ml-pipeline', label: 'platinum-8vcpu-ubuntu-2404-arm',
        job_id: 50_000_000_000 - 100 + 3 * 8 + 1, sandbox_id: null, attempts: 0, reason: ARM_WAIT.long },
      { id: 'rsf_01JDEV0000000000000000002', failed_at: iso(anchor - 3 * HR - 17 * MIN), repo: 'acme/api', label: 'platinum-16vcpu-ubuntu-2404',
        job_id: 50_000_000_431, sandbox_id: 'sbx_7c1e9a40b2d35f68e0a1', attempts: 3, reason: 'sandbox create failed: no host with 16 vCPU and 64 GB free in eu-west (retried 3 times)' },
      { id: 'rsf_01JDEV0000000000000000003', failed_at: iso(anchor - 9 * HR - 2 * MIN), repo: 'acme/web', label: 'platinum-8vcpu-ubuntu-2404',
        job_id: 50_000_000_377, sandbox_id: 'sbx_2f9d0c61a4e87b35c9d2', attempts: 1, reason: 'the runner did not register with GitHub within 120 s' },
    ],
  };
}

function sticky(runs: Run[], now: number) {
  const builds = jobsOf(runs).filter((j) => j.repo === 'acme/web' && j.workflow === 'CI' && j.name === 'build' && pickedUp(j, now)).sort((a, b) => b.created - a.created);
  const runOf = new Map(runs.map((r) => [r.id, r]));
  const wrote = builds.filter((j) => jobState(j, now) === 'ok' && runOf.get(j.run_id)?.branch === DEFAULT_BRANCH);
  const disks = [
    { id: 'rsd_01JDEVWEBDEFAULT00000001', repo: 'acme/web', key: 'default', volume_id: 'vol_7d2c41e09a', generation: 180 + wrote.length,
      committed_at: iso(wrote[0]?.completed ?? null), last_used_at: iso(builds[0]?.started ?? now - HR), created_at: '2026-09-12T08:15:02.000Z' },
    { id: 'rsd_01JDEVWEBPLAYWRIGHT00002', repo: 'acme/web', key: 'playwright-browsers', volume_id: 'vol_a90e3b77c1', generation: 37,
      committed_at: iso(now - 26 * HR), last_used_at: iso(now - 47 * MIN), created_at: '2026-10-08T13:40:44.000Z' },
  ];
  let current = false;
  const copies = builds.slice(0, 12).map((j, i) => {
    const s = jobState(j, now), main = runOf.get(j.run_id)?.branch === DEFAULT_BRANCH;
    const state = s === 'running' ? 'leased' : s === 'ok' && main && !current ? (current = true, 'current') : 'discarded';
    const reason = state === 'discarded' ? (s === 'fail' ? 'the job failed' : s === 'cancelled' ? 'the job was cancelled' : main ? 'a newer version was committed' : 'not the default branch: kept for this job only') : null;
    return {
      id: `rsl_01JDEV${String(j.id).slice(-10)}${i}`, disk_id: disks[0].id, repo: j.repo, key: 'default', volume_id: `vol_${hex(rng(j.seed), 10)}`,
      runner_name: j.runner_name, sandbox_id: j.sandbox_id, job_id: j.id, conclusion: conclusionOf(j, s), state, reason,
      base_generation: disks[0].generation - 1 - i, created_at: iso(j.created + 300 + j.boot), updated_at: iso(Math.min(j.completed ?? now, now)),
    };
  });
  return { mount_path: '/mnt/sticky', disks, copies };
}

/* ── test analytics (tests/queries.ts) ────────────────────────────────────── */

type Case = { suite: string; name: string; file: string; repo: string; pass: number; flake: number; skip: number; ms: number; runsPerDay: number; quarantined?: number };
const CASES: Case[] = [
  { repo: 'acme/web', suite: 'checkout/address.spec.ts', name: 'address step › rejects an empty postcode', file: 'e2e/checkout/address.spec.ts', pass: 0.86, flake: 0.1, skip: 0, ms: 5400, runsPerDay: 22 },
  { repo: 'acme/web', suite: 'cart/cart.test.ts', name: 'Cart › applies the discount code once', file: 'src/cart/cart.test.ts', pass: 0.9, flake: 0.07, skip: 0, ms: 38, runsPerDay: 30 },
  { repo: 'acme/api', suite: 'github.com/acme/api/internal/webhooks', name: 'TestWebhookRetry/gives_up_after_5_attempts', file: 'internal/webhooks/retry_test.go', pass: 0.88, flake: 0.09, skip: 0, ms: 420, runsPerDay: 26, quarantined: 3 },
  { repo: 'acme/web', suite: 'auth/session.spec.ts', name: 'session › survives a token refresh', file: 'e2e/auth/session.spec.ts', pass: 0.93, flake: 0.06, skip: 0, ms: 8800, runsPerDay: 22 },
  { repo: 'acme-labs/ml-pipeline', suite: 'tests/test_dataloader.py', name: 'test_long_sequences_fit_in_memory', file: 'tests/test_dataloader.py', pass: 0.8, flake: 0.02, skip: 0.05, ms: 41_000, runsPerDay: 6 },
  { repo: 'acme/api', suite: 'github.com/acme/api/internal/orders', name: 'TestListOrders/paginates_past_1000', file: 'internal/orders/list_test.go', pass: 0.95, flake: 0.03, skip: 0, ms: 2900, runsPerDay: 26 },
  { repo: 'acme/web', suite: 'search/search.test.tsx', name: 'Search › debounces the query', file: 'src/search/search.test.tsx', pass: 0.97, flake: 0.025, skip: 0, ms: 260, runsPerDay: 30 },
  { repo: 'acme/web', suite: 'visual/pricing.spec.ts', name: 'pricing page › matches the snapshot', file: 'e2e/visual/pricing.spec.ts', pass: 0.98, flake: 0, skip: 0, ms: 61_000, runsPerDay: 22 },
  { repo: 'acme-labs/ml-pipeline', suite: 'tests/test_train.py', name: 'test_smoke_run_converges', file: 'tests/test_train.py', pass: 0.99, flake: 0, skip: 0, ms: 184_000, runsPerDay: 6 },
  { repo: 'acme/api', suite: 'github.com/acme/api/internal/billing', name: 'TestInvoiceRendering/large_account', file: 'internal/billing/invoice_test.go', pass: 1, flake: 0, skip: 0, ms: 12_400, runsPerDay: 26 },
  { repo: 'acme/web', suite: 'build/bundle.test.ts', name: 'bundle › stays under the size budget', file: 'scripts/bundle.test.ts', pass: 1, flake: 0, skip: 0, ms: 23_500, runsPerDay: 30 },
];
function testsSummary(url: URL, now: number) {
  const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') ?? 14) || 14));
  const since = now - days * DAY;
  const cases = CASES.map((c, i) => {
    const r = rng(9001 + i), n = Math.round(c.runsPerDay * 14) + 30;
    const hist = Array.from({ length: n }, (_, k) => {
      const x = r(), t = now - (n - k) * (14 * DAY / n);
      const status = x < c.skip ? 'skipped' : x < c.skip + c.pass ? 'passed' : x < c.skip + c.pass + c.flake ? 'passed' : 'failed';
      return { status, flaky: x >= c.skip + c.pass && x < c.skip + c.pass + c.flake, t: Math.round(t), duration_ms: Math.round(c.ms * (0.8 + r() * 0.5)) };
    });
    const win = hist.filter((hc) => hc.t >= since), durs = win.map((hc) => hc.duration_ms).sort((a, b) => a - b);
    const fails = hist.filter((hc) => hc.status === 'failed'), flakes = hist.filter((hc) => hc.flaky);
    const score = Math.round((flakes.length * 1.0 + fails.length * 0.35) / Math.max(1, hist.length) * 100 * 100) / 100;
    return {
      id: 7100 + i, repo: c.repo, repo_id: repoId(c.repo), repoId: repoId(c.repo), suite: c.suite, name: c.name, file: c.file,
      runs: hist.length, fails: fails.length, skips: hist.filter((hc) => hc.status === 'skipped').length, flakes: flakes.length,
      last_status: hist[hist.length - 1].status, last_seen: hist[hist.length - 1].t, last_failure_at: fails.at(-1)?.t ?? null, last_flake_at: flakes.at(-1)?.t ?? null,
      quarantined_at: c.quarantined ? Math.round(now - c.quarantined * DAY) : null, score,
      history: hist.slice(-30), window_runs: win.length, window_fails: win.filter((hc) => hc.status === 'failed').length,
      p50_ms: pctl(durs, 0.5), p95_ms: pctl(durs, 0.95),
    };
  });
  const results = Math.round(1848 * 30 * days / 14 + 612 * 26 * days / 14 + 214 * 6 * days / 14);
  const failed = cases.reduce((a, c) => a + c.window_fails, 0) + Math.round(results * 0.0004);
  const uploads = Array.from({ length: 10 }, (_, i) => {
    const r = rng(31337 + i), repo = pick(['acme/web', 'acme/api', 'acme/web', 'acme-labs/ml-pipeline'], i);
    const tests = repo === 'acme/web' ? 1848 : repo === 'acme/api' ? 612 : 214, f = i % 4 === 1 ? 1 : 0;
    return {
      id: 88_400 - i, repo, repo_id: repoId(repo), repoId: repoId(repo), branch: i % 3 ? 'main' : pick(BRANCHES[repo], i), sha: hex(r, 40),
      workflow: 'CI', job_name: repo === 'acme/web' ? 'test' : repo === 'acme/api' ? 'test' : 'pytest',
      job_id: 50_000_000_000 + i * 977, run_id: ID0 + i * 131, run_attempt: 1, filename: repo === 'acme/api' ? 'report.xml' : repo === 'acme/web' ? 'reports/junit.xml' : 'reports/pytest.xml',
      format: 'junit', bytes: 180_000 + Math.floor(r() * 90_000), tests, failed: f, skipped: repo === 'acme/web' ? 4 : 0, flaky: i % 3 === 0 ? 1 : 0,
      created_at: Math.round(now - (i * 23 + 4) * MIN),
    };
  });
  const flakiest = cases.filter((c) => c.flakes > 0 && c.score >= 0.05).sort((a, b) => b.score - a.score);
  return {
    days, threshold: 2, repos: [...new Set(CASES.map((c) => c.repo))].sort(),
    kpis: {
      results, failed, tests: 1848 + 612 + 214, duration_ms: results * 310,
      flaky: cases.filter((c) => c.score >= 0.5).length, quarantined: cases.filter((c) => c.quarantined_at != null).length,
      suggested: cases.filter((c) => c.score >= 2 && c.quarantined_at == null).length,
    },
    flakiest, failing: cases.filter((c) => c.window_fails > 0).sort((a, b) => b.window_fails - a.window_fails),
    slowest: [...cases].sort((a, b) => (b.p95_ms ?? 0) - (a.p95_ms ?? 0)), uploads,
  };
}

/* ── the router ───────────────────────────────────────────────────────────── */

/**
 * The fake body for a GET under /v1/runners, or undefined for a path this module leaves to the live API.
 * `count` (the panel's row knob) sets the run rate: count × 5 runs a day, 10 to 80.
 */
export function mockRunners(path: string, url: URL, live: any, count: number): any | undefined {
  const now = Date.now();
  const p = path.replace(/^\/v1\/runners/, '').replace(/\/+$/, '') || '/';
  const runs = () => universe(count, now);
  const job = (id: string) => { const n = Number(id); for (const r of runs()) for (const j of r.jobs) if (j.id === n) return { j, r }; return null; };
  let m: RegExpExecArray | null;
  switch (p) {
    case '/installations': return installations();
    case '/repos': return repos(runs(), now);
    case '/labels': return labels(runs(), now);
    case '/overview': return overview(runs(), now);
    case '/runs': return listRuns(url, runs(), now);
    case '/runs/summary': return runsSummary(url, runs(), now);
    case '/runs/facets': return runsFacets(url, runs(), now);
    case '/vms': return vms(runs(), now);
    case '/spawn-failures': return spawnFailures(now);
    case '/sticky': return sticky(runs(), now);
    case '/performance': return performance(url, runs(), now);
    case '/usage': return usage(url, runs(), now);
    case '/rightsize': return rightsize(url, runs(), now);
    case '/tests/settings':
      return { ...(live && typeof live === 'object' ? live : {}), collect: true, flaky_threshold: 2, upload_url: `${url.origin}/v1/runners/tests/upload`,
        collection_off_reason: null, retention_days: 30, has_results: true };
    case '/tests/summary': return testsSummary(url, now);
  }
  if ((m = /^\/runs\/(\d+)$/.exec(p))) return runDetail(Number(m[1]), runs(), now);
  if ((m = /^\/jobs\/(\d+)\/logs$/.exec(p))) {
    if (url.searchParams.get('format') === 'text') return undefined;   // the bare log; the page never asks for it
    const f = job(m[1]);
    return f ? jobLog(f.j, f.r, now) : undefined;
  }
  if ((m = /^\/jobs\/(\d+)\/resources$/.exec(p))) { const f = job(m[1]); return f ? jobResources(f.j, now) : undefined; }
  return undefined;
}
