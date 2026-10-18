// What each suite runs: the harness, its parameters per profile, how long it
// may take, how to find what it created (for the cleanup sweep), and how its
// RESULT becomes flat metrics. Gates live in gates.ts.
//
// Profiles:
//   quick    (default; local runs and workflow_dispatch) small enough to run
//            beside other people's work on the shared Development lane
//   nightly  the plan doc's gate parameters (docs/internal/volume-node-share-plan.md)
//
// An env var set in the caller's environment overrides a profile's value
// (`N=50 bun verify/bench/run.ts --suite swarm-city`), so every harness keeps
// its own CLI and env contract.
import { join } from 'node:path';
import { REPO_DIR } from './lib.ts';

const FANOUT = join(REPO_DIR, 'verify/good-volumes/e2e/fanout');
const SWARM = join(REPO_DIR, 'verify/good-volumes/e2e/swarm');

export type Profile = 'quick' | 'nightly';
export type Step = { harness: string; params: Record<string, string>; /** Extra env computed from the previous step's RESULT. */ from?: (prev: any) => Record<string, string> };
export type Suite = {
  name: string;
  what: string;
  /** Runs in bench-dev.yml (everything except what needs ssh to hosts). */
  ci: boolean;
  /** Prefix of the run id the harness names its sandboxes and volumes after (`<prefix>-<base36 ms>`). */
  prefix: string;
  timeoutMin: Record<Profile, number>;
  steps: Record<Profile, Step[]>;
  /** RESULT → the object flatten() turns into metrics (arrays keyed by name, noise dropped). */
  shape?: (r: any) => any;
  /** Volumes a harness leaves on purpose (named in its RESULT): the runner deletes them. */
  leftovers?: (r: any) => string[];
  /** The params that make two runs comparable (baselines.json key). */
  baselineKey?: (p: Record<string, string>) => string;
  /** Metrics the report charts besides the gated ones. */
  charts?: string[];
};

const one = (harness: string, quick: Record<string, string>, nightly: Record<string, string> = quick) =>
  ({ quick: [{ harness, params: quick }], nightly: [{ harness, params: nightly }] });

const drop = (r: any, ...keys: string[]) => { const o = { ...r }; for (const k of keys) delete o[k]; return o; };
const byName = (xs: any[] | undefined, key = 'name') => Object.fromEntries((xs ?? []).map((x) => [x[key], x]));

