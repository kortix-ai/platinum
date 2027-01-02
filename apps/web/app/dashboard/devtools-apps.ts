// Dev tools fake data for the Apps pages (_apps/*). LOCAL ONLY: devtools.tsx routes every call under /v1/apps here
// when the Apps source is in Mock mode, reads and writes alike, so nothing done to a mock app reaches a real API.
// A production build drops this module (DEVTOOLS_ON is false there), and the two entry points refuse as well.
//
// The bodies follow the v2 API contract (apps/api/src/api/apps.ts). Between them the apps cover every state. A deploy
// is a small simulation: its steps, timings and log are read off the clock, so it plays forward while you watch, and
// a deploy, rollback, cancel, save, stop or delete changes what the next read returns. A page reload starts over.
// To watch a deploy fail, put `fail-build`, `fail-boot` or `fail-health` in the branch, the image or the repository.

import { down, logSummary, MockReply, requestCounts, STEP, savedLogs, type Observed } from './devtools-observe';
import { mockTrace, mockTraces } from './devtools-traces';
import { BUILDS, COMPUTE, HOURS_PER_MONTH, STORAGE } from '../../lib/pricing';

export { MockReply };

type Source =
  | { kind: 'image'; image: string; username?: string; has_token?: boolean }
  | { kind: 'git'; repo: string; ref?: string; subdir?: string; dockerfile?: string; connection_id?: string; has_token: boolean }
  | { kind: 'source'; context_s3_key: string; dockerfile?: string }
  | { kind: 'static'; bundle_s3_key: string };
type Env = Record<string, { secret: true } | { secret: false; value: string }>;
type Commit = { sha: string; branch: string; message: string; author: string };
type Outcome = 'live' | 'build' | 'release' | 'boot' | 'health';
type StepName = 'build' | 'release' | 'boot' | 'health' | 'switch';

/** How a release is asked whether it is well, and how long it may take: a rollback brings both back. */
type Asked = Pick<MockApp, 'healthPath' | 'healthCmd' | 'allowAuth' | 'startLimit' | 'releaseLimit'>;
const askedOf = ({ healthPath, healthCmd, allowAuth, startLimit, releaseLimit }: Asked): Asked => ({ healthPath, healthCmd, allowAuth, startLimit, releaseLimit });

/** One release. The simulation runs from `start`; everything the API reports is computed from it and the clock. */
type Dpl = {
  seq: number; trigger: 'create' | 'manual' | 'push' | 'env' | 'rollback'; source: Source; commit: Commit | null; env: Env; cmd?: string[] | null; startCmd?: string[] | null; ports?: Record<string, number>; asked: Asked;
  created: number; start: number | null; outcome: Outcome; took: Record<StepName, number>;   // step lengths, ms
  cancelled?: number; replaced?: number; skipped?: number; quota?: boolean; listens?: number; reused?: number;
};
type MockApp = {
  id: string; slug: string; name: string | null; source: Source; port: number; healthPath: string | null; healthCmd?: string[] | null;
  cpu: number; ramMb: number; diskGb: number; region: string; created: number; buildEnv: Env; env: Env;
  autoDeploy: boolean; allowAuth?: boolean; health: 'healthy' | 'unhealthy' | 'unknown'; stopped: boolean; booted: number; dpls: Dpl[];   // oldest first
  scaled?: { from: number; to: number; reason: string }; scaleWaits?: string;
  vms?: number; scale?: { min: number; max: number; cpu: number } | null; watch?: string[]; leftOut?: { sha: string; message: string; author: string; files: number; at: string } | null; saved?: Observed['saved']; sleepAfter?: number | null; asleep?: boolean; volumes?: Record<string, { volume: string; read_only?: boolean; subdir?: string }>;
  access?: 'public' | 'password' | 'token' | 'none'; accessSecret?: string | null; releaseCmd?: string[] | null; startCmd?: string[] | null; startLimit?: number | null; releaseLimit?: number | null; hookMade?: number; ports?: Record<string, number>;
  alerts?: Record<string, Partial<Alert>>;   // by kind: only what differs from the default
  domains?: Array<{ id: string; hostname: string; created: number; verified: number | null; tries: number; active?: boolean; suspended?: boolean }>;
  /** The pull request that it is a preview of, and of which app. It is in no list of apps. */
  of?: { app: string; number: number };
  /** Its previews. `moved`: it is built from another repository since. `denied`: the GitHub App does not reach that. */
  pulls?: { on: boolean; moved?: boolean; denied?: boolean; env: Env; build: Env; all: Pull[] };
};
/** A pull request: it has a preview, or waits for one (for its turn, or for a limit), or its preview was deleted. */
type Pull = { number: number; title: string | null; branch: string; author: string; at: number; waits?: boolean; limit?: keyof typeof WAITS };

const S = 1000, MIN = 60 * S, HOUR = 60 * MIN, DAY = 24 * HOUR;
const DOMAIN = 'apps.platinum.dev';
const ORDER: StepName[] = ['build', 'release', 'boot', 'health', 'switch'];
const FAST: Record<StepName, number> = { build: 26 * S, release: 9 * S, boot: 6 * S, health: 5 * S, switch: 3 * S };
const iso = (t: number | null) => (t == null ? null : new Date(t).toISOString());
const pick = <T,>(xs: T[], i: number) => xs[i % xs.length];

/* ── the apps ─────────────────────────────────────────────────────────────── */

const plain = (value: string) => ({ secret: false as const, value });
const sealed = { secret: true as const };
const git = (repo: string, ref?: string, subdir?: string): Source =>
  ({ kind: 'git', repo: `https://github.com/acme/${repo}.git`, ...(ref ? { ref } : {}), ...(subdir ? { subdir } : {}), connection_id: 'gc_dev1', has_token: false });
const image = (ref: string): Source => ({ kind: 'image', image: ref });

const MESSAGES = [
  'Guard the empty search index', 'Add usage table to billing', 'Bump dependencies', 'Split auth middleware', 'Cache the sidebar tree',
  'Fix the date format in exports\n\nThe CSV used the server locale.', 'Show plan limits before checkout, and explain what happens to running jobs when a limit is reached',
];
const AUTHORS = ['ada', 'grace', 'alan-turing', 'margaret-hamilton'];
const shaOf = (n: number) => Array.from({ length: 5 }, (_, k) => ((n * 2654435761 + k * 40503 * (n + 7)) >>> 0).toString(16).padStart(8, '0')).join('').slice(0, 40);
const commitFor = (branch: string, n: number): Commit => ({ sha: shaOf(n), branch, message: pick(MESSAGES, n), author: pick(AUTHORS, n) });

type Past = Partial<Omit<Dpl, 'seq' | 'created'>> & { at: number; end?: 'live' | 'replaced' | 'failed' | 'cancelled' | 'skipped' };

/** Builds an app; `past` is newest first, each `at` ms ago. */
function seed(i: number, now: number, { build: buildVars, ...a }: Partial<Omit<MockApp, 'buildEnv'>> & { slug: string; source: Source; age: number; build?: Record<string, string> }, past: Past[]): MockApp {
  const branch = a.source.kind === 'git' ? a.source.ref || 'main' : '';
  const app: MockApp = {
    id: `app_dev${String(i + 1).padStart(4, '0')}`, name: null, port: 3000, healthPath: '/', cpu: 2, ramMb: 2048, diskGb: 5, region: 'eu-west',
    buildEnv: Object.fromEntries(Object.entries(buildVars ?? {}).map(([k, v]) => [k, plain(v)])), env: {}, autoDeploy: a.source.kind === 'git', health: 'healthy', stopped: false, booted: now - (past.find((p) => p.end === 'live')?.at ?? 0), dpls: [],
    created: now - a.age, ...a,
  };
  app.dpls = past.map((p, k): Dpl => {
    const seq = past.length - k, created = now - p.at;
    const { at, end, ...rest } = p;
    const took = { build: (38 + ((seq * 17 + i * 11) % 60)) * S, release: (6 + (seq % 5)) * S, boot: (4 + (seq % 4)) * S, health: p.outcome === 'health' ? 120 * S : (2 + (seq % 5)) * S, switch: S };
    const next = past.slice(0, k).reverse().find((x) => x.end === 'replaced' || x.end === 'live');
    return {
      seq, created, start: end === 'skipped' ? null : created + 2 * S, outcome: 'live', took, env: app.env, cmd: app.releaseCmd, startCmd: app.startCmd, ports: app.ports, asked: askedOf(app),
      trigger: seq === 1 ? 'create' : app.source.kind === 'git' ? 'push' : 'manual',
      source: app.source, commit: app.source.kind === 'git' ? commitFor(branch, i * 7 + seq) : null,
      ...(end === 'replaced' ? { replaced: next ? now - next.at + 60 * S : created + HOUR } : {}),
      ...(end === 'skipped' ? { skipped: created + 30 * S } : {}),
      ...(end === 'cancelled' ? { cancelled: created + 21 * S } : {}),
      ...rest,
    };
  }).reverse();
  return app;
}

