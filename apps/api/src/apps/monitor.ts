// After an app goes live: is it still up, and if not, bring it back.
//
// Every few seconds the region leader looks at each app that should be running,
// asks it for its health path the way a visitor would, and records the answer
// (app_runtime). What it does about a bad one:
//
//   the app answers wrong or not at all for UNHEALTHY_MS  → cold restart its VM
//   its VM is stopped                                     → start it
//   its VM no longer exists                               → boot the live release again
//
// Each is a recovery, and recoveries are bounded: each waits twice as long as
// the last, and after MAX_RECOVERIES the app stays degraded until its owner
// acts. Being healthy for SETTLED_MS gives the allowance back. A host this
// control plane cannot reach says nothing about the app, so it changes nothing.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { appAuthority } from '../appDomain';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { sandboxes } from '../db/schema';
import { liveRelease, rebuild, releaseConfig, wanted } from './deploys';
import { refusalText } from './loopback';
import { storable } from './log';
import { platform, type Platform } from './platform';
import { appDeployments, appRuntime, apps } from './schema';
import { AppVolumeRefusal } from './volumes';
import type { AppMetricPoint } from './schema';
import { passes, refreshAppState, type AppRow } from './state';

export const HEALTH = {
  everyMs: 10_000,
  /** Checks at once. */
  width: 8,
  unhealthyMs: 60_000,
  firstBackoffMs: 120_000,
  maxBackoffMs: 30 * 60_000,
  maxRecoveries: 5,
  settledMs: 10 * 60_000,
};

let on: Platform = platform;
export function __setMonitorPlatformForTests(p: Partial<Platform> | null): void { on = p ? { ...platform, ...p } : platform; }

type Runtime = typeof appRuntime.$inferSelect;

async function write(appId: string, patch: Partial<typeof appRuntime.$inferInsert>, on: Pick<typeof db, 'insert'> = db): Promise<void> {
  await on.insert(appRuntime).values({ appId, ...patch }).onConflictDoUpdate({ target: appRuntime.appId, set: patch });
}

const FRESH = { unhealthySince: null, restarts: 0, nextRestartAt: null, detail: null };
/** A release just passed its check and goes live in `tx`: a clean slate, seen with it and never after it. */
export const markLive = (tx: Pick<typeof db, 'insert'>, appId: string) => write(appId, { ...FRESH, health: 'healthy', healthySince: new Date(), checkedAt: new Date() }, tx);
/** The owner started or stopped the app: nothing is known yet, and recovery may run again. */
export const markUnknown = (appId: string) => write(appId, { ...FRESH, health: 'unknown', healthySince: null });
/** Its VM was asked to stop so that it can boot fresh; the next look starts it. */
export const markRestarting = (appId: string) => write(appId, { ...FRESH, health: 'unknown', healthySince: null, detail: RESTARTING });
const RESTARTING = 'restarting';
/** Its owner acted since this look began: the next one sees what they asked for. */
const CHANGED = 'the app was changed meanwhile';

/** How long until the next recovery may run, after `done` of them. */
export const backoffMs = (done: number): number => Math.min(HEALTH.maxBackoffMs, HEALTH.firstBackoffMs * 2 ** done);

