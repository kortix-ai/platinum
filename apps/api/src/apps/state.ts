// apps.state and app_deployments.status: what each means, who may move a
// release where, and the one statement that moves an app's URL.
//
//   release:  queued ─▶ building ─▶ booting ─▶ checking ─▶ live ─▶ superseded
//                │          └───────────┴─────────┴──▶ failed | cancelled
//                └──▶ superseded (a newer one was queued) | cancelled
//
// A release skips the steps it does not need (a template it can reuse, a VM
// still running). Every move is a compare-and-set on the status it leaves, so
// a cancel and the worker can race and exactly one wins.
//
// The release command runs while the status is booting, before the release's
// own VM is made; its step says which part of booting it is in. So it is one of
// the active statuses, and app_deployments_one_active holds through it.
//
// apps is GLOBAL and app_deployments and app_runtime REGIONAL (db/ownership.ts):
// app writes go through dbGlobal, the others through db.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { apps, appDeployments, appRuntime } from './schema';
import type { AppHealth, DeployStep, DeployStepName, ReleaseConfig } from './schema';

export type AppRow = typeof apps.$inferSelect;
export type DeploymentRow = typeof appDeployments.$inferSelect;
export type DeploymentStatus = 'queued' | 'building' | 'booting' | 'checking' | 'live' | 'superseded' | 'failed' | 'cancelled';

/** The worker is on it; at most one per app (app_deployments_one_active). */
export const ACTIVE: readonly DeploymentStatus[] = ['building', 'booting', 'checking'];
/** Not finished: active, or waiting its turn. */
export const PENDING: readonly DeploymentStatus[] = ['queued', ...ACTIVE];

const STEP_NAMES: readonly DeployStepName[] = ['build', 'release', 'boot', 'health', 'switch'];
const pendingStep = (name: DeployStepName): DeployStep => ({ name, status: 'pending', started_at: null, finished_at: null });
export const newSteps = (): DeployStep[] => STEP_NAMES.map(pendingStep);
/** Every step, in order: a release queued before a step existed has none of it yet. */
const allSteps = (steps: DeployStep[]): DeployStep[] =>
  steps.length === STEP_NAMES.length ? steps : STEP_NAMES.map((name) => steps.find((s) => s.name === name) ?? pendingStep(name));

/** `steps` with the named ones moved to a status, stamped as they start and end. */
export function withSteps(steps: DeployStep[], to: Partial<Record<DeployStepName, DeployStep['status']>>, now = new Date()): DeployStep[] {
  const at = now.toISOString();
  return allSteps(steps).map((s) => {
    const status = to[s.name];
    if (!status || status === s.status) return s;
    if (status === 'running') return { ...s, status, started_at: at, finished_at: null };
    if (status === 'done' || status === 'failed') return { ...s, status, started_at: s.started_at ?? at, finished_at: at };
    return { ...s, status };
  });
}

/** How a release's steps read once it ended early: the running one took `as`, the rest never ran. */
export function endedSteps(steps: DeployStep[], as: 'failed' | 'skipped'): DeployStep[] {
  return withSteps(steps, Object.fromEntries(allSteps(steps)
    .filter((s) => s.status === 'running' || s.status === 'pending')
    .map((s) => [s.name, s.status === 'running' ? as : 'skipped'])));
}

export const runningStep = (steps: DeployStep[]): DeployStepName | null => steps.find((s) => s.status === 'running')?.name ?? null;

export type SwitchResult = { ok: true; app: { id: string; slug: string } } | { ok: false; reason: 'deleted' | 'stopped' | 'newer_live' };

/**
 * THE SWITCH: one statement points the app's URL at this release. Refused when
 * the app was deleted or stopped, and when a release with a higher number is already live:
 * whatever order deploys finish in, older code never replaces newer code.
 * Idempotent, so a control plane that died right after it can run it again.
 * A static release has no VM: the URL then serves its site (sandboxProxy.ts).
 * It knows nothing of who holds the release: that is the caller's (worker.ts switchOver).
 */