function build(now: number): MockApp[] {
  let i = 0;
  const add = (a: Parameters<typeof seed>[2], past: Past[]) => seed(i++, now, a, past);
  return [
    add({
      slug: 'docs-site', name: 'Docs', source: git('docs', 'main', 'apps/docs'), age: 24 * DAY, ramMb: 1024, cpu: 1, ports: { search: 7700 }, watch: ['apps/docs', 'packages/ui'], leftOut: { sha: '9d41c07be25a86f3120c5e7ad94b8f6031c2ea57', message: 'Invoice totals round per line', author: 'mira', files: 6, at: iso(now - 14 * MIN)! }, pulls: pulls({ env: { NEXT_PUBLIC_SITE_URL: plain('https://preview.acme.dev'), ALGOLIA_APP_ID: plain('KX3D9QZ1') }, build: { NODE_ENV: plain('production') } }),
      build: { NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
      env: { NEXT_PUBLIC_SITE_URL: plain('https://docs.acme.dev'), ALGOLIA_APP_ID: plain('KX3D9QZ1'), ALGOLIA_ADMIN_KEY: sealed },
      volumes: { '/data': { volume: 'vol_01DEV000000000000000000001' }, '/models': { volume: 'vol_01DEV000000000000000000004', read_only: true, subdir: '/v2' } },   // by id, as the API stores them
      domains: [{ id: 'dom_dev1', hostname: 'docs.acme.dev', created: now - 20 * DAY, verified: now - 20 * DAY, tries: 1, active: true }, { id: 'dom_dev2', hostname: 'acme-docs.com', created: now - HOUR, verified: null, tries: 0 },
        { id: 'dom_dev3', hostname: 'help.acme.dev', created: now - 40 * DAY, verified: now - 40 * DAY, tries: 0, suspended: true }],
    }, [
      { at: 95 * MIN, end: 'live' }, { at: 140 * MIN, end: 'failed', outcome: 'build' }, { at: 26 * HOUR, end: 'skipped' },
      { at: 26 * HOUR + 2 * MIN, end: 'cancelled' }, { at: 3 * DAY, end: 'replaced', trigger: 'env' }, { at: 9 * DAY, end: 'replaced' }, { at: 24 * DAY, end: 'replaced' },
    ]),
    // Deploying: the simulation starts when the page first asks, over a release that keeps serving.
    add({
      slug: 'web-preview', name: 'Web, billing branch', source: git('web', 'feat/billing-v2'), age: 2 * DAY, healthPath: '/api/health', pulls: pulls(),
      build: { NODE_ENV: 'production' }, env: { NEXT_PUBLIC_API_URL: plain('https://api-dev.acme.dev'), STRIPE_SECRET_KEY: sealed, SESSION_SECRET: sealed },
    }, [{ at: 0, start: now + 2 * S, took: FAST }, { at: 5 * HOUR, end: 'live' }, { at: 2 * DAY, end: 'replaced' }]),
    add({
      slug: 'api-gateway', name: 'Public API gateway', source: image('ghcr.io/acme/api-gateway:2.14.1'), port: 8080, healthPath: '/healthz', diskGb: 10,
      region: 'us-east', age: 31 * DAY, vms: 3,
      env: { UPSTREAM_URL: plain('http://10.0.4.12:9000'), RATE_LIMIT_RPS: plain('500'), LOG_LEVEL: plain('info'), JWT_SIGNING_KEY: sealed, DATABASE_URL: sealed },
    }, [
      { at: 6 * HOUR, end: 'live' }, { at: 4 * DAY, end: 'replaced', source: image('ghcr.io/acme/api-gateway:2.14.0') },
      { at: 12 * DAY, end: 'replaced', source: image('ghcr.io/acme/api-gateway:2.13.2') }, { at: 31 * DAY, end: 'replaced', source: image('ghcr.io/acme/api-gateway:2.13.0') },
    ]),
    add({
      slug: 'admin', name: 'Back office', access: 'token', accessSecret: 'mock-token', source: git('admin', 'main'), port: 4000, healthPath: '/health', region: 'us-east', age: 18 * DAY, health: 'unhealthy', saved: 'capped', alerts: { cpu: { on: true } }, pulls: pulls({ denied: true }),
      env: { DATABASE_URL: sealed, ADMIN_EMAILS: plain('ops@acme.dev,ada@acme.dev'), SENTRY_DSN: sealed },
    }, [{ at: 2 * DAY, end: 'live' }, { at: 7 * DAY, end: 'replaced' }, { at: 18 * DAY, end: 'replaced' }]),
    // Its health check failed, as it listens on another port than it is set to: no live release at all.
    add({
      slug: 'webhook-relay', source: git('relay', 'main'), port: 8000, healthPath: '/ready', cpu: 1, ramMb: 512, region: 'us-east', age: 3 * HOUR, health: 'unknown',
      build: { PYTHON_VERSION: '3.12' }, env: { RELAY_TARGET: plain('https://hooks.acme.dev/in'), RELAY_SIGNING_SECRET: sealed },
    }, [{ at: 160 * MIN, end: 'failed', outcome: 'health', listens: 80 }, { at: 3 * HOUR, end: 'failed', outcome: 'build' }]),
    add({
      slug: 'status-page', name: 'Status', source: image('louislam/uptime-kuma:1.23.16'), port: 3001, cpu: 1, ramMb: 512, age: 40 * DAY, stopped: true, health: 'unknown',
      env: { TZ: plain('UTC') },
    }, [{ at: 21 * DAY, end: 'live' }, { at: 40 * DAY, end: 'replaced', source: image('louislam/uptime-kuma:1.23.11') }]),
    // Rolled back: the release is pinned, pushes do not deploy. Asleep after 15 idle minutes.
    add({
      slug: 'pricing', name: 'Pricing calculator', source: git('pricing', 'main'), age: 12 * DAY, autoDeploy: false, cpu: 1, ramMb: 1024, env: { CURRENCY: plain('EUR') }, sleepAfter: 15, asleep: true, access: 'password', accessSecret: 'mock-password', pulls: pulls({ moved: true }),
    }, [
      { at: 35 * MIN, end: 'live', trigger: 'rollback', reused: 2, commit: commitFor('main', 6 * 7 + 2), took: { build: 0, release: 0, boot: 3 * S, health: 2 * S, switch: S } },
      { at: 50 * MIN, end: 'replaced' }, { at: 4 * DAY, end: 'replaced' }, { at: 12 * DAY, end: 'replaced' },
    ]),
    // Created by the API with no source to deploy yet.
    add({ slug: 'scratch', source: image(''), port: 8080, age: 12 * MIN, health: 'unknown' }, []),
    // Too large for previews. The one before the last has some that wait for a limit.
    add({ slug: 'trial', source: git('trial', 'main'), cpu: 16, ramMb: 32768, age: 2 * DAY, health: 'unknown' }, [{ at: 2 * DAY, end: 'failed', outcome: 'boot', quota: true }]),
    // A release command: it failed on the newest deploy, so the one before it still serves.
    add({ slug: 'orders-api', name: 'Orders', saved: 'down', source: git('orders', 'main'), age: 9 * DAY, env: { DATABASE_URL: sealed }, releaseCmd: ['sh', '-c', 'npm run migrate && npm run seed'], startCmd: ['node', 'dist/server.js', '--port', '3000'], releaseLimit: 15, ports: { admin: 9000 } },
      [{ at: 25 * MIN, end: 'failed', outcome: 'release' }, { at: DAY, end: 'live' }, { at: 9 * DAY, end: 'replaced' }]),
    add({ slug: 'landing', name: 'Landing page', source: { kind: 'static', bundle_s3_key: 'mock' }, age: 6 * DAY }, [{ at: 20 * HOUR, end: 'live' }, { at: 6 * DAY, end: 'replaced' }]),
    add({ slug: 'worker-ui', source: git('worker-ui'), age: 5 * DAY, health: 'unknown', pulls: pulls() }, [{ at: 5 * DAY, end: 'failed', outcome: 'boot' }]),
  ];
}

let STORE: MockApp[] | null = null;
const store = () => (STORE ??= withPulls(build(Date.now()), Date.now()));
/** For the next one: the number after the highest, as those of deleted apps are gaps. */
const nextIndex = () => Math.max(0, ...store().map((a) => Number(a.id.slice(7))));

/* ── the simulation ───────────────────────────────────────────────────────── */

/** It has a release command to run: it has one, and is not a rollback, whose code was released before. */
const releases = (d: Dpl) => !!d.cmd?.length && !d.reused;
/** When a started release ends on its own, and how. */
function plan(d: Dpl) {
  let t = d.start!;
  const at: Record<string, { from: number; to: number }> = {};
  const steps = (d.outcome === 'live' ? ORDER : ORDER.slice(0, ORDER.indexOf(d.outcome) + 1)).filter((s) => s !== 'release' || releases(d));
  for (const s of steps) { at[s] = { from: t, to: t + d.took[s] }; t += d.took[s]; }
  return { at, end: t };
}
const ended = (d: Dpl, now: number) => d.cancelled != null || d.skipped != null || (d.start != null && plan(d).end <= now);
const succeeded = (d: Dpl, now: number) => d.start != null && d.cancelled == null && d.skipped == null && d.outcome === 'live' && plan(d).end <= now;
const active = (a: MockApp, now: number) => a.dpls.find((d) => !ended(d, now)) ;
const liveOf = (a: MockApp, now: number) => [...a.dpls].reverse().find((d) => succeeded(d, now) && d.replaced == null);

/** One deploy at a time: when one ends the newest queued one starts, and the ones it overtook are skipped. */
function advance(a: MockApp, now: number) {
  for (let guard = 0; guard < 50; guard++) {
    const done = a.dpls.filter((d) => succeeded(d, now) && d.replaced == null);
    for (const d of done.slice(0, -1)) d.replaced = plan(done[done.length - 1]).end;
    if (a.dpls.some((d) => d.start != null && !ended(d, now))) return;
    const queued = a.dpls.filter((d) => d.start == null && d.skipped == null && d.cancelled == null);
    const next = queued.pop();
    if (!next) return;
    for (const d of queued) d.skipped = now;
    next.start = now + S;
  }
}

function enqueue(a: MockApp, over: Partial<Dpl> & Pick<Dpl, 'trigger'>): Dpl {
  const seq = (a.dpls[a.dpls.length - 1]?.seq ?? 0) + 1, now = Date.now();
  const text = JSON.stringify([over.source ?? a.source, a.releaseCmd]);
  const outcome: Outcome = /fail-build/.test(text) ? 'build' : a.releaseCmd && /fail-release|exit 1/.test(text) ? 'release' : /fail-boot/.test(text) ? 'boot' : /fail-health/.test(text) ? 'health' : 'live';
  const d: Dpl = {
    seq, source: a.source, env: a.env, cmd: a.releaseCmd, startCmd: a.startCmd, ports: a.ports, asked: askedOf(a), created: now, start: null, outcome, took: { ...FAST },
    commit: a.source.kind === 'git' ? commitFor(a.source.ref || 'main', seq + a.slug.length) : null, ...over,
  };
  a.dpls.push(d);
  if (a.dpls.length > 1) a.stopped = false;
  advance(a, now);
  return d;
}

/** The VMs of a release: ids like the real ones, the same on every read. */
const vmIds = (a: MockApp, seq: number) => (a.source.kind === 'static' ? [] : Array.from({ length: a.vms ?? 1 }, (_, k) =>
  `sbx_01KDEV${Array.from({ length: 20 }, (_, i) => 'ABCDEFGHJKMNPQRSTVWXYZ0123456789'[Math.imul(Number(a.id.slice(7)) * 97 + seq * 31 + k * 7 + i, 2654435761) >>> 27]).join('')}`));
/** What there is to observe of an app: each VM it had, for how long, and of which release. */
const observed = (a: MockApp, now: number): Observed => ({
  slug: a.slug, saved: a.saved, unhealthy: a.health === 'unhealthy', port: a.port, secrets: Object.values(a.env).some((v) => v.secret),
  asleepSince: a.stopped || (a.asleep && a.sleepAfter) ? now - 20 * MIN : null,
  vms: a.dpls.filter((d) => succeeded(d, now)).flatMap((d) => vmIds(a, d.seq).map((id) => ({ id, release: d.seq, from: plan(d).at.boot.from, to: d.replaced ?? null }))),
  releases: a.dpls.filter((d) => succeeded(d, now)).map((d) => ({ number: d.seq, id: dplId(a, d.seq), at: plan(d).end })),
});

const dplId = (a: MockApp, seq: number) => `dpl_${a.id.slice(4)}_${String(seq).padStart(3, '0')}`;

function errorFor(a: MockApp, d: Dpl) {
  if (d.quota) return { code: 'quota', step: 'boot', message: 'This organization is at its limit of 4 running vCPUs.', hint: 'Stop a sandbox or raise the limit under Billing, then redeploy.' };
  if (d.outcome === 'build') return a.buildEnv.PYTHON_VERSION
    ? { code: 'build_failed', step: 'build', message: 'pip install exited with code 1: no matching distribution for uvloop==0.21.9.', hint: 'The last lines of the build log show the command that failed.' }
    : { code: 'build_failed', step: 'build', message: 'next build exited with code 1: type error in app/guides/page.tsx.', hint: 'Run the same build locally, fix the error and push again.' };
  if (d.outcome === 'release') return { code: 'release_failed', step: 'release', message: 'the release command exited 1', hint: 'Its output is at the end of the log. The live release was not touched.' };
  if (d.outcome === 'boot') return { code: 'boot_failed', step: 'boot', message: 'The app exited with code 127 right after it started.', hint: 'Check the start command in the Dockerfile. Code 127 means the command was not found.' };
  if (d.listens) return { code: 'health_failed', step: 'health', message: `the app listens on port ${d.listens}, but it is set to 8000`, hint: `Set the app's port to ${d.listens}, or have the app listen on the port that PORT names.`, listens_on: d.listens };
  return { code: 'health_failed', step: 'health', message: `GET ${a.healthPath} on port ${a.port} answered 401 for 120 seconds.`, hint: 'The health path must answer 2xx or 3xx without signing in. Point it at a public path in Settings.' };
}

/** It was cancelled after its release command had been sent. */
const sent = (d: Dpl) => d.cancelled != null && d.start != null && (plan(d).at.release?.from ?? Infinity) <= d.cancelled;

function view(a: MockApp, d: Dpl, now: number) {
  const p = d.start != null ? plan(d) : null;
  const done = ended(d, now);
  const stop = d.cancelled ?? now;
  const failed = done && d.cancelled == null && d.outcome !== 'live' && d.skipped == null;
  const steps = ORDER.map((name) => {
    const r = p?.at[name];
    if (d.reused && name === 'build') return { name, status: 'skipped', started_at: null, finished_at: null };
    if (name === 'release' && !releases(d)) return { name, status: done || (p?.at.boot && p.at.boot.from <= stop) ? 'skipped' : 'pending', started_at: null, finished_at: null };
    if (!r || r.from > stop) return { name, status: done ? 'skipped' : 'pending', started_at: null, finished_at: null };
    if (r.to <= stop) return { name, status: failed && name === d.outcome ? 'failed' : 'done', started_at: iso(r.from), finished_at: iso(r.to) };
    return { name, status: d.cancelled != null ? 'skipped' : 'running', started_at: iso(r.from), finished_at: iso(d.cancelled ?? null) };
  });
  const running = steps.find((s) => s.status === 'running')?.name;
  const status = d.cancelled != null ? 'cancelled' : d.skipped != null ? 'superseded' : d.start == null || d.start > now ? 'queued'
    : done ? (failed ? 'failed' : d.replaced != null ? 'superseded' : 'live')
      : running === 'build' ? 'building' : running === 'boot' || running === 'release' ? 'booting' : 'checking';
  const begun = d.start != null && d.start <= now;
  const finish = d.cancelled ?? d.skipped ?? (done ? p!.end : null);
  const built = steps[0].status === 'done' || !!d.reused;
  const error = failed ? errorFor(a, d) : d.cancelled != null ? { code: 'cancelled', step: null, message: `cancelled${sent(d) ? '; its release command had been sent, and may have run' : ''}`, hint: null } : null;
  const old = a.dpls.filter((x) => x.seq > d.seq && succeeded(x, now)).length >= 10;   // retention: ten builds are kept
  return {
    id: dplId(a, d.seq), appId: a.id, orgId: 'org_dev', seq: d.seq, status, trigger: d.trigger, commit: d.commit, source: d.source,
    steps, error, errorMessage: error?.message ?? null, env_snapshot: d.env,
    templateId: built && !old ? `tpl_${a.id.slice(4)}_${d.reused ?? d.seq}` : null, sandboxId: steps.find((s) => s.name === 'boot')!.status === 'done' ? vmIds(a, d.seq)[0] ?? null : null,
    createdAt: iso(d.created), createdBy: 'usr_dev', started_at: begun ? iso(d.start) : null, finished_at: iso(finish),
    duration_ms: begun && finish ? finish - d.start! : null,
  };
}

function appView(a: MockApp, now: number) {
  advance(a, now);
  const live = liveOf(a, now), busy = active(a, now);
  const state = busy ? 'deploying' : a.stopped ? 'stopped' : live ? (a.asleep && a.sleepAfter ? 'sleeping' : a.health === 'unhealthy' ? 'degraded' : 'running') : a.dpls.length ? 'failed' : 'created';
  return {
    id: a.id, orgId: 'org_dev', slug: a.slug, name: a.name, source: a.source, buildEnv: Object.fromEntries(Object.entries(a.buildEnv).flatMap(([k, v]) => (v.secret ? [] : [[k, v.value]]))), port: a.port, healthPath: a.healthPath,
    cpu: a.cpu, ramMb: a.ramMb, diskGb: a.diskGb, region: a.region, replicas: a.vms ?? 1, autoscale: a.scale ?? null, autoscale_last: a.scale && a.scaled ? { at: iso(now - 12 * MIN), ...a.scaled } : null, autoscale_waits: (a.scale && a.scaleWaits) || null, watch_paths: a.watch ?? [], state, auto_deploy: a.autoDeploy, auto_deploy_paused_by: !a.autoDeploy && live?.trigger === 'rollback' ? 'rollback' : null, health_allow_auth: !!a.allowAuth,
    build_env: a.buildEnv, health: live && !a.stopped ? (state === 'sleeping' ? 'sleeping' : a.health) : 'unknown', sleep_after_minutes: a.sleepAfter ?? null, volumes: a.volumes ?? {}, access_mode: a.access ?? 'public', has_access_secret: !!a.accessSecret, release_cmd: a.releaseCmd ?? null, health_cmd: a.healthCmd ?? null, start_cmd: a.startCmd ?? null, deploy_hook: a.hookMade ? { created_at: iso(a.hookMade) } : null, ports: a.ports ?? {}, port_urls: Object.fromEntries(Object.keys(a.ports ?? {}).map((name) => [name, `https://${a.slug}--${name}.${DOMAIN}/`])),
    start_timeout_minutes: a.startLimit ?? null, release_timeout_minutes: a.releaseLimit ?? null,
    currentDeploymentId: live ? dplId(a, live.seq) : null, currentSandboxId: live && !a.stopped ? vmIds(a, live.seq)[0] ?? null : null,
    createdAt: iso(a.created), createdBy: 'usr_dev', updatedAt: iso(a.dpls[a.dpls.length - 1]?.created ?? a.created), deletedAt: null,
    url: a.access === 'none' ? '' : `https://${a.slug}.${DOMAIN}/`, runtime_env: a.env,
  };
}

/* ── logs ─────────────────────────────────────────────────────────────────── */

/** The build's lines, each with the share of the build at which it is printed. */
function buildLines(a: MockApp, d: Dpl): string[] {
  const s = d.source, out: string[] = [];
  if (s.kind === 'image') {
    out.push(`==> Pulling ${s.image}`, `Trying to pull ${s.image}...`, 'Getting image source signatures', 'Copying blob sha256:7a3ec1f0b2d4 done', 'Copying blob sha256:41d988ab90ce done',
      'Copying blob sha256:0be3517fd6a1 done', 'Copying config sha256:e5b209d4a7f3 done', 'Writing manifest to image destination');
  } else if (s.kind === 'git') {
    out.push(`==> Cloning ${s.repo.replace(/\.git$/, '')} at ${d.commit?.sha.slice(0, 7)}`, "Cloning into '/build/src'...", `HEAD is now at ${d.commit?.sha.slice(0, 7)} ${d.commit?.message.split('\n')[0]}`);
    if (s.subdir) out.push(`==> Using subdirectory ${s.subdir}`);
    if (a.buildEnv.PYTHON_VERSION) {
      out.push('==> Dockerfile found', 'STEP 1/6: FROM python:3.12-slim', 'STEP 2/6: WORKDIR /app', 'STEP 3/6: COPY requirements.txt .', 'STEP 4/6: RUN pip install -r requirements.txt',
        'Collecting fastapi==0.115.6', '  Downloading fastapi-0.115.6-py3-none-any.whl (94 kB)', 'Collecting uvicorn[standard]==0.34.0');
      if (d.outcome === 'build') out.push('ERROR: Could not find a version that satisfies the requirement uvloop==0.21.9 (from versions: 0.19.0, 0.20.0, 0.21.0)', 'ERROR: No matching distribution found for uvloop==0.21.9');
      else out.push('Successfully installed fastapi-0.115.6 uvicorn-0.34.0', 'STEP 5/6: COPY . .', 'STEP 6/6: CMD ["uvicorn", "relay:app", "--host", "0.0.0.0", "--port", "8000"]');
    } else {
      out.push('==> Dockerfile found', 'STEP 1/9: FROM node:22-alpine AS build', 'STEP 2/9: WORKDIR /app', 'STEP 3/9: COPY package.json pnpm-lock.yaml ./', 'STEP 4/9: RUN pnpm install --frozen-lockfile',
        'Lockfile is up to date, resolution step is skipped', 'Progress: resolved 812, reused 640, downloaded 101, added 412', 'Progress: resolved 812, reused 790, downloaded 22, added 812, done',
        ' WARN  deprecated glob@7.2.3: Glob versions prior to v9 are no longer supported', 'Done in 14.2s', 'STEP 5/9: COPY . .', 'STEP 6/9: RUN pnpm run build', '> next build', '   ▲ Next.js 16.0.3', '   Creating an optimized production build ...');
      if (d.outcome === 'build') out.push('Failed to compile.', '', './app/guides/page.tsx:41:17', "Type error: Property 'slug' does not exist on type 'Guide | undefined'.", '', '  39 |   const guide = guides.find((g) => g.id === id);', '  40 |', '> 41 |   return <Link href={guide.slug}>{guide.title}</Link>;', '     |                 ^', 'Next.js build worker exited with code: 1');
      else out.push('   ✓ Compiled successfully in 18.4s', '   Linting and checking validity of types ...', '   ✓ Generating static pages (64/64)', '   Finalizing page optimization ...', '',
        '   Route (app)                Size     First Load JS', '   ┌ ○ /                      5.1 kB          118 kB', '   ├ ○ /changelog             1.9 kB          109 kB', '   └ ● /guides/[slug]         2.4 kB          115 kB', '',
        'STEP 7/9: FROM node:22-alpine', 'STEP 8/9: COPY --from=build /app/.next/standalone ./', 'STEP 9/9: CMD ["node", "server.js"]');
    }
  } else out.push('==> Unpacking the uploaded folder');
  return d.outcome === 'build' ? out : [...out, '==> Saving the image', `Image is ${pick([412, 286, 538, 197], d.seq)} MB`];
}

function dplLog(a: MockApp, d: Dpl, now: number): string {
  if (d.start == null || d.start > now) return '';
  const p = plan(d), stop = Math.min(d.cancelled ?? now, now), out: string[] = [];
  if (d.reused) out.push(`==> Using the image built for #${d.reused}`);
  else {
    const lines = buildLines(a, d), span = p.at.build.to - p.at.build.from;
    lines.forEach((l, k) => { if (p.at.build.from + (span * k) / lines.length <= stop) out.push(l); });
  }
  const say = (t: number | undefined, ...l: string[]) => { if (t != null && t <= stop) out.push(...l); };
  if (d.outcome === 'build') say(p.end, '==> Build failed');
  if (p.at.release) {
    const line = d.cmd![0] === 'sh' ? `sh -c '${d.cmd![2]}'` : d.cmd!.join(' ');
    say(p.at.release.to, '', `[release] $ ${line}`, 'Applying 0042_orders_index.sql', ...(d.outcome === 'release' ? ['ERROR:  relation "orders_status_idx" already exists', '[release] exited 1'] : ['Applied 1 migration in 2.1s', '[release] exited 0']));
  }
  say(p.at.boot?.from, '==> Starting the app');
  if (d.outcome === 'boot') say(p.end, d.quota ? '==> Start failed: vCPU limit reached' : '/bin/sh: pnpm: not found', ...(d.quota ? [] : ['==> The app exited with code 127']));
  say(p.at.health?.from, `==> Checking GET ${a.healthPath} on port ${a.port}`);
  if (d.outcome === 'health' && d.listens) say(p.end, '==> Health check failed: nothing answers', '--- last lines from the app ---', `INFO:     Uvicorn running on http://0.0.0.0:${d.listens}`);
  else if (d.outcome === 'health') say(p.end, '==> Health check failed: 401 for 120 seconds', '--- last lines from the app ---', `INFO:     Uvicorn running on http://0.0.0.0:${a.port}`, `INFO:     10.0.0.1:41022 - "GET ${a.healthPath} HTTP/1.1" 401 Unauthorized`, `INFO:     10.0.0.1:41030 - "GET ${a.healthPath} HTTP/1.1" 401 Unauthorized`);
  say(p.at.switch?.from, 'Answered 200', '==> Switching traffic');
  if (d.outcome === 'live') say(p.end, `==> Live at https://${a.slug}.${DOMAIN}/`);
  if (d.cancelled != null) out.push('==> Cancelled');
  return out.length ? out.join('\n') + '\n' : '';
}

/** The app's own output: a request line every few seconds since it started, the newest 500. */
function runtimeLog(a: MockApp, now: number): string {
  const every = 4 * S, first = a.booted, n = Math.max(0, Math.floor((now - first) / every)), lines: string[] = [];
  const at = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 19);
  if (n < 480) lines.push(`${at(first)} Listening on http://0.0.0.0:${a.port}`, `${at(first + S)} Ready in 412ms`);
  const paths = ['/', '/guides/quickstart', '/api/search?q=volumes', a.healthPath, '/changelog', '/favicon.ico'];
  for (let k = Math.max(0, n - 480); k < n; k++) {
    const t = first + (k + 1) * every, bad = a.health === 'unhealthy' && k % 5 === 3;
    lines.push(`${at(t)} GET ${pick(paths, k * 7)} ${bad ? 503 : pick([200, 200, 304, 200], k)} ${bad ? 30000 : 4 + ((k * 37) % 90)}ms`);
    if (bad) lines.push(`${at(t)} error: connection pool exhausted (10 clients), request timed out after 30000ms`);
  }
  return lines.join('\n');
}

