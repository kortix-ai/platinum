import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RunReceipt {
  id: string;
  sha: string;
  ref: string;
  event?: string;
  inputs?: Record<string, unknown>;
  workflows: string[];
  status: 'queued' | 'running' | 'completed';
  conclusion?: 'success' | 'failure' | 'cancelled' | 'abandoned';
  createdAt: string;
  completedAt?: string;
  /** This run executed every leg of the blocking suite (tests.yml) on `sha` and each one passed. */
  testsPassed?: boolean;
  /** This run did NOT execute the suite: it deployed on the receipt of that earlier run. */
  testsReceipt?: string;
  /** Which guest ran which units, when phase 1 used more than one (CI_GUESTS). */
  guests?: Array<{ sandboxId?: string; units: string[]; fallback?: true }>;
}

// ─── test once per SHA ─────────────────────────────────────────────────────
//
// A promotion is a fast-forward: staging and prod deploy the byte-identical
// commit main already deployed. Re-running the blocking suite on each lane
// re-proved nothing and cost ~18 of a deploy's ~22 minutes (2026-10-02: one
// deploy-cp run was 1,323 s, of which the deploy itself was 166 s; api-int
// 286 s, the Go race suite 270 s and api-unit 135 s ran on every lane). The
// suite reads no lane configuration (tests.yml has no `environment:`), so a pass
// on one lane is a pass on all of them.
//
// So the suite runs once per exact SHA. A deploy-cp run of a SHA that already
// has a receipt skips its `tests` job through this variable; without one,
// including on GitHub-hosted runners where it is never set, it runs as before.

/** The workflow variable deploy-cp.yml reads to skip its `tests` job. Set only by the controller, from this ledger. */
export const TESTS_RECEIPT_VAR = 'PT_TESTS_RECEIPT';
/** The commit that receipt's run tested, set beside it: the workflow refuses a receipt that does not name the commit it deploys (infra/scripts/verify-tests-receipt.sh). */
export const TESTS_RECEIPT_SHA_VAR = 'PT_TESTS_RECEIPT_SHA';

/**
 * Whether a run executes a workflow that honours a receipt: deploy-cp.yml and
 * deploy-hosts.yml, the two that gate a deployment on a `tests` job calling
 * tests.yml. Both skip that job when PT_TESTS_RECEIPT is set.
 */
export const honoursTestsReceipt = (workflows: readonly string[]) => workflows.some(w => /(^|\/)deploy-(cp|hosts)\.ya?ml$/.test(w));

/**
 * The newest run that PROVED the blocking suite on exactly this commit, if any.
 *
 * Only `testsPassed: true` counts. That flag is written by this controller
 * only when every leg of tests.yml reported success in that run, and never for
 * a run that itself deployed on a receipt, so a receipt cannot vouch for a
 * receipt. Rows written before the flag existed carry no proof and are not
 * receipts: the first deploy after this change re-runs the suite once.
 */
export function testsReceiptFor(runs: readonly RunReceipt[], sha: string): RunReceipt | undefined {
  if (!/^[0-9a-f]{40}$/.test(sha)) return;
  return runs
    .filter(r => r.sha === sha && r.status === 'completed' && r.conclusion === 'success' && r.testsPassed === true && !r.testsReceipt)
    .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''))[0];
}

// ─── one deployment per promotion ──────────────────────────────────────────
//
// A promotion fast-forwards the lane branch AND dispatches deploy-cp for that
// SHA (promote-*.yml), so the branch push and the dispatch each scheduled a
// full deploy-cp of the same commit (2026-10-02: 8eeda632 + 46184e5d on
// staging, 0e34673c + 34fc5b9e on prod, ~22 min each). Whichever arrives
// second now joins the first.

const canonical = (o: Record<string, unknown> | undefined) => JSON.stringify(Object.entries(o ?? {}).sort(([a], [b]) => a.localeCompare(b)));

/**
 * A queued or running run a dispatch of (workflow, ref, sha) can join instead
 * of scheduling a duplicate: an identical dispatch, or the branch push's run,
 * which only means the same thing when the dispatch asked for nothing but the
 * workflow's defaults. A completed run never joins: a retry must run again.
 */
export function joinableRun(runs: readonly RunReceipt[], q: { sha: string; ref: string; workflow: string; inputs: Record<string, unknown>; defaults?: Record<string, unknown> }): RunReceipt | undefined {
  return runs.find(r => r.sha === q.sha && r.ref === q.ref && r.status !== 'completed' && r.workflows.includes(q.workflow) && (
    (r.event === 'workflow_dispatch' && canonical(r.inputs) === canonical(q.inputs))
    || (r.event === 'push' && q.defaults !== undefined && canonical(q.inputs) === canonical(q.defaults))));
}

/**
 * The dispatch that already runs (or ran successfully) `workflow` for this
 * exact push, if any: the push then leaves that workflow to it. A failed or
 * cancelled dispatch covers nothing, so the push still runs it.
 */
export function dispatchCovering(runs: readonly RunReceipt[], q: { sha: string; ref: string; workflow: string }): RunReceipt | undefined {
  return runs.find(r => r.sha === q.sha && r.ref === q.ref && r.event === 'workflow_dispatch' && r.workflows.includes(q.workflow)
    && (r.status !== 'completed' || r.conclusion === 'success'));
}

