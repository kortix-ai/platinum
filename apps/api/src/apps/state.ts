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
// apps is GLOBAL and app_deployments, app_vms and app_runtime REGIONAL (db/ownership.ts):
// app writes go through dbGlobal, the others through db.
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { MAX_REPLICAS, apps, appDeployments, appRuntime, appVms, isSite } from './schema';
import type { AppAutoscaleNote, AppHealth, DeployStep, DeployStepName, ReleaseConfig } from './schema';

export type AppRow = typeof apps.$inferSelect;
export type DeploymentRow = typeof appDeployments.$inferSelect;

/** Minutes the app's VM may idle before it sleeps; 0 = always on, as an app without an address is: nobody could wake it. */
export const sleepMinutesOf = (a: Pick<AppRow, 'sleepAfterMinutes' | 'accessMode'>): number =>
  a.accessMode !== 'none' && a.sleepAfterMinutes && a.sleepAfterMinutes > 0 ? a.sleepAfterMinutes : 0;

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

/** Whether a release was live, if only for a while. One superseded while it waited never was; one from before steps were recorded was. */
export const served = (d: Pick<DeploymentRow, 'status' | 'steps'>): boolean =>
  d.status === 'live' || (d.status === 'superseded' && (!d.steps.length || d.steps.some((s) => s.name === 'switch' && s.status === 'done')));

/**
 * Whether a release can be gone back to: it served, and still has its image (the template or the static site it runs).
 * The API offers a rollback by this, and the worker counts by it which old images an app keeps (worker.ts rollbackTargets).
 */
export const restorable = (d: Pick<DeploymentRow, 'status' | 'steps' | 'templateId' | 'siteId' | 'templateDeletedAt'>): boolean =>
  served(d) && !!(d.templateId ?? d.siteId) && !d.templateDeletedAt;

export const runningStep = (steps: DeployStep[]): DeployStepName | null => steps.find((s) => s.status === 'running')?.name ?? null;

export type SwitchResult = { ok: true; app: { id: string; slug: string } } | { ok: false; reason: 'deleted' | 'stopped' | 'newer_live' };

/**
 * THE SWITCH: one statement points the app's URL at this release. Refused when
 * the app was deleted or stopped, and when a release with a higher number is already live:
 * whatever order deploys finish in, older code never replaces newer code.
 * Idempotent, so a control plane that died right after it can run it again.
 * A static release has no VM: the URL then serves its site (sandboxProxy.ts).
 * It knows nothing of who holds the release: that is the caller's (worker.ts switchOver). So is forgetting the app's
 * route (previewRouteCache.ts), once `on` has committed: before that, the next visitor would read, and keep, what
 * served until now.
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
  /** Fewer VMs serve than its owner wants. */
  short?: boolean;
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
  return f.vm === 'running' && f.health !== 'unhealthy' && !f.short ? 'running' : 'degraded';
}

/**
 * What is left of a restart its owner asked for, of one VM: a start, or a
 * switch to always on, is one too. Written before the VM is touched, so
 * whatever process looks next goes on with it (apps/monitor.ts carryOut).
 *   cold   its memory is to go first: a stop without it, then a start
 *   start  start it, from its memory if a stop kept one
 *   check  it runs again; its next good check ends this. Until then no other
 *          VM of the app goes down for the same restart
 */
export type VmRestart = 'cold' | 'start' | 'check';
/** The first two as app_runtime.detail has them, for an app with one VM (apps/vms.ts). */
export const RESTARTING = 'restarting';
export const COLD_RESTART = 'restarting without its memory';
/** The VM is still to be stopped or started for it. */
export const isRestarting = (r: VmRestart | null | undefined): boolean => r === 'cold' || r === 'start';

/**
 * How many VMs an app is to have for a release: none for a static one, whose files the control plane serves. Never more
 * than its range allows, whoever wrote the number. One under the range stays: going up is asked for first (autoscale.ts).
 */
export const replicasOf = (a: Pick<AppRow, 'replicas' | 'autoscale'>, d: Pick<DeploymentRow, 'source'>): number =>
  (isSite(d.source) ? 0 : Math.min(MAX_REPLICAS, a.autoscale?.max ?? MAX_REPLICAS, Math.max(1, a.replicas)));