function metrics(a: MockApp, q: URLSearchParams, now: number) {
  const range = q.get('range') || '1h', o = observed(a, now), [span, step] = STEP[range], vms = o.vms.filter((v) => !q.get('vm') || v.id === q.get('vm')), points = [];
  if (a.saved === 'down' && range !== '1h' && range !== '24h') return down();
  const limit = a.ramMb * (q.get('vm') ? 1 : a.vms ?? 1), disk = (a.diskGb ?? 10) * 1024;
  for (let t = Math.ceil((now - span) / step) * step; t <= now; t += step) {
    if (t > (o.asleepSince ?? now) || !vms.some((v) => t >= v.from && t < (v.to ?? Infinity))) continue;
    const x = t / step, wave = (Math.sin(x / 5) + Math.sin(x / 2.3 + a.slug.length)) / 2, hot = a.health === 'unhealthy';
    points.push({
      t: iso(t), cpu_pct: Math.round((hot ? 78 + wave * 14 : 18 + wave * 9 + (x % 17 < 1 ? 31 : 0)) * 10) / 10, mem_mb: Math.round(limit * (hot ? 0.91 + wave * 0.03 : 0.42 + wave * 0.04)), mem_limit_mb: limit,
      // Kept for the last day only.
      ...((range === '1h' || range === '24h') && !q.get('vm') ? { mem_own_mb: Math.round(limit * (hot ? 0.86 + wave * 0.03 : 0.21 + wave * 0.04)), mem_own_limit_mb: Math.round(limit * 0.96) } : {}),
      disk_used_mb: Math.round(disk * (0.34 + 0.0004 * ((t - (now - span)) / HOUR))), disk_limit_mb: disk,
    });
  }
  return { points, mem_limit_mb: limit, step_s: step / S };
}