export const SUITES: Suite[] = [
  {
    name: 'node-share',
    what: 'Same-node visibility on one host (P1d): 8 children in ping pairs over a share:"node" volume; flock, rename, content.',
    ci: true, prefix: 'ns',
    timeoutMin: { quick: 20, nightly: 30 },
    steps: one(`${FANOUT}/node-share.ts`,
      { PAIRS: '1', N: '4', R: '100', K: '100', TEMPLATE: 'ns-python' },
      { PAIRS: '1', N: '8', R: '300', K: '200', TEMPLATE: 'ns-python' }),
    shape: (r) => drop(r, 'children', 'parent', 'parent_mount'),
    baselineKey: (p) => `N=${p.N},R=${p.R}`,
    charts: ['rtt_ms.p50', 'rtt_ms.p99'],
  },
  {
    name: 'node-share-xnode',
    what: 'Cross-node visibility (P2; GATE=p3 for P3): a writer and a reader on each of two hosts, each host on its own replica; convergence, contested writes.',
    ci: true, prefix: 'nsx',
    timeoutMin: { quick: 25, nightly: 35 },
    steps: one(`${FANOUT}/node-share-xnode.ts`,
      { R: '60', GAP: '200', CONTESTED: '10', TEMPLATE: 'ns-python', GATE: 'p2' },
      { R: '150', GAP: '200', CONTESTED: '20', TEMPLATE: 'ns-python', GATE: 'p2' }),
    shape: (r) => drop(r, 'attachments', 'clock_offset_ms', 'same_node_sync', 'cross_node_sync', 'pool', 'seq_pump', 'participants'),
    charts: ['cross_node_ms.p90', 'same_node_ms.p50', 'converge_s'],
  },
  {
    name: 'swarm-city',
    what: "Swarm load test: N sandboxes on one share:\"node\" volume build a city together (Archil's 704-sandbox demo); launch, built, correctness, share.",
    ci: true, prefix: 'city',
    timeoutMin: { quick: 20, nightly: 45 },
    steps: one(`${SWARM}/city.ts`, { N: '20', CONC: '20', ATTACH: 'hot' }, { N: '704', CONC: '96', ATTACH: 'hot' }),
    shape: (r) => ({ ...drop(r, 'collaboration', 'render', 'observer_clock', 'volume_id', 'git', 'api', 'template', 'suite', 'run', 'at', 'hosts'), hosts_used: Object.keys(r.hosts ?? {}).length }),
    // Runs before ATTACH existed mounted at create.
    baselineKey: (p) => `N=${p.N},ATTACH=${p.ATTACH ?? 'create'}`,
    charts: ['launch.ms', 'built.half_ms', 'launch.create_to_running_ms.p99'],
  },
  {
    name: 'node-share-life',
    what: 'Pause → resume (memory snapshot) with a writer holding a file open on the share: alive, flowing, no D state, still node, gapless log.',
    ci: true, prefix: 'nsl',
    timeoutMin: { quick: 20, nightly: 45 },
    steps: one(`${FANOUT}/node-share-life.ts`,
      { MODE: 'pause', CYCLES: '20', ALT: '5', TEMPLATE: 'ns-python' },
      { MODE: 'pause', CYCLES: '100', ALT: '5', TEMPLATE: 'ns-python' }),
    shape: (r) => ({ ...drop(r, 'failures', 'log'), failures: (r.failures ?? []).length }),
    charts: ['pause_ms.p50', 'resume_ms.p50', 'flowing_after_resume_ms.p50'],
  },
  {
    name: 'node-share-restore',
    what: '/snapshot → /restore cycles (a cold boot of a point-in-time disk): the share comes back node, nothing in D, a new writer flows.',
    ci: true, prefix: 'nsl',
    timeoutMin: { quick: 20, nightly: 45 },
    steps: one(`${FANOUT}/node-share-life.ts`,
      { MODE: 'restore', CYCLES: '10', TEMPLATE: 'ns-python' },
      { MODE: 'restore', CYCLES: '50', TEMPLATE: 'ns-python' }),
    shape: (r) => ({ ...drop(r, 'failures', 'log'), failures: (r.failures ?? []).length }),
    charts: ['flowing_after_resume_ms.p50'],
  },
  {
    name: 'node-share-chaos',
    what: 'Host-agent restart on the replica host and a forced drain, with a writer running. Needs ssh to the hosts (SSH_KEY): manual only.',
    ci: false, prefix: 'nsc',
    timeoutMin: { quick: 20, nightly: 20 },
    steps: one(`${FANOUT}/node-share-chaos.ts`, { TEMPLATE: 'ns-python' }),
    shape: (r) => ({ ...drop(r, 'checks', 'host'), checks: { restart_remount_ms: r.checks?.restart_remount_ms, drain_ms: r.checks?.drain_ms } }),
  },
  {
    name: 'parent-children',
    what: 'Private-disk fan-out: one parent, waves of children writing results and reading tasks on shared volumes, parent restart and deletion.',
    ci: true, prefix: 'zg',
    timeoutMin: { quick: 30, nightly: 60 },
    steps: one(`${FANOUT}/parent-children.ts`,
      { N1: '24', N2: '6', X: '12', MIN_SHARED: '12', RAM_MB: '512' },
      { N1: '96', N2: '20', X: '40' }),
    shape: (r) => ({ ...drop(r, 'slow_execs', 'why_503', 'after_restart_mounts', 'child_errors', 'ro_view_missing_keys', 'ro_view_diff', 'ro_view_diff_after_60s'), child_errors: (r.child_errors ?? []).length }),
    baselineKey: (p) => `N1=${p.N1},N2=${p.N2},X=${p.X}`,
    charts: ['wave1.parent_rw_lag_ms.result.p50', 'wave1_s', 'parent_stop_start_ms'],
  },
  {
    name: 'depot-bars',
    what: 'Session-workspace bars (the Depots benchmark on Volumes): turn-end save, restore, first touch, space of forked sessions.',
    ci: true, prefix: 'dv',
    timeoutMin: { quick: 30, nightly: 60 },
    steps: one(`${FANOUT}/depot-bars.ts`,
      { FILES: '12000', RESTORES: '2', SESSIONS: '3' },
      { FILES: '72000', RESTORES: '5', SESSIONS: '10' }),
    shape: (r) => drop(r, 'du', 'space'),
    baselineKey: (p) => `FILES=${p.FILES}`,
    charts: ['save_ms.edit3.p50', 'restore_ms.box_boot_with_workspace.p50', 'restore_ms.first_metadata_walk.p50'],
  },
  {
    name: 'depot-dedup',
    what: 'Dedup of independent installs: depot-indep writes S volumes with the same files in shuffled order, depot-chunks measures dedup at 4 KiB / 64 KiB / 1 MiB; the volumes are deleted after.',
    ci: true, prefix: 'di',
    timeoutMin: { quick: 40, nightly: 60 },
    steps: {
      quick: [
        { harness: `${FANOUT}/depot-indep.ts`, params: { S: '2', FILES: '3000', MODE: 'shuffled' } },
        { harness: `${FANOUT}/depot-chunks.ts`, params: {}, from: (prev) => ({ VOLUMES: (prev?.volumes ?? []).join(',') }) },
      ],
      nightly: [
        { harness: `${FANOUT}/depot-indep.ts`, params: { S: '3', FILES: '10000', MODE: 'shuffled' } },
        { harness: `${FANOUT}/depot-chunks.ts`, params: {}, from: (prev) => ({ VOLUMES: (prev?.volumes ?? []).join(',') }) },
      ],
    },
    // The dedup step's result, with the indep step's logical bytes beside it.
    shape: (r) => ({ per_size: r.per_size, logical: r.logical }),
    leftovers: (r) => r?.volumes ?? [],
    baselineKey: (p) => `S=${p.S},FILES=${p.FILES}`,
    charts: ['per_size.4 KiB.ratio', 'per_size.64 KiB.ratio', 'per_size.1024 KiB.ratio'],
  },
  {
    name: 'cold-attach',
    what: 'Cold-node attach (P4): hot-attach a workspace on the builder host (warm L1), another host (cold), the same host again; walk and full read.',
    ci: true, prefix: 'ca',
    timeoutMin: { quick: 30, nightly: 50 },
    steps: one(`${FANOUT}/cold-attach.ts`, { FILES: '12000' }, { FILES: '72000' }),
    shape: (r) => ({ ...drop(r, 'cases', 'shape'), cases: Object.fromEntries((r.cases ?? []).map((c: any) => [String(c.name).replace(/\d+$/, ''), drop(c, 'name', 'host', 'prewarm')])) }),
    baselineKey: (p) => `FILES=${p.FILES}`,
    charts: ['cases.cold.walk_ms', 'cases.cold.full_read_ms', 'cases.warm.full_read_ms'],
  },
];

export const suite = (name: string) => SUITES.find((s) => s.name === name);

/** `all` = every suite; `ci` = the CI-safe ones; otherwise a comma list. */
export function selectSuites(spec: string): Suite[] {
  if (spec === 'all') return SUITES;
  if (spec === 'ci') return SUITES.filter((s) => s.ci);
  return spec.split(',').map((n) => n.trim()).filter(Boolean).map((n) => {
    const s = suite(n);
    if (!s) throw new Error(`unknown suite ${n}; known: ${SUITES.map((x) => x.name).join(', ')}, all, ci`);
    return s;
  });
}
