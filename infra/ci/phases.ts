// Tests first, deploy on the run's own receipt.
//
// A push to main used to run ONE coupled bundle: deploy-cp (whose `tests` job
// calls tests.yml), deploy-hosts (which calls it again), quality and
// secret-scan, all through a single act with --concurrent-jobs 1. Every job ran
// after the previous one: ~1,300-1,900 s, of which the deploy is ~166 s.
//
// Instead the run executes in two phases inside the same guest:
//   1. the blocking suite (tests.yml) and every independent check (uncoupled,
//      no GitHub Environment) as lane units, in parallel;
//   2. only if every leg of the suite passed, the deployment workflows, one
//      after another, with PT_TESTS_RECEIPT set to THIS run, so their own
//      `tests` job is skipped exactly as on a promotion.
// A red or partial suite deploys nothing.
import { honoursTestsReceipt } from './runs.ts';

type Job = Record<string, unknown>;
export type WorkflowDoc = { path: string; doc: { name?: string; jobs?: Record<string, Job> } };

const jobsOf = (w: WorkflowDoc) => Object.values(w.doc.jobs ?? {});
const coupled = (w: WorkflowDoc) => jobsOf(w).some(j => j.needs || typeof j.uses === 'string');
const deploys = (w: WorkflowDoc) => jobsOf(w).some(j => j.environment !== undefined);
/** Whether any of these workflows deploys (a job bound to a GitHub Environment). */
export const deploysAny = (ws: WorkflowDoc[]) => ws.some(deploys);
// deploy-cp rolls the control plane that deploy-hosts verifies before it
// mutates a host, so it goes first.
const DEPLOY_ORDER = [/(^|\/)deploy-cp\.ya?ml$/, /(^|\/)deploy-hosts\.ya?ml$/];
const rank = (path: string) => {
  const i = DEPLOY_ORDER.findIndex(re => re.test(path));
  return i < 0 ? DEPLOY_ORDER.length : i;
};

export interface Phases {
  /** The blocking suite the receipt-honouring workflows call (repo path). */
  tests: string;
  /** Phase 1: the suite plus every independent check, as lane units. */
  checks: string[];
  /** Phase 2, in order, only after the suite is proven: everything else. */
  deploys: string[];
}

/**
 * The two-phase plan for one event's selected workflows, or null when the
 * bundle has no workflow that honours a tests receipt (it then runs as before).
 */
export function planPhases(selected: WorkflowDoc[]): Phases | null {
  const honouring = selected.filter(w => honoursTestsReceipt([w.path]));
  if (!honouring.length) return null;
  // The suite they gate on: the one local workflow their jobs call.
  const calls = new Set(honouring.flatMap(w => jobsOf(w).flatMap(j =>
    typeof j.uses === 'string' && /^\.\/\.github\/workflows\/tests\.ya?ml$/.test(j.uses) ? [j.uses.slice(2)] : [])));
  if (calls.size !== 1) return null;
  const [tests] = calls;
  const isCheck = (w: WorkflowDoc) => w.path !== tests && !coupled(w) && !deploys(w);
  return {
    tests,
    checks: [tests, ...selected.filter(isCheck).map(w => w.path)],
    deploys: selected.filter(w => w.path !== tests && !isCheck(w)).map(w => w.path)
      .map((path, i) => ({ path, i }))
      .sort((a, b) => rank(a.path) - rank(b.path) || a.i - b.i)
      .map(x => x.path),
  };
}