/* ── git connections ──────────────────────────────────────────────────────── */

const connections = (now: number) => [
  { id: 'gc_dev1', provider: 'github', kind: 'github_app_installation', name: 'acme · GitHub', account_login: 'acme', installation_id: 51_204_118, created_at: iso(now - 45 * DAY) },
  { id: 'gc_dev2', provider: 'github', kind: 'pat', name: 'ada-lovelace', account_login: 'ada-lovelace', installation_id: null, created_at: iso(now - 12 * DAY) },
  { id: 'gc_dev3', provider: 'github', kind: 'github_app_installation', name: 'globex · GitHub', account_login: 'globex', installation_id: 51_204_119, created_at: iso(now - 9 * DAY) },
];
const REPOS: Record<string, Array<{ full_name: string; private: boolean; default_branch: string; clone_url: string }>> = {
  gc_dev1: ['docs', 'web', 'admin', 'relay', 'api-gateway', 'marketing-site', 'infra'].map((r, k) =>
    ({ full_name: `acme/${r}`, private: k !== 0 && k !== 5, default_branch: r === 'infra' ? 'trunk' : 'main', clone_url: `https://github.com/acme/${r}.git` })),
  gc_dev2: ['dotfiles', 'notebook-server', 'side-project'].map((r) =>
    ({ full_name: `ada-lovelace/${r}`, private: r !== 'dotfiles', default_branch: 'main', clone_url: `https://github.com/ada-lovelace/${r}.git` })),
  // An account of thousands: the list comes in pages, and a search looks through all of it.
  gc_dev3: Array.from({ length: 2400 }, (_, k) => `${['billing', 'search', 'ingest', 'mobile', 'docs', 'infra'][k % 6]}-${['api', 'worker', 'web', 'tools'][k % 4]}-${k + 1}`).map((r) =>
    ({ full_name: `globex/${r}`, private: true, default_branch: 'main', clone_url: `https://github.com/globex/${r}.git` })),
};