/** One look at one app. */
export async function checkApp(app: AppRow, now = new Date()): Promise<void> {
  const d = await liveRelease(app);
  if (!d || !app.currentSandboxId) return;
  const [rt] = await db.select().from(appRuntime).where(eq(appRuntime.appId, app.id)).limit(1);
  const vm = await on.vmState(app.currentSandboxId);

  if (app.stoppedAt) {
    // Asked to stop, and the stop never reached the VM.
    if (vm.state === 'running' && await wanted(app.id, d) === 'down') await on.stopVm(d, app.currentSandboxId);
    return;
  }
  if (vm.state === 'running') {
    const cfg = releaseConfig(d, app);
    const seen = await on.probe(app.currentSandboxId, { port: cfg.port, path: cfg.health_path, host: appAuthority(app.slug) });
    await sample(app, rt, now);
    if (seen.kind === 'unreachable') return write(app.id, { health: 'unknown', detail: storable(seen.detail, d), checkedAt: now });
    if (seen.kind === 'answered' && passes(seen.status, cfg.health_allow_auth)) {
      const since = rt?.health === 'healthy' && rt.healthySince ? rt.healthySince : now;
      const settled = now.getTime() - since.getTime() >= HEALTH.settledMs;
      return write(app.id, { health: 'healthy', detail: null, checkedAt: now, healthySince: since, unhealthySince: null, ...(settled ? { restarts: 0, nextRestartAt: null } : {}) });
    }
    const detail = storable(seen.kind === 'answered' ? `${cfg.health_path} answered ${seen.status}` : seen.detail, d);
    const since = rt?.unhealthySince ?? now;
    const sick = now.getTime() - since.getTime() >= HEALTH.unhealthyMs;
    // One bad answer is not an outage: it reads unhealthy once it has lasted.
    await write(app.id, { health: sick ? 'unhealthy' : rt?.health ?? 'unknown', detail, checkedAt: now, unhealthySince: since, healthySince: null });
    if (sick) await recover(app, rt, now, async () => {
      if (await wanted(app.id, d) !== 'up') return CHANGED;
      const r = await on.stopVm(d, app.currentSandboxId!);
      // The next look finds it stopped and starts it: nothing to lose if this process goes away in between.
      return r.status < 400 || r.body?.code === 'sandbox_not_running' ? null : storable(refusalText(r), d);
    }, 'restarted');
    return;
  }
  if (['provisioning', 'starting', 'stopping', 'migrating', 'unarchiving', 'resuming', 'archiving'].includes(vm.state)) {
    return write(app.id, { health: 'unknown', detail: rt?.detail === RESTARTING ? RESTARTING : `the VM is ${vm.state}`, checkedAt: now });
  }
  // Down. A stop this monitor asked for is on its way back up, so the start
  // after it is the same recovery, not another one.
  const gone = vm.state === 'gone' || (vm.state !== 'stopped' && vm.state !== 'archived' && vm.state !== 'failed-start');
  await write(app.id, { health: 'unhealthy', detail: gone ? 'the VM no longer exists' : `the VM is ${vm.state}`, checkedAt: now, unhealthySince: rt?.unhealthySince ?? now, healthySince: null });
  const bootAgain = () => rebuild(app.id, d, null).then((n) => (n ? null : CHANGED), (e) => { if (e instanceof AppVolumeRefusal) return e.message; throw e; });
  const start = async () => {
    if (await wanted(app.id, d) !== 'up') return CHANGED;
    const r = await on.startVm(d, app.currentSandboxId!);
    // It never ran, so there is no disk to start again from.
    if (r.body?.code === 'sandbox_not_startable') return bootAgain();
    if (r.status >= 400) return storable(refusalText(r), d);
    await write(app.id, { health: 'unknown', unhealthySince: null });
    return null;
  };
  if (!gone && rt?.detail === RESTARTING && await start() === null) return;
  await recover(app, rt, now, gone ? bootAgain : start, gone ? 'booted again' : 'started');
}

/** Run one bounded recovery, if one is allowed now. */
async function recover(app: AppRow, rt: Runtime | undefined, now: Date, act: () => Promise<string | null>, what: string): Promise<void> {
  const done = rt?.restarts ?? 0;
  if (done >= HEALTH.maxRecoveries || (rt?.nextRestartAt && rt.nextRestartAt > now)) return;
  // Counted before it runs: a recovery that takes this process down with it still counts.
  await write(app.id, { restarts: done + 1, nextRestartAt: new Date(now.getTime() + backoffMs(done)) });
  const why = await act();
  console.warn(`[apps] ${app.id}: unhealthy, ${why ? `could not be ${what}: ${why}` : `${what} (${done + 1}/${HEALTH.maxRecoveries})`}`);
  if (why) await write(app.id, { detail: why });
  else if (what === 'restarted') await write(app.id, { detail: RESTARTING, unhealthySince: null, health: 'unknown' });
}