export async function switchApp(appId: string, d: { id: string; seq: number; sandboxId: string | null; config?: ReleaseConfig | null }, on: Pick<typeof db, 'update' | 'select'> = dbGlobal): Promise<SwitchResult> {
  const c = d.config;
  const moved = await on.update(apps).set({
    currentDeploymentId: d.id, currentSandboxId: d.sandboxId, currentSeq: d.seq, state: 'running', updatedAt: new Date(),
    // A rollback brings its sleep policy with it: until here the release before it
    // slept and woke by its own. One the owner chose in the meantime stays.
    ...(c?.sleep_replaces !== undefined ? {
      sleepAfterMinutes: sql`CASE WHEN ${apps.sleepAfterMinutes} IS NOT DISTINCT FROM ${c.sleep_replaces}::int THEN ${c.sleep_after_minutes ?? null}::int ELSE ${apps.sleepAfterMinutes} END`,
    } : {}),
  }).where(and(eq(apps.id, appId), isNull(apps.deletedAt), sql`COALESCE(${apps.currentSeq}, 0) <= ${d.seq}`,
    sql`(${apps.stoppedAt} IS NULL OR ${apps.currentDeploymentId} = ${d.id})`)).returning({ id: apps.id, slug: apps.slug });
  if (moved[0]) return { ok: true, app: moved[0] };
  const [a] = await on.select({ deletedAt: apps.deletedAt, stoppedAt: apps.stoppedAt }).from(apps).where(eq(apps.id, appId)).limit(1);
  return { ok: false, reason: !a || a.deletedAt ? 'deleted' : a.stoppedAt ? 'stopped' : 'newer_live' };
}

export type AppState = 'created' | 'deploying' | 'running' | 'sleeping' | 'degraded' | 'stopped' | 'failed';

/** What an app's state is, from the facts. The only place that decides it. */
export function appStateOf(f: {
  stopped: boolean;
  /** Its newest release that ran or may run, or null when it never had one. */
  latest: { status: string } | null;
  pending: boolean;
  /** The live VM's state; null = there is no live release, 'gone' = it had a VM that no longer exists. */
  vm: string | null;
  health: AppHealth;
  /** It sleeps when idle (apps.sleep_after_minutes): a stopped VM is then asleep, not down. */
  sleepEnabled?: boolean;
  /** The live release is a static site: it runs with no VM, and never sleeps. */
  isStatic: boolean;
}): AppState {
  if (f.pending) return 'deploying';
  if (f.stopped) return 'stopped';
  if (f.isStatic) return 'running';
  if (f.vm === null) return f.latest?.status === 'failed' ? 'failed' : 'created';
  if (f.sleepEnabled && f.vm === 'stopped' && f.health !== 'unhealthy') return 'sleeping';
  return f.vm === 'running' && f.health !== 'unhealthy' ? 'running' : 'degraded';
}

/**
 * app_runtime.detail while the owner's restart, start or switch to always on is
 * carried out (apps/monitor.ts carryOut): written before the VM is touched, so
 * whatever process looks next goes on with it.
 *   RESTARTING    start it, from its memory if a stop kept one
 *   COLD_RESTART  its memory is to go first: a stop without it, then a start
 */
export const RESTARTING = 'restarting';
export const COLD_RESTART = 'restarting without its memory';
export const isRestarting = (detail: string | null | undefined): boolean => detail === RESTARTING || detail === COLD_RESTART;

/** The live VM's state as appStateOf reads it. */
export async function liveVmState(sandboxId: string | null): Promise<string | null> {
  if (!sandboxId) return null;
  const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return !s || s.deletedAt ? 'gone' : s.state;
}

/**
 * Write the app's state from the facts as they are now. Called after anything
 * that can change it; a refresh that raced another is put right by the next
 * health pass (apps/monitor.ts), which calls it for every app.
 */
export async function refreshAppState(appId: string): Promise<AppState | null> {
  const [a] = await dbGlobal.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).limit(1);
  if (!a) return null;
  const [[pending], [latest], [rt], vm, [live]] = await Promise.all([
    db.select({ id: appDeployments.id }).from(appDeployments)
      .where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, PENDING as string[]))).limit(1),
    db.select({ status: appDeployments.status }).from(appDeployments)
      .where(and(eq(appDeployments.appId, appId), sql`${appDeployments.status} <> 'cancelled'`)).orderBy(desc(appDeployments.seq)).limit(1),
    db.select({ health: appRuntime.health, detail: appRuntime.detail }).from(appRuntime).where(eq(appRuntime.appId, appId)).limit(1),
    liveVmState(a.currentSandboxId),
    db.select({ siteId: appDeployments.siteId }).from(appDeployments).where(eq(appDeployments.id, a.currentDeploymentId ?? '')).limit(1),
  ]);
  const state = appStateOf({
    stopped: !!a.stoppedAt, pending: !!pending, latest: latest ?? null, vm, health: rt?.health ?? 'unknown',
    sleepEnabled: (a.sleepAfterMinutes ?? 0) > 0 && !isRestarting(rt?.detail),
    isStatic: !!live?.siteId,
  });
  if (state !== a.state) {
    await dbGlobal.update(apps).set({ state }).where(and(eq(apps.id, appId), isNull(apps.deletedAt)));
  }
  return state;
}

/** Whether an HTTP status passes the health check. */
export const passes = (status: number, allowAuth: boolean): boolean =>
  (status >= 200 && status < 400) || (allowAuth && (status === 401 || status === 403));