/* ── reads ────────────────────────────────────────────────────────────────── */

/** A mock answer with a status of its own (devtools.tsx turns it into the response). */
/* ── custom domains ───────────────────────────────────────────────────────── */

// The API's contract (apps/domains.ts, domainChecks.ts): pending until a check passes, then verified (and serving),
// suspended once its DNS stayed wrong for days; at most 10 per app.
// A domain verifies on its second check, the way a DNS record usually shows up a little after it is added.
type Domain = NonNullable<MockApp['domains']>[number];
function domainView(a: MockApp, d: Domain) {
  const apex = d.hostname.split('.').length === 2;
  return {
    id: d.id, app_id: a.id, hostname: d.hostname, status: d.suspended ? 'suspended' : d.verified ? (d.active ? 'active' : 'verified') : 'pending', verified_at: iso(d.verified), created_at: iso(d.created),
    failing_since: d.suspended ? iso(Date.now() - 4 * DAY) : null, reason: d.suspended ? { code: 'dns_not_pointed', message: `${d.hostname} is a CNAME to old.example.net: add a CNAME record to ${a.slug}.${DOMAIN}, wait for DNS to update, and verify again.` } : null,
    dns_instructions: {
      txt: { type: 'TXT', host: `_platinum-verify.${d.hostname}`, value: `pt-verify=${d.id.slice(4)}${a.id.slice(-4)}` },
      cname: { type: 'CNAME', host: d.hostname, target: `${a.slug}.${DOMAIN}` }, is_apex: apex,
      apex_note: apex ? 'An apex domain cannot hold a CNAME at most DNS providers. Use your provider\'s CNAME flattening or ALIAS/ANAME record to the target, or A/AAAA records to the same addresses the target resolves to.' : null,
    },
  };
}
function domainsWrite(a: MockApp, method: string, rest: string, body: any, now: number): any {
  const list = (a.domains ??= []);
  if (method === 'POST' && !rest) {
    const host = String(body?.hostname ?? '').toLowerCase();
    if (list.some((d) => d.hostname === host)) return refuse(409, 'domain_exists', `${host} is already added to this app`);
    if (list.length >= 10) return new MockReply(429, { error: 'an app can have at most 10 custom domains', code: 'domain_limit_exceeded', max: 10 });
    const d = { id: `dom_dev${Math.random().toString(36).slice(2, 8)}`, hostname: host, created: now, verified: null, tries: 0 };
    list.push(d);
    return new MockReply(201, domainView(a, d));
  }
  const [did, verb] = rest.split('/');
  const d = list.find((x) => x.id === did);
  if (!d) return refuse(404, 'not_found', 'domain not found');
  if (method === 'DELETE' && !verb) { a.domains = list.filter((x) => x !== d); return { id: d.id, deleted: true }; }
  if (method === 'POST' && verb === 'verify') {
    const dns = domainView(a, d).dns_instructions;
    if ((!d.verified || d.suspended) && ++d.tries < 2) return new MockReply(422, { error: `no TXT record "${dns.txt.value}" at ${dns.txt.host} yet. Add it, wait for DNS to update, and verify again.`, code: 'txt_missing', dns_instructions: dns });
    d.verified ??= now; d.suspended = false;
    return domainView(a, d);
  }
  return refuse(404, 'not_found', 'The dev tools mock has no such action.');
}

/* ── alerts ───────────────────────────────────────────────────────────────── */