// ─── a superseded push leaves no hole ──────────────────────────────────────
//
// A push picks its workflows from the files it changed. Diffing against the
// previous head is wrong when that head's pipeline never ran: two quick pushes
// to main (2026-10-02: 09a03abe api + tests.yml, then ad706896 template.ts
// only) cancelled the first pipeline, and the second, diffed against the
// first, selected only quality + secret-scan. deploy-cp, which only the first
// commit triggered, silently never ran, so Dev never got that code. Same with
// 1f80d781 → 9f72f4a4 earlier that day.
//
// So a push diffs against the newest push on its branch whose pipeline
// SUCCEEDED. Its changes then include every commit whose own pipeline was
// cancelled, superseded, abandoned or FAILED, and each green pipeline covers
// everything since the previous one. A failed one deployed nothing: counting
// it as a base dropped its work the same way (2026-10-20: e9420f20's suite
// failed on a flaky test, "nothing deployed"; the next push, 2f8e9966, diffed
// against it, changed only verify/giga, ran quality checks and deployed
// nothing, so the API fix in e9420f20 never reached Dev).

/**
 * The newest commit on `ref` whose push pipeline succeeded. Cancelled and
 * abandoned runs ran nothing, and a failed one deployed nothing, so none of
 * them count. Dispatches never count either: they run one chosen workflow, not
 * the push's set. Undefined = no such run, and the caller must run the full
 * pipeline.
 */
export function settledPushBase(runs: readonly RunReceipt[], ref: string): string | undefined {
  return runs
    .filter(r => r.ref === ref && r.event === 'push' && r.status === 'completed' && r.conclusion === 'success')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.sha;
}

/**
 * The files a push of `head` to `ref` changed since the last pipeline that ran.
 * `changed: null` (no settled base, or the compare failed or was truncated)
 * means unknown: every workflow the branch triggers runs, never fewer.
 */
export async function pushChanges(
  runs: readonly RunReceipt[], ref: string, head: string,
  compare: (base: string, head: string) => Promise<string[] | null>,
): Promise<{ base?: string; changed: string[] | null }> {
  const base = settledPushBase(runs, ref);
  if (!base) return { changed: null };
  // This exact commit already ran to a verdict: nothing new to run for it.
  if (base === head) return { base, changed: [] };
  return { base, changed: await compare(base, head).catch(() => null) };
}

export class RunLedger {
  constructor(private dir: string) { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  save(run: RunReceipt) {
    if (!/^[a-f0-9]{32}$/.test(run.id)) throw new Error('Invalid run ID');
    const file = join(this.dir, run.id + '.json');
    writeFileSync(file + '.tmp', JSON.stringify(run), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  get(id: string): RunReceipt | undefined {
    if (!/^[a-f0-9]{32}$/.test(id)) return;
    const file = join(this.dir, id + '.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }
  all(): RunReceipt[] { return readdirSync(this.dir).filter(n => /^[a-f0-9]{32}\.json$/.test(n)).map(n => this.get(n.slice(0, -5))!); }
  abandon() {
    for (const run of this.all()) if (run.status !== 'completed') {
      this.save({ ...run, status: 'completed', conclusion: 'abandoned', completedAt: new Date().toISOString() });
    }
  }
}

export function dispatchEnvironment(ref: string, requested?: unknown): string {
  const lane = ({ main: 'Development', staging: 'Staging', prod: 'Production' } as Record<string, string>)[ref];
  if (!lane) throw new Error('Dispatch requires main, staging or prod');
  if (requested !== undefined && String(requested).toLowerCase() !== lane.toLowerCase()) throw new Error('Environment must match the dispatched branch');
  return lane;
}

// A scheduled run fires on the first CI branch (main). It gets that lane's
// GitHub Environment (its vars and secrets) only when one of its jobs names
// that environment, as GitHub gives environment secrets only to such jobs:
// bench-dev.yml (environment: Development) reads PT_BENCH_TOKEN, while
// nightly.yml, which names none, still runs with no lane credentials.
export function scheduleEnvironment(branch: string, jobs: Record<string, Record<string, unknown>> | undefined): string | null {
  const lane = ({ main: 'Development', staging: 'Staging', prod: 'Production' } as Record<string, string>)[branch];
  if (!lane) return null;
  return Object.values(jobs ?? {}).some(j => typeof j.environment === 'string' && j.environment.toLowerCase() === lane.toLowerCase()) ? lane : null;
}

// Promotions hold their guest while waiting for an 8-GiB deployment guest.
// Keep the small orchestration jobs from consuming that deployment capacity.
export function runSize(workflows: string[] | undefined, configured: { cpu?: number; ramMb?: number; diskGb?: number }) {
  if (workflows?.length === 1 && /^\.github\/workflows\/(promote-staging|promote-prod|smoke|bench-dev)\.yml$/.test(workflows[0])) {
    return { ...configured, cpu: Math.min(configured.cpu ?? 2, 2), ramMb: Math.min(configured.ramMb ?? 4096, 4096) };
  }
  return configured;
}

export function dispatchInputs(on: unknown, supplied: Record<string, unknown>): Record<string, unknown> {
  const trigger = typeof on === 'object' && on !== null ? (on as any).workflow_dispatch : undefined;
  if (trigger === undefined) throw new Error('Workflow does not support manual dispatch');
  const definitions = trigger?.inputs ?? {};
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(supplied)) if (!(name in definitions)) throw new Error(`Unknown input: ${name}`);
  for (const [name, def] of Object.entries(definitions) as Array<[string, any]>) {
    let value = supplied[name] ?? def.default;
    if (def.required && (value === undefined || value === '')) throw new Error(`Missing input: ${name}`);
    if (value === undefined) continue;
    if (def.type === 'boolean') {
      if (value === 'true') value = true;
      if (value === 'false') value = false;
      if (typeof value !== 'boolean') throw new Error(`Invalid boolean: ${name}`);
    } else if (typeof value !== 'string' || (def.options && !def.options.includes(value))) throw new Error(`Invalid input: ${name}`);
    out[name] = value;
  }
  return out;
}