// ── metrics ───────────────────────────────────────────────────────────────

const MIN = 60;
/** The last hour by the minute, and the last day by the quarter hour: at most 60 + 96 points an app. */
export function keepPoints(points: AppMetricPoint[], now: number): AppMetricPoint[] {
  const quarters = new Set<number>();
  return points.filter((p) => {
    if (p.t <= now - 24 * 3600 || p.t > now) return false;
    const quarter = Math.floor(p.t / (15 * MIN));
    const first = !quarters.has(quarter);
    quarters.add(quarter);
    return p.t > now - 3600 || first;
  });
}

/** What a chart of `range` draws: the last hour as kept, or the day at one point a quarter hour. */
export function metricPoints(points: AppMetricPoint[], range: '1h' | '24h', now: number): AppMetricPoint[] {
  if (range === '1h') return points.filter((p) => p.t > now - 3600);
  const quarters = new Set<number>();
  return points.filter((p) => {
    const quarter = Math.floor(p.t / (15 * MIN));
    if (p.t <= now - 24 * 3600 || quarters.has(quarter)) return false;
    quarters.add(quarter);
    return true;
  });
}

/** Keep the sandbox's own latest usage sample, once a minute. Nothing new is measured. */
async function sample(app: AppRow, rt: Runtime | undefined, now: Date): Promise<void> {
  const points = rt?.metrics ?? [];
  const t = Math.floor(now.getTime() / 1000);
  if (points.length && t - points.at(-1)!.t < MIN - 5) return;
  const { liveUtil } = await import('../api/sandboxes');
  const [s] = await db.select({ state: sandboxes.state, metadata: sandboxes.metadata }).from(sandboxes).where(eq(sandboxes.id, app.currentSandboxId!)).limit(1);
  const u = s ? liveUtil(s) : null;
  if (!u || (u.cpu_pct === null && u.mem_used_mb === null)) return;
  await write(app.id, { metrics: keepPoints([...points, { t, cpu_pct: u.cpu_pct, mem_mb: u.mem_used_mb }], t) });
}

// ── the loop ──────────────────────────────────────────────────────────────

/** Every app in this region with a live release: those that should run, and those stopped whose VM still does. */
async function due(): Promise<AppRow[]> {
  return db.select().from(apps).where(and(
    isNull(apps.deletedAt), sql`${apps.currentSandboxId} IS NOT NULL`,
    sql`(${apps.stoppedAt} IS NULL OR EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = ${apps.currentSandboxId} AND s.state = 'running' AND s.deleted_at IS NULL))`,
    sql`EXISTS (SELECT 1 FROM ${appDeployments} d WHERE d.id = ${apps.currentDeploymentId})`,
  ));
}

let passing = false;
export async function monitorPass(now = new Date()): Promise<void> {
  if (passing) return;
  passing = true;
  try {
    // An organization whose grant was taken back can no longer see its apps: nothing brings their VMs back.
    const rows = (await due()).filter((a) => appsEnabled(a.orgId));
    await Promise.all(Array.from({ length: Math.min(HEALTH.width, rows.length) }, async () => {
      for (let a = rows.shift(); a; a = rows.shift()) {
        try { await checkApp(a, now); await refreshAppState(a.id); }
        catch (e: any) { console.warn(`[apps] health of ${a.id}: ${e?.message ?? e}`); }
      }
    }));
  } finally { passing = false; }
}

let started = false;
/** Region leader only. */
export function startAppsMonitor(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  // Off, an app's URL answers nothing (sandboxProxy.ts lookupAppRoute), so there is nothing to keep up.
  setInterval(() => { if (isLeader() && cfgBool(K.APPS_ENABLED)) void monitorPass().catch((e) => console.warn(`[apps] monitor: ${e?.message ?? e}`)); }, HEALTH.everyMs).unref?.();
}