type Alert = { on: boolean; threshold: number | null; for_minutes: number | null; email: boolean; webhook: boolean };
const alertOf = (on: boolean, for_minutes: number | null = null, threshold: number | null = null): Alert => ({ on, threshold, for_minutes, email: true, webhook: true });
const ALERTS: Record<string, Alert & { unit?: string }> = {
  app_down: alertOf(true, 2), deploy_failed: alertOf(true), cpu: { ...alertOf(false, 10, 90), unit: '%' }, memory: { ...alertOf(false, 10, 90), unit: '%' }, disk: { ...alertOf(false, 10, 80), unit: '%' },
};
const told = (at: number, email: number, webhook: number, of = 'fired') => [['email', email, 'no_mail'], ['webhook', webhook, 'nobody']].map(([channel, sent, skipped]) => ({ channel, of, at: iso(at), to: sent, sent, skipped: sent ? null : skipped }));
function alertEvents(a: MockApp, now: number) {
  const event = (kind: string, fired: number, resolved: number | null, more = {}) => ({
    id: `ale_dev${a.id.slice(-4)}${kind}${Math.round((now - fired) / MIN)}`, kind, ref: null, fired_at: iso(fired), resolved_at: iso(resolved), resolution: resolved == null ? null : 'recovered', value: null, limit: null, detail: null, notices: told(fired, 2, 1), ...more,
  });
  const failed = a.dpls.filter((d) => ended(d, now) && d.start != null && d.cancelled == null && d.outcome !== 'live').map((d) => {
    const end = plan(d).end, next = a.dpls.find((x) => x.seq > d.seq && succeeded(x, now));
    return event('deploy_failed', end, next ? plan(next).end : null, { ref: dplId(a, d.seq), detail: errorFor(a, d).message });
  });
  const past = a.health !== 'unhealthy' ? [] : [
    event('app_down', now - 12 * MIN, null, { detail: `${a.healthPath} on port ${a.port} answered 503` }),
    event('cpu', now - 5 * DAY, now - 5 * DAY + 21 * MIN, { value: 96.4, limit: 90, notices: told(now - 5 * DAY, 2, 0) }),
    event('disk', now - 8 * DAY, now - 8 * DAY + 3 * HOUR, { value: 83, limit: 80, resolution: 'off' }),
    event('app_down', now - 9 * DAY, now - 9 * DAY + 6 * MIN, { detail: 'connection refused', resolution: 'stopped', notices: told(now - 9 * DAY, 0, 0) }),
    event('cpu', now - 11 * DAY, now - 11 * DAY + 14 * MIN, { value: 91, limit: 90, resolution: 'asleep' }),
  ];
  return [...failed, ...past].sort((x, y) => Date.parse(y.fired_at!) - Date.parse(x.fired_at!)).slice(0, 50);
}
// A static site runs in no VM: nothing of it can be down, or full.
const alertKinds = (a: MockApp) => Object.keys(ALERTS).filter((k) => k === 'deploy_failed' || a.source.kind !== 'static');
function alertView(a: MockApp, kind: string, now: number) {
  const set = a.alerts?.[kind], x = { ...ALERTS[kind], ...set }, open = x.on ? alertEvents(a, now).find((e) => e.kind === kind && !e.resolved_at) : undefined;
  // An app that is down measures nothing.
  const known = !!liveOf(a, now) && (kind === 'deploy_failed' || a.health === 'healthy');
  return { kind, unit: null, ...x, is_default: !set, state: !x.on ? 'off' : open ? 'firing' : known ? 'ok' : 'no_data', since: open?.fired_at ?? null, value: open?.value ?? null };
}

/* ── pull request previews ────────────────────────────────────────────────── */

const pulls = (over: Partial<NonNullable<MockApp['pulls']>> = {}): NonNullable<MockApp['pulls']> => ({ on: true, env: {}, build: {}, all: [], ...over });
const WAITS = {
  turn: 'It is in line: what came before it starts first.', at_work: 'An organization has one preview deployed at a time, and one is being deployed now.',
  day_deploys: 'Previews of the organization were deployed 100 times in the last 24 hours, which is the most they can be.',
};
/** By app: number, title, branch, minutes ago, and what became of it. */
type Became = 'live' | 'asleep' | 'building' | 'build' | 'health' | 'cancelled' | 'waits' | 'day_deploys' | 'deleted';
const PULLS: Record<string, Array<[number, string | null, string, number, Became]>> = {
  'docs-site': [
    [231, 'Show the version in the footer', 'footer-version', 1, 'building'], [228, 'Search: rank exact matches first', 'search-exact', 6, 'live'], [226, 'Explain how to move a domain without downtime, with a table of what each provider calls the records', 'guide/domains', 34, 'live'],
    [224, 'Bump the framework to 16.4', 'deps/framework', 52, 'build'], [221, null, 'fix-anchor-links', 95, 'health'], [219, 'New start page', 'start-page', 3 * 60, 'asleep'], [212, 'Dark code blocks', 'code-dark', 26 * 60, 'asleep'], [208, 'Drop the old guides', 'old-guides', 30 * 60, 'cancelled'],
    [229, 'Add a changelog feed', 'changelog-feed', 5, 'waits'], [230, 'Fix two typos', 'typos', 3, 'waits'], [227, 'Table of contents on phones', 'toc-phone', 2, 'waits'], [187, 'Try another editor', 'editor-trial', 15 * 24 * 60, 'deleted'],
  ],
  admin: [[64, 'Export users as CSV', 'users-csv', 4 * 60, 'live']],
  'worker-ui': [[18, 'Retry button for failed jobs', 'retry', 40, 'live'], [21, 'Group jobs by queue', 'by-queue', 25, 'day_deploys'], [22, 'Shorter job names', 'names', 12, 'waits']],
};
/** The app that is the preview of a pull request. */
const previewApp = (i: number, now: number, a: MockApp, p: Pull, past: Past[], asleep = false) => seed(i, now, {
  slug: `${a.slug}-pr-${p.number}-${shaOf(p.number).slice(0, 8)}`, of: { app: a.id, number: p.number }, source: { ...a.source, ref: p.branch } as Source, age: now - p.at, autoDeploy: false,
  port: a.port, healthPath: a.healthPath, cpu: a.cpu, ramMb: a.ramMb, diskGb: a.diskGb, region: a.region, env: a.pulls!.env, access: a.access, accessSecret: a.accessSecret, ports: a.ports, sleepAfter: 15, asleep,
}, past);
function withPulls(list: MockApp[], now: number): MockApp[] {
  const all = [...list];
  for (const a of list) for (const [k, [number, title, branch, ago, became]] of (PULLS[a.slug] ?? []).entries()) {
    const at = ago * MIN, p: Pull = { number, title, branch, author: pick(AUTHORS, k), at: now - at, waits: became === 'waits' || became === 'day_deploys', ...(became === 'day_deploys' ? { limit: became } : {}) };
    a.pulls!.all.push(p);
    if (p.waits || became === 'deleted') continue;
    const before: Past = { at: at + 5 * HOUR, end: 'live' };
    all.push(previewApp(all.length, now, a, p, became === 'building' ? [{ at, start: now - 20 * S, took: { ...FAST, build: 3 * MIN } }]
      : became === 'build' ? [{ at, end: 'failed', outcome: 'build' }, before] : became === 'health' ? [{ at, end: 'failed', outcome: 'health' }] : became === 'cancelled' ? [{ at, end: 'cancelled' }] : [{ at, end: 'live' }], became === 'asleep'));
  }
  return all;
}

const previewOf = (a: MockApp, p: Pull) => store().find((x) => x.of?.app === a.id && x.of.number === p.number);
const line = (a: MockApp) => a.pulls!.all.filter((p) => p.waits).sort((x, y) => x.at - y.at);
function pullView(a: MockApp, p: Pull, now: number) {
  const x = previewOf(a, p), v = x && appView(x, now), d = x?.dpls.at(-1), first = line(a)[0], code = p.limit ?? (p === first && !first.limit ? 'at_work' : 'turn');
  return {
    number: p.number, url: `${(a.source as { repo: string }).repo.replace(/\.git$/, '')}/pull/${p.number}`, title: p.title, author: p.author, branch: p.branch, sha: d?.commit?.sha ?? shaOf(p.number), updated_at: iso(p.at),
    preview: x && v ? { id: x.id, slug: x.slug, url: v.url, port_urls: v.port_urls, state: v.state, health: v.health, live_sha: liveOf(x, now)?.commit?.sha ?? null, deployment: d ? view(x, d, now) : null } : null,
    waits: p.waits ? { code, message: WAITS[code], until: x ? null : iso(p.at + DAY) } : null, held: !x && !p.waits,
  };
}
function previewsView(a: MockApp, now: number) {
  const { on, moved, env, build, all } = a.pulls ??= pulls({ on: false }), next = line(a)[0];
  // One is deployed at a time. Once it has ended the first in line follows, unless that waits for a limit.
  if (next && !next.limit && !all.some((p) => { const x = previewOf(a, p); return x && active(x, now); })) {
    next.waits = false;
    let x = previewOf(a, next);
    if (!x) store().push(x = previewApp(nextIndex(), now, a, next, []));
    enqueue(x, { trigger: 'push' });
  }
  const place = (p: Pull) => (previewOf(a, p) ? 0 : p.waits ? 1 : 2), lacks = (own: Env, its: Env) => Object.keys(own).filter((k) => !(k in its)).sort();
  const day = (24 * a.diskGb * STORAGE[0].usd) / HOURS_PER_MONTH, round = (v: number) => Math.round(v * 1e6) / 1e6;
  return {
    enabled: on && !moved, paused_by: on && moved ? 'moved' : null, runtime_env: env, build_env: build, missing: { runtime_env: lacks(a.env, env), build_env: lacks(a.buildEnv, build) },
    estimate: {
      cpu: a.cpu, ram_mb: a.ramMb, disk_gb: a.diskGb, running_usd_per_hour: round(a.cpu * COMPUTE[0].usd + (a.ramMb / 1024) * COMPUTE[1].usd + day / 24), asleep_usd_per_day: round(day), build_usd_per_minute: BUILDS[0].usd,
      note: "An estimate at today's prices, for a VM of this size. A draft pull request has a preview too, every push builds, and a build that is cancelled is charged for the time it ran. Traffic to the internet is charged besides. There is no monthly maximum.",
    },
    limits: { at_once: Math.min(10, Math.floor(16 / (2 * a.cpu))), organization_at_once: 20, deploys_per_day: 100, build_minutes_per_day: 240, minutes_per_build: 30, sleep_after_minutes: Math.min(a.sleepAfter || 15, 15), keep_days: 14 },
    total: all.length, pull_requests: [...all].sort((x, y) => place(x) - place(y) || (place(x) === 1 ? x.at - y.at : y.at - x.at)).map((p) => pullView(a, p, now)),
  };
}
/** Any number up to 300 is an open pull request. */
function deployByHand(a: MockApp, number: number, now: number) {
  if (!a.pulls?.on || a.pulls.moved) return refuse(409, 'no_preview', 'previews are not turned on for this app');
  if (!number || number > 300) return refuse(404, 'pull_request_not_found', 'the GitHub App has no access to the repository, or there is no pull request of that number');
  let p = a.pulls.all.find((x) => x.number === number);
  if (!p) a.pulls.all.push(p = { number, title: pick(MESSAGES, number).split('\n')[0], branch: `branch-${number}`, author: pick(AUTHORS, number), at: now });
  Object.assign(p, { waits: true, at: now });
  for (const d of previewOf(a, p)?.dpls ?? []) if (!ended(d, now)) d.cancelled = now;
  return new MockReply(202, pullView(a, p, now));
}
function setPreviews(a: MockApp, { enabled, runtime_env, build_env }: any) {
  const was = a.pulls ?? pulls({ on: false });
  a.pulls = { ...was, env: runtime_env ? toEnv(runtime_env, was.env) : was.env, build: build_env ? toEnv(build_env, was.build) : was.build, ...(enabled === undefined ? {} : { on: enabled, moved: false }) };
  if (enabled !== false) return;
  STORE = store().filter((x) => x.of?.app !== a.id);
  a.pulls.all = [];
}