/** The live VM's state as appStateOf reads it. */
export async function liveVmState(sandboxId: string | null): Promise<string | null> {
  if (!sandboxId) return null;
  const [s] = await db.select({ state: sandboxes.state, deletedAt: sandboxes.deletedAt }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
  return !s || s.deletedAt ? 'gone' : s.state;
}

/** `several`: its VMs each have their own (apps/vms.ts). `autoscale`: what became of the app's range (apps/autoscale.ts). */
export type Health = { health: AppHealth; restarting: boolean; several?: boolean; autoscale?: AppAutoscaleNote | null };
const WORST: readonly AppHealth[] = ['unhealthy', 'unknown', 'healthy', 'sleeping'];
/** What an app's health is, from its VMs' that serve: what its owner asked of one is not carried out yet, else the worst; it sleeps when all of them do. */
export function healthOfVms(vms: { health: AppHealth; restart: VmRestart | null }[]): Health {
  const at = vms.find((v) => isRestarting(v.restart)) ?? [...vms].sort((a, b) => WORST.indexOf(a.health) - WORST.indexOf(b.health))[0];
  return at ? { health: at.health, restarting: isRestarting(at.restart) } : { health: 'unknown', restarting: false };
}
/**
 * Whether app_vms says what serves an app (apps/vms.ts, WHO DECIDES), in a query with apps and app_runtime in it: only
 * if it knows the live release. One it has no row of was put live by a control plane from before that table.
 */
export const byRows = (live: SQL | typeof apps.currentDeploymentId = apps.currentDeploymentId): SQL<boolean> =>
  sql<boolean>`(COALESCE(${appRuntime.perVm}, false) AND EXISTS (SELECT 1 FROM app_vms w WHERE w.app_id = ${appRuntime.appId} AND w.deployment_id = ${live}))`;

/**
 * The health of each of these apps: of its VMs, where they each have their own (apps/vms.ts). A static site has none,
 * though those of the release before it can still be on their way out: its own is with the app.
 */
export async function healthOf(appIds: string[]): Promise<Map<string, Health>> {
  if (!appIds.length) return new Map();
  const known = await db.select({ appId: appRuntime.appId, health: appRuntime.health, detail: appRuntime.detail, autoscale: appRuntime.autoscale, perVm: byRows() }).from(appRuntime)
    .innerJoin(apps, eq(apps.id, appRuntime.appId)).where(inArray(appRuntime.appId, appIds)).limit(appIds.length);
  const several = known.filter((k) => k.perVm).map((k) => k.appId);
  const rows = several.length ? await db.select({ appId: appVms.appId, health: appVms.health, restart: appVms.restart }).from(appVms)
    .where(and(inArray(appVms.appId, several), eq(appVms.state, 'serving'))).orderBy(asc(appVms.createdAt), asc(appVms.id)).limit(several.length * MAX_REPLICAS * 2) : [];
  return new Map(known.map((k) => [k.appId, { autoscale: k.autoscale, ...(k.perVm ? { ...healthOfVms(rows.filter((r) => r.appId === k.appId)), several: true }
    : { health: k.health, restarting: k.detail === RESTARTING || k.detail === COLD_RESTART }) }]));
}

/** The VMs that serve each of these apps, as appStateOf reads them: the state of the one worst off, asleep only when all are. */
async function servingStates(list: AppRow[]): Promise<Map<string, { vm: string | null; short: boolean } & Health>> {
  const known = await healthOf(list.map((a) => a.id));
  const several = list.filter((a) => known.get(a.id)?.several), one = list.flatMap((a) => (!known.get(a.id)?.several && a.currentSandboxId) || []);
  const vm = { id: sandboxes.id, state: sandboxes.state, deletedAt: sandboxes.deletedAt };
  const [named, rows] = await Promise.all([
    one.length ? db.select(vm).from(sandboxes).where(inArray(sandboxes.id, one)).limit(one.length) : [],
    several.length ? db.select({ ...vm, appId: appVms.appId, deploymentId: appVms.deploymentId }).from(appVms).leftJoin(sandboxes, eq(sandboxes.id, appVms.sandboxId))
      .where(and(inArray(appVms.appId, several.map((a) => a.id)), eq(appVms.state, 'serving'))) : [],
  ]);
  const stateOf = (s?: { state: string | null; deletedAt: Date | null }) => (!s?.state || s.deletedAt ? 'gone' : s.state);
  return new Map(list.map((a) => {
    const { health = 'unknown', restarting = false, several: many = false } = known.get(a.id) ?? {};
    const mine = many ? rows.filter((r) => r.appId === a.id && r.deploymentId === a.currentDeploymentId) : [];
    // Of several with none that serves, the one the app's row names is not asked: it does not serve either.
    const states = many && mine.length ? mine.map(stateOf) : [!a.currentSandboxId ? null : many ? 'gone' : stateOf(named.find((s) => s.id === a.currentSandboxId))];
    const sleeps = sleepMinutesOf(a) > 0 && states.includes('running') ? states.filter((x) => x !== 'stopped') : states;
    return [a.id, {
      vm: sleeps.find((x) => x === 'gone') ?? sleeps.find((x) => x !== 'running') ?? sleeps[0]!, health, restarting,
      short: !!a.currentSandboxId && states.length < Math.min(MAX_REPLICAS, a.autoscale?.min ?? a.replicas),
    }];
  }));
}

/**
 * Write the app's state from the facts as they are now. Called after anything
 * that can change it; a refresh that raced another is put right by the next
 * health pass (apps/monitor.ts), which does it for every app.
 */
export const refreshAppState = async (appId: string): Promise<AppState | null> => (await refreshAppStates([appId])).get(appId) ?? null;
/** The same for many apps, in no more queries than for one. An app that is deleted has none. */
export async function refreshAppStates(ids: string[]): Promise<Map<string, AppState>> {
  const list = ids.length ? await dbGlobal.select().from(apps).where(and(inArray(apps.id, ids), isNull(apps.deletedAt))).limit(ids.length) : [];
  if (!list.length) return new Map();
  const [releases, serving] = await Promise.all([
    db.execute(sql`SELECT a.id,
        EXISTS (SELECT 1 FROM app_deployments d WHERE d.app_id = a.id AND d.status IN (${sql.join(PENDING.map((s) => sql`${s}`), sql`, `)})) AS pending,
        (SELECT d.status FROM app_deployments d WHERE d.app_id = a.id AND d.status <> 'cancelled' ORDER BY d.seq DESC LIMIT 1) AS latest,
        EXISTS (SELECT 1 FROM app_deployments d WHERE d.id = a.live AND d.site_id IS NOT NULL) AS static
      FROM unnest(${sql.param(list.map((a) => a.id))}::text[], ${sql.param(list.map((a) => a.currentDeploymentId ?? ''))}::text[]) AS a(id, live)`) as unknown as Promise<{ id: string; pending: boolean; latest: DeploymentStatus | null; static: boolean }[]>,
    servingStates(list),
  ]);
  const of = new Map(releases.map((r) => [r.id, r])), states = new Map<string, AppState>();
  for (const a of list) {
    const r = of.get(a.id)!, now = serving.get(a.id)!;
    states.set(a.id, appStateOf({
      stopped: !!a.stoppedAt, pending: r.pending, latest: r.latest ? { status: r.latest } : null, vm: now.vm, health: now.health, short: now.short,
      sleepEnabled: sleepMinutesOf(a) > 0 && !now.restarting,
      isStatic: r.static,
    }));
  }
  for (const state of new Set(states.values())) {
    const moved = list.filter((a) => a.state !== state && states.get(a.id) === state).map((a) => a.id);
    if (moved.length) await dbGlobal.update(apps).set({ state }).where(and(inArray(apps.id, moved), isNull(apps.deletedAt)));
  }
  return states;
}

/** Whether an HTTP status passes the health check. */
export const passes = (status: number, allowAuth: boolean): boolean =>
  (status >= 200 && status < 400) || (allowAuth && (status === 401 || status === 403));
