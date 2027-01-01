// Runners' background work on the region leader (the runner tables are
// regional), one timer, each task on its own cadence and never overlapping
// itself:
//
//   stale runs        runs whose "completed" never came, read again (runs.ts)      every minute
//   repo id fill      runner_repos rows without GitHub's id ask GitHub, and the     every 10 min
//                     one-row-per-id index is built once rows allow (repoIdFill.ts)
//   repo id backfill  history rows take their repository's id (repoIdBackfill.ts)  every 5 min
//   reconcile         linked installations re-read from GitHub (service.ts)        every 15 min
//   retention         old test results and expired upload tokens (runners/tests)   hourly
//   mining pools      the blocklist's hosts re-resolved (blocklist.ts)             hourly
//   trace retention   start trace spans past their keep (trace.ts)                 hourly
//   cache upload lag  orgs whose shared-cache uploads to S3 are behind, logged     every minute
//                     once per episode (sharedcache/policy.ts)
//   images            runner image rebuilds asked for, built, boot-checked and     every minute
//                     promoted; stale builds marked, old templates pruned
//                     (images/pipeline.ts)
//   warm templates    per-repository warm templates rebuilt when their inputs     every minute
//                     change, retired and pruned (images/warm.ts)
//   api allowance     API runner VMs' free monthly minutes credited against     every 30 min
//                     what their usage was charged (allowance.ts)
//
// A task running when this process stops leading is told so (its signal
// aborts): a build in flight is then recorded interrupted, never promoted by
// a process that no longer leads.
//
// runOnce runs one task now (the operator's POST /internal/admin/runners/maintenance/:task).

import { runnerAppConfigured } from './github';
import { resolvePools } from './blocklist';
import { ALL_TARGETS, backfillRepoIds } from './repoIdBackfill';
import { ensureRepoIdIndex, fillRepoRowIds } from './repoIdFill';
import { refreshStaleRuns } from './runs';
import { reconcileInstallations } from './service';
import { prune } from './tests/ingest';
import { testsConfig } from './tests/settings';
import { pruneTokens } from './tests/token';
import { checkLag } from './sharedcache/policy';
import { allowancePass } from './allowance';
import { pruneSpans } from './trace';
// The image pipeline reaches the whole API (it builds through the templates
// route); its tasks load it when they run, so reading this table does not.
import type { ImageBackend } from './images/pipeline';
const pipeline = () => import('./images/pipeline');
const warm = () => import('./images/warm');

let backend: ImageBackend | null = null;
const imageBackend = async () => (backend ??= (await pipeline()).platinumBackend());
/** Tests: swap the in-process template and sandbox routes for a fake. */
export const setImageBackend = (b: ImageBackend | null) => { backend = b; };

type Task = { everyMs: number; needsApp: boolean; run: (signal: AbortSignal) => Promise<unknown> };

export const TASKS = {
  'stale-runs': { everyMs: 60_000, needsApp: true, run: () => refreshStaleRuns() },
  'repo-id-fill': { everyMs: 10 * 60_000, needsApp: true, run: async (signal) => ({ ...(await fillRepoRowIds({ signal })), index: await ensureRepoIdIndex() }) },
  'repo-id-backfill': { everyMs: 5 * 60_000, needsApp: false, run: async (signal) => ({ filled: await backfillRepoIds(ALL_TARGETS, { signal, budgetMs: 60_000 }) }) },
  'reconcile': { everyMs: 15 * 60_000, needsApp: true, run: () => reconcileInstallations() },
  'retention': { everyMs: 60 * 60_000, needsApp: false, run: async () => ({ ...(await prune(testsConfig().retentionDays)), tokens: await pruneTokens() }) },
  'mining-pools': { everyMs: 60 * 60_000, needsApp: false, run: async () => ({ addresses: await resolvePools() }) },
  'trace-retention': { everyMs: 60 * 60_000, needsApp: false, run: async (signal) => ({ spans: await pruneSpans(signal) }) },
  'cache-upload-lag': { everyMs: 60_000, needsApp: false, run: async () => ({ behind: await checkLag() }) },
  'images': { everyMs: 60_000, needsApp: false, run: async (signal) => (await pipeline()).cycle(await imageBackend(), signal) },
  'warm-templates': { everyMs: 60_000, needsApp: true, run: async (signal) => { const w = await warm(); return { built: await w.warmCycle(await imageBackend(), w.githubSource(), signal) }; } },
  'api-allowance': { everyMs: 30 * 60_000, needsApp: false, run: () => allowancePass() },
} satisfies Record<string, Task>;
export type TaskName = keyof typeof TASKS;
/**
 * Tasks that build for up to two hours and must stay on the leader: not run
 * from the operator route (which answers on any instance, inline). Their work
 * is asked for with POST /internal/admin/runners/images/rebuild instead.
 */
export const LEADER_ONLY_TASKS: ReadonlySet<TaskName> = new Set<TaskName>(['images', 'warm-templates']);
export const isTask = (s: string): s is TaskName => s in TASKS;

const lastRun = new Map<TaskName, number>();
const running = new Set<TaskName>();

/** Run one task now. Throws what the task throws; a task already running answers { skipped }. */
export async function runOnce(name: TaskName, signal = new AbortController().signal): Promise<unknown> {
  const t: Task = TASKS[name];
  if (t.needsApp && !runnerAppConfigured()) return { skipped: 'the runner GitHub App is not configured' };
  if (running.has(name)) return { skipped: 'already running' };
  running.add(name);
  lastRun.set(name, Date.now());
  try { return await t.run(signal); }
  finally { running.delete(name); }
}

/** The leader's timer: every TICK_MS, each task that is due runs (in the background, logged on failure). */
export function startRunnerMaintenance(leader: () => boolean, tickMs = 30_000): () => void {
  let ac = new AbortController();
  const tick = () => {
    if (!leader()) {
      // What runs now was started while leading: tell it, and start afresh when leading again.
      if (running.size) { ac.abort(); ac = new AbortController(); }
      return;
    }
    const now = Date.now();
    for (const name of Object.keys(TASKS) as TaskName[]) {
      if (running.has(name) || now - (lastRun.get(name) ?? 0) < TASKS[name].everyMs) continue;
      void runOnce(name, ac.signal).catch((e) => console.warn(`[runners] ${name} failed: ${String(e?.message ?? e).slice(0, 300)}`));
    }
  };
  const timer = setInterval(tick, tickMs);
  timer.unref?.();
  return () => { clearInterval(timer); ac.abort(); };
}