const refuse = (status: number, code: string, error: string) => new MockReply(status, { error, code });
const PROD = process.env.NODE_ENV === 'production';

export function mockApps(path: string, url: URL, live: any, count: number): any | undefined {
  void live;
  if (PROD) return undefined;
  const now = Date.now(), p = path.replace(/\/+$/, '');
  const list = store().filter((a) => !a.of).slice(0, Math.max(1, count));
  if (p === '/v1/apps') {
    const views = list.map((a) => appView(a, now)), limit = Number(url.searchParams.get('limit')), from = Number(url.searchParams.get('cursor'));
    return limit ? { apps: views.slice(from, from + limit), next_cursor: from + limit < views.length ? String(from + limit) : null } : views;
  }
  if (p === '/v1/apps/connections') return { connections: connections(now), github_app: { configured: true, slug: 'platinum-dev', install_path: '/v1/apps/github/install' } };
  if (p === '/v1/apps/deployments') {
    const all = list.flatMap((a) => a.dpls.map((d) => ({ ...view(a, d, now), app: (({ id, slug, name, state }) => ({ id, slug, name, state }))(appView(a, now)) })))
      .sort((x: any, y: any) => Date.parse(y.createdAt) - Date.parse(x.createdAt));
    const limit = Number(url.searchParams.get('limit')), from = Number(url.searchParams.get('cursor'));
    return limit ? { deployments: all.slice(from, from + limit), next_cursor: from + limit < all.length ? String(from + limit) : null } : all.slice(0, 100);
  }
  const repos = p.match(/^\/v1\/apps\/connections\/([^/]+)\/repos$/);
  if (repos) {
    const q = (url.searchParams.get('q') ?? '').toLowerCase(), size = q ? 1000 : 100, from = (Number(url.searchParams.get('cursor') ?? 1) - 1) * 100;
    const all = REPOS[repos[1]] ?? [], to = from + size;
    return { repos: all.slice(from, to).filter((r) => r.full_name.includes(q)), next_cursor: to < all.length ? String(to / 100 + 1) : null };
  }

  const dom = p.match(/^\/v1\/apps\/([^/]+)\/domains$/);
  if (dom) { const a = store().find((x) => x.id === dom[1]); return a ? (a.domains ?? []).map((d) => domainView(a, d)) : refuse(404, 'not_found', 'app not found'); }
  const alerts = p.match(/^\/v1\/apps\/([^/]+)\/alerts$/);
  if (alerts) {
    const a = store().find((x) => x.id === alerts[1]);
    return a ? { alerts: alertKinds(a).map((k) => alertView(a, k, now)), events: alertEvents(a, now), channels: { email: true, webhook: true } } : refuse(404, 'not_found', 'app not found');
  }
  const saved = p.match(/^\/v1\/apps\/([^/]+)\/(logs\/search|logs\/summary|requests)$/);
  if (saved) { const a = store().find((x) => x.id === saved[1]); return a ? (saved[2] === 'requests' ? requestCounts : saved[2] === 'logs/search' ? savedLogs : logSummary)(observed(a, now), url.searchParams, now) : refuse(404, 'not_found', 'app not found'); }
  const traced = p.match(/^\/v1\/apps\/([^/]+)\/traces(?:\/([^/]+))?$/);
  if (traced) { const a = store().find((x) => x.id === traced[1]); return a ? (traced[2] ? mockTrace(observed(a, now), traced[2], now) : mockTraces(observed(a, now), url.searchParams, now)) : refuse(404, 'not_found', 'app not found'); }
  const previews = p.match(/^\/v1\/apps\/([^/]+)\/previews$/);
  if (previews) { const a = store().find((x) => x.id === previews[1]); return a ? previewsView(a, now) : refuse(404, 'not_found', 'app not found'); }
  const m = p.match(/^\/v1\/apps\/([^/]+)(?:\/(deployments|logs|metrics)(?:\/([^/]+)(\/logs)?)?)?$/);
  if (!m) return undefined;
  const a = store().find((x) => x.id === m[1]);
  if (!a) return refuse(404, 'not_found', 'app not found');
  const base = appView(a, now);
  const rows = [...a.dpls].reverse().map((d) => view(a, d, now));
  if (!m[2]) {
    const hook = a.source.kind === 'git' ? { path: `/v1/apps/${a.id}/git-push`, secret: 'mock-webhook-secret', content_type: 'application/json', events: ['push'], via_github_app: a.source.connection_id === 'gc_dev1' } : undefined;
    const live = liveOf(a, now), of = store().find((x) => x.id === a.of?.app);
    return { ...base, ...(a.of ? { preview_of: { app_id: a.of.app, app_slug: of?.slug ?? null, pull_request: a.of.number } } : {}),
      ...(a.source.kind === 'git' ? { github_access: { pushes: 'yes', commit_statuses: 'yes', pull_requests: a.pulls?.denied ? 'no' : 'yes', approve_url: null } } : {}), skipped_push: a.leftOut ?? null, deployments: rows, git_webhook: hook, vms: live && !a.stopped ? vmIds(a, live.seq).map((id) => ({ id, state: a.asleep && a.sleepAfter ? 'stopped' : 'running', health: a.health, detail: a.health === 'unhealthy' ? `${a.healthPath} answered 503` : null })) : [] };
  }
  if (m[2] === 'metrics') return metrics(a, url.searchParams, now);
  if (m[2] === 'logs') {
    if (base.state === 'sleeping') return new MockReply(409, { error: 'the app is sleeping', code: 'not_running', state: 'sleeping' });
    return base.currentSandboxId ? { logs: runtimeLog(a, now), exit_code: 0 } : refuse(409, 'no_live_vm', 'app has no live VM');
  }
  if (!m[3]) return rows;
  const d = a.dpls.find((x) => dplId(a, x.seq) === m[3]);
  if (!d) return refuse(404, 'not_found', 'deployment not found');
  const text = dplLog(a, d, now);
  if (!m[4]) return { ...view(a, d, now), build_logs: text };
  const cursor = Math.min(Math.max(0, Number(url.searchParams.get('cursor')) || 0), text.length);
  return { text: text.slice(cursor), cursor: text.length, done: ended(d, now) };
}

/* ── writes ───────────────────────────────────────────────────────────────── */

const toEnv = (body: any, before: Env): Env => {
  // The contract: a value sets it, { keep: true } keeps a stored one, null removes it, and an absent secret is kept.
  const out: Env = Object.fromEntries(Object.entries(before).filter(([, v]) => v.secret));
  for (const [k, v] of Object.entries<any>(body ?? {})) {
    if (v === null) delete out[k];
    else if (v.keep) { if (before[k]) out[k] = before[k]; } else out[k] = v.secret ? sealed : plain(String(v.value));
  }
  return out;
};
const toSource = (s: any): Source => { if (s?.kind !== 'git' && s?.kind !== 'image') return s; const { token, ...rest } = s; return s.kind === 'git' ? { ...rest, has_token: !!token } : { ...rest, ...(rest.username ? { has_token: true } : {}) }; };

