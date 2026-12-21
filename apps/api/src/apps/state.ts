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
// apps is GLOBAL and app_deployments and app_runtime REGIONAL (db/ownership.ts):
// app writes go through dbGlobal, the others through db.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { apps, appDeployments, appRuntime } from './schema';
import type { DeployStep, DeployStepName } from './schema';

export type AppRow = typeof apps.$inferSelect;
export type DeploymentRow = typeof appDeployments.$inferSelect;
export type DeploymentStatus = 'queued' | 'building' | 'booting' | 'checking' | 'live' | 'superseded' | 'failed' | 'cancelled';

/** The worker is on it; at most one per app (app_deployments_one_active). */
export const ACTIVE: readonly DeploymentStatus[] = ['building', 'booting', 'checking'];
/** Not finished: active, or waiting its turn. */
export const PENDING: readonly DeploymentStatus[] = ['queued', ...ACTIVE];

const STEP_NAMES: readonly DeployStepName[] = ['build', 'boot', 'health', 'switch'];
export const newSteps = (): DeployStep[] => STEP_NAMES.map((name) => ({ name, status: 'pending', started_at: null, finished_at: null }));

/** `steps` with the named ones moved to a status, stamped as they start and end. */
export function withSteps(steps: DeployStep[], to: Partial<Record<DeployStepName, DeployStep['status']>>, now = new Date()): DeployStep[] {
  const at = now.toISOString();
  return (steps.length ? steps : newSteps()).map((s) => {
    const status = to[s.name];
    if (!status || status === s.status) return s;
    if (status === 'running') return { ...s, status, started_at: at, finished_at: null };
    if (status === 'done' || status === 'failed') return { ...s, status, started_at: s.started_at ?? at, finished_at: at };
    return { ...s, status };
  });
}

/** How a release's steps read once it ended early: the running one took `as`, the rest never ran. */
export function endedSteps(steps: DeployStep[], as: 'failed' | 'skipped'): DeployStep[] {
  return withSteps(steps, Object.fromEntries((steps.length ? steps : newSteps())
    .filter((s) => s.status === 'running' || s.status === 'pending')
    .map((s) => [s.name, s.status === 'running' ? as : 'skipped'])));
}

export const runningStep = (steps: DeployStep[]): DeployStepName | null => steps.find((s) => s.status === 'running')?.name ?? null;

export type SwitchResult = { ok: true } | { ok: false; reason: 'deleted' | 'newer_live' };

/**
 * THE SWITCH: one statement points the app's URL at this release. Refused when
 * the app was deleted, and when a release with a higher number is already live:
 * whatever order deploys finish in, older code never replaces newer code.
 * Idempotent, so a control plane that died right after it can run it again.
 */
export async function switchApp(appId: string, d: { id: string; seq: number; sandboxId: string | null }): Promise<SwitchResult> {
  const moved = await dbGlobal.update(apps).set({
    currentDeploymentId: d.id, currentSandboxId: d.sandboxId, currentSeq: d.seq, state: 'running', updatedAt: new Date(),
  }).where(and(eq(apps.id, appId), isNull(apps.deletedAt), sql`COALESCE(${apps.currentSeq}, 0) <= ${d.seq}`)).returning({ id: apps.id });
  if (moved.length) return { ok: true };
  const [a] = await dbGlobal.select({ deletedAt: apps.deletedAt }).from(apps).where(eq(apps.id, appId)).limit(1);
  return { ok: false, reason: !a || a.deletedAt ? 'deleted' : 'newer_live' };
}

/** The switch for a static release: the URL serves its files, and no VM. */
export const switchStaticApp = (appId: string, d: { id: string; seq: number }): Promise<SwitchResult> =>
  switchApp(appId, { id: d.id, seq: d.seq, sandboxId: null });

export type AppState = 'created' | 'deploying' | 'running' | 'degraded' | 'stopped' | 'failed';

/** What an app's state is, from the facts. The only place that decides it. */
export function appStateOf(f: {
  stopped: boolean;
  /** Its newest release that ran or may run, or null when it never had one. */
  latest: { status: string } | null;
  pending: boolean;
  /** The live VM's state; null = there is no live release, 'gone' = it had a VM that no longer exists. */
  vm: string | null;
  health: 'healthy' | 'unhealthy' | 'unknown';
  /** The live release is a static site: it runs with no VM. */
  isStatic?: boolean;
}): AppState {
  if (f.pending) return 'deploying';
  if (f.stopped) return 'stopped';
  if (f.isStatic) return 'running';
  if (f.vm === null) return f.latest?.status === 'failed' ? 'failed' : 'created';
  return f.vm === 'running' && f.health !== 'unhealthy' ? 'running' : 'degraded';
}

/** The live VM's state as appStateOf reads it. */
export async function liveVmState(sandboxId: string | null): Promise<string | null> {
  if (!sandboxId) return null;
  const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return !s || s.deletedAt ? 'gone' : s.state;
}

/** Whether the app's live release is a static site (it has no VM to ask about). */
export async function liveIsStatic(a: Pick<AppRow, 'currentDeploymentId' | 'currentSandboxId'>): Promise<boolean> {
  if (!a.currentDeploymentId || a.currentSandboxId) return false;
  const [d] = await db.select({ source: appDeployments.source }).from(appDeployments).where(eq(appDeployments.id, a.currentDeploymentId)).limit(1);
  return d?.source.kind === 'static';
}

/**
 * Write the app's state from the facts as they are now. Called after anything
 * that can change it; a refresh that raced another is put right by the next
 * health pass (apps/monitor.ts), which calls it for every app.
 */
export async function refreshAppState(appId: string): Promise<AppState | null> {
  const [a] = await dbGlobal.select().from(apps).where(and(eq(apps.id, appId), isNull(apps.deletedAt))).limit(1);
  if (!a) return null;
  const [[pending], [latest], [rt], vm, isStatic] = await Promise.all([
    db.select({ id: appDeployments.id }).from(appDeployments)
      .where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, PENDING as string[]))).limit(1),
    db.select({ status: appDeployments.status }).from(appDeployments)
      .where(and(eq(appDeployments.appId, appId), sql`${appDeployments.status} <> 'cancelled'`)).orderBy(desc(appDeployments.seq)).limit(1),
    db.select({ health: appRuntime.health }).from(appRuntime).where(eq(appRuntime.appId, appId)).limit(1),
    liveVmState(a.currentSandboxId),
    liveIsStatic(a),
  ]);
  const state = appStateOf({ stopped: !!a.stoppedAt, pending: !!pending, latest: latest ?? null, vm, health: rt?.health ?? 'unknown', isStatic });
  if (state !== a.state) {
    await dbGlobal.update(apps).set({ state }).where(and(eq(apps.id, appId), isNull(apps.deletedAt)));
  }
  return state;
}

/** Whether an HTTP status passes the health check. */
export const passes = (status: number, allowAuth: boolean): boolean =>
  (status >= 200 && status < 400) || (allowAuth && (status === 401 || status === 403));