export function mockAppsWrite(method: string, path: string, body: any): any {
  if (PROD) return undefined;
  const now = Date.now(), p = path.replace(/\/+$/, '');
  if (method === 'POST' && p === '/v1/apps') {
    if (store().some((a) => a.slug === body?.slug)) return refuse(409, 'slug_taken', `slug '${body.slug}' already in use in this org`);
    const a = seed(nextIndex(), now, {
      slug: body.slug, name: body.name ?? null, source: toSource(body.source), port: body.port ?? 8080, healthPath: body.health_path || (body.access_mode !== 'none' || body.port ? '/' : null), healthCmd: body.health_cmd ?? null, startLimit: body.start_timeout_minutes ?? null, releaseLimit: body.release_timeout_minutes ?? null, age: 0,
      cpu: body.cpu ?? 2, ramMb: body.ram_mb ?? 2048, diskGb: body.disk_gb ?? 4, region: body.region ?? 'eu-west', env: toEnv(body.runtime_env, {}), vms: body.replicas ?? 1, sleepAfter: body.sleep_after_minutes || null, volumes: body.volumes ?? {}, ports: body.ports ?? {}, access: body.access_mode ?? 'public', accessSecret: body.access_secret ?? null,
    }, []);
    a.buildEnv = toEnv(body.build_env, {});
    store().unshift(a);
    const d = enqueue(a, { trigger: 'create' });
    return new MockReply(201, { ...appView(a, now), deployment: brief(a, d, now) });
  }
  const dom = p.match(/^\/v1\/apps\/([^/]+)\/domains(?:\/(.+))?$/);
  if (dom) { const a = store().find((x) => x.id === dom[1]); return a ? domainsWrite(a, method, dom[2] ?? '', body, now) : refuse(404, 'not_found', 'app not found'); }
  const alert = p.match(/^\/v1\/apps\/([^/]+)\/alerts\/([^/]+)$/);
  if (alert) {
    const a = store().find((x) => x.id === alert[1]), kind = alert[2];
    if (!a || !alertKinds(a).includes(kind)) return refuse(404, 'not_found', a ? 'no such alert' : 'app not found');
    const { [kind]: was, ...rest } = a.alerts ?? {};
    a.alerts = method === 'DELETE' ? rest : { ...rest, [kind]: { ...was, ...body } };
    return alertView(a, kind, now);
  }
  const hand = p.match(/^\/v1\/apps\/([^/]+)\/previews\/(\d+)\/deploy$/);
  if (hand) { const a = store().find((x) => x.id === hand[1]); return a ? deployByHand(a, Number(hand[2]), now) : refuse(404, 'not_found', 'app not found'); }
  const hooked = p.match(/^\/v1\/apps\/([^/]+)\/deploy-hook$/), of = hooked && store().find((x) => x.id === hooked[1]);
  if (of && method === 'POST') { of.hookMade = now; return new MockReply(201, { path: `/v1/apps/${of.id}/deploy-hook/run?key=mock-key-shown-once`, created_at: iso(now) }); }
  if (of && method === 'DELETE') { of.hookMade = undefined; return { deploy_hook: null }; }
  const m = p.match(/^\/v1\/apps\/([^/]+)(?:\/(deploy|rollback|stop|start|restart)|\/deployments\/([^/]+)\/cancel)?$/);
  if (!m) return refuse(404, 'not_found', 'The dev tools mock has no such action.');
  const a = store().find((x) => x.id === m[1]);
  if (!a) return refuse(404, 'not_found', 'app not found');
  advance(a, now);
  const answer = (d: Dpl, more = {}) => new MockReply(202, { queued: true, ...more, deployment: brief(a, d, now) });

  if (m[3]) {
    const d = a.dpls.find((x) => dplId(a, x.seq) === m[3]);
    if (!d) return refuse(404, 'not_found', 'deployment not found');
    if (ended(d, now) || (d.start != null && d.outcome === 'live' && plan(d).at.switch.from <= now)) return refuse(409, 'not_cancellable', 'This deployment is already switching traffic.');
    d.cancelled = now; advance(a, now);
    return new MockReply(202, { deployment: { id: dplId(a, d.seq), seq: d.seq, status: 'cancelled' }, ...mayHaveRun([d]) });
  }
  // Deleting, stopping and rolling back end whatever is queued or running.
  const endPending = () => { const on = a.dpls.filter((d) => !ended(d, now)); for (const d of on) d.cancelled = now; return mayHaveRun(on); };
  if (method === 'DELETE' && !m[2]) { STORE = store().filter((x) => x !== a); return { id: a.id, state: 'deleted', ...endPending() }; }
  if (method === 'PATCH' && !m[2]) {
    const shape = () => JSON.stringify([a.source, a.port, a.healthPath, a.cpu, a.ramMb, a.diskGb, a.env, a.buildEnv, a.volumes ?? {}, a.releaseCmd ?? null, a.startCmd ?? null, a.ports ?? {}, a.healthCmd ?? null]), before = shape();
    if (body.access_mode !== undefined || body.access_secret !== undefined) {   // applied live, by the API's rules
      const mode = body.access_mode ?? a.access ?? 'public', open = mode === 'public' || mode === 'none', secret = open ? null : body.access_secret ?? a.accessSecret ?? null;
      if (open && body.access_secret) return refuse(400, 'access_secret_unused', "an access secret needs access_mode 'password' or 'token'");
      if (!open && !secret) return refuse(400, 'access_secret_required', `access_mode '${mode}' needs an access_secret`);
      a.access = mode; a.accessSecret = secret;
    }
    if (body.name !== undefined) a.name = body.name;
    if (body.auto_deploy !== undefined) a.autoDeploy = body.auto_deploy;
    if (body.health_allow_auth !== undefined) a.allowAuth = body.health_allow_auth;
    if (body.autoscale !== undefined) a.scale = body.autoscale;
    if (body.replicas !== undefined) a.vms = body.replicas;
    if (body.watch_paths) { a.watch = body.watch_paths; a.leftOut = null; }
    if (a.scale) a.vms = Math.min(a.scale.max, Math.max(a.scale.min, a.vms ?? 1));
    if (body.sleep_after_minutes !== undefined) { a.sleepAfter = body.sleep_after_minutes || null; if (!a.sleepAfter) a.asleep = false; }   // applied live, no release
    if (body.source) a.source = toSource(body.source.kind === 'image' && a.source.kind === 'image' ? { image: a.source.image, ...body.source } : body.source);
    for (const [k, f] of [['port', 'port'], ['health_path', 'healthPath'], ['cpu', 'cpu'], ['ram_mb', 'ramMb'], ['disk_gb', 'diskGb']] as const) if (body[k] != null) (a as any)[f] = body[k];
    if (body.build_env) a.buildEnv = toEnv(body.build_env, a.buildEnv);
    if (body.runtime_env) a.env = toEnv(body.runtime_env, a.env);
    if (body.volumes !== undefined) a.volumes = body.volumes || {};
    if (body.release_cmd !== undefined) a.releaseCmd = body.release_cmd;
    if (body.start_cmd !== undefined) a.startCmd = body.start_cmd;
    if (body.health_path === null) a.healthPath = null;
    if (body.health_cmd !== undefined) a.healthCmd = body.health_cmd;
    if (body.start_timeout_minutes !== undefined) a.startLimit = body.start_timeout_minutes;   // the next release has it
    if (body.release_timeout_minutes !== undefined) a.releaseLimit = body.release_timeout_minutes;
    if (body.ports !== undefined) a.ports = body.ports ?? {};
    if (body.previews) setPreviews(a, body.previews);
    const d = before !== shape() && liveOf(a, now) ? enqueue(a, { trigger: body.runtime_env || body.build_env ? 'env' : 'manual' }) : null;
    return { ...appView(a, now), redeploy_queued: !!d, ...(d ? { deployment: brief(a, d, now) } : {}) };
  }
  if (m[2] === 'deploy') { a.autoDeploy = a.source.kind === 'git'; return answer(enqueue(a, { trigger: 'manual' })); }
  if (m[2] === 'rollback') {
    const to = a.dpls.find((d) => dplId(a, d.seq) === body?.to_deployment_id || d.seq === body?.to_release);
    if (!to) return refuse(409, 'no_rollback_target', 'no rollback target with a built template');
    const ran = endPending();
    a.autoDeploy = false; a.source = to.source; a.env = to.env; a.releaseCmd = to.cmd; a.startCmd = to.startCmd; a.ports = to.ports; Object.assign(a, to.asked);
    return answer(enqueue(a, { trigger: 'rollback', reused: to.reused ?? to.seq, source: to.source, commit: to.commit, env: to.env, outcome: 'live', took: { ...FAST, build: 0 } }), { rolling_back_to: to.seq, ...ran });
  }
  const ran = m[2] === 'stop' ? endPending() : {};
  a.stopped = m[2] === 'stop'; a.asleep = false;
  if (m[2] !== 'stop') { a.booted = now; a.health = 'healthy'; }
  return { id: a.id, op: m[2], state: appView(a, now).state, ...ran };
}

const mayHaveRun = (ds: Dpl[]) => (ds.some(sent) ? { release_cmd_may_have_run: true } : {});
function brief(a: MockApp, d: Dpl, now: number) { const v = view(a, d, now); return { id: v.id, seq: v.seq, status: v.status }; }
