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
// An app that sleeps when idle (apps.sleep_after_minutes) is not down when its
// VM is stopped: it is asleep, and stays so until a request wakes it. The
// monitor also keeps the live VM's sleep policy the app's own.
//
// Each is a recovery, and recoveries are bounded: each waits twice as long as
// the last, and after MAX_RECOVERIES the app stays degraded until its owner
// acts. Being healthy for SETTLED_MS gives the allowance back. A host this
// control plane cannot reach says nothing about the app, so it changes nothing.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { appAuthority } from '../appDomain';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { RestoreRefused, asItIs, liveRelease, mustNotRestore, rebuild, releaseConfig, wanted, type Tx } from './deploys';
import { refusalText, type LoopbackResult } from './loopback';
import { storable } from './log';
import { platform, sleepPolicy, type Platform, type VmState } from './platform';
import { appDeployments, appRuntime, apps } from './schema';
import { AppVolumeRefusal } from './volumes';
import type { AppMetricPoint } from './schema';
import { sleepMinutesOf } from './sleep';
import { COLD_RESTART, RESTARTING, isRestarting, passes, refreshAppState, type AppRow, type DeploymentRow } from './state';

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

type Patch = Partial<typeof appRuntime.$inferInsert>;
async function write(appId: string, patch: Patch, ex: Tx | typeof db = db): Promise<void> {
  await ex.insert(appRuntime).values({ appId, ...patch }).onConflictDoUpdate({ target: appRuntime.appId, set: patch });
}

/**
 * The row as one look at the app found it. What the look concludes is written
 * only if nobody wrote the row since: a probe can take seconds, and the owner's
 * restart, start or stop in the meantime is the newer word. `rev` is the row's
 * version in the database; null = there was no row.
 */
type Seen = { appId: string; rt: Runtime | undefined; rev: string | null };
const REV = sql<string>`${appRuntime}.xmin::text`;
async function look(appId: string): Promise<Seen> {
  const [r] = await db.select({ rt: appRuntime, rev: REV }).from(appRuntime).where(eq(appRuntime.appId, appId)).limit(1);
  return { appId, rt: r?.rt, rev: r?.rev ?? null };
}
/** False = overtaken, and nothing was written: the next look starts from what is there now. */
async function conclude(seen: Seen, patch: Patch): Promise<boolean> {
  const [r] = seen.rev === null
    ? await db.insert(appRuntime).values({ appId: seen.appId, ...patch }).onConflictDoNothing().returning({ rev: REV })
    : await db.update(appRuntime).set(patch).where(and(eq(appRuntime.appId, seen.appId), sql`${REV} = ${seen.rev}`)).returning({ rev: REV });
  if (r) seen.rev = r.rev;
  return !!r;
}

const FRESH = { unhealthySince: null, restarts: 0, nextRestartAt: null, detail: null };
// Written with what it is about (`tx`): seen with it and never after it, and the later action's word stands.
/** A release just passed its check and goes live in `tx`: a clean slate. */
export const markLive = (tx: Tx, appId: string) => write(appId, { ...FRESH, health: 'healthy', healthySince: new Date(), checkedAt: new Date() }, tx);
/** The owner stopped the app: nothing is known yet, nothing is left to carry out, and recovery may run again. */
export const markUnknown = (appId: string, tx?: Tx) => write(appId, { ...FRESH, health: 'unknown', healthySince: null }, tx);
/** The owner wants it up: started, or (cold) without the memory it has now. Carried out by carryOut, and by every health pass until it is. */
export const markRestarting = (appId: string, tx: Tx, cold = false) => write(appId, { ...FRESH, health: 'unknown', healthySince: null, detail: cold ? COLD_RESTART : RESTARTING }, tx);

/** How long until the next recovery may run, after `done` of them. */
export const backoffMs = (done: number): number => Math.min(HEALTH.maxBackoffMs, HEALTH.firstBackoffMs * 2 ** done);

/** Down, with a disk to start from. */
const DOWN = ['stopped', 'archived', 'failed-start'];
/** On its way to another state. */
const MOVING = ['provisioning', 'starting', 'stopping', 'migrating', 'unarchiving', 'resuming', 'archiving'];

/** One look at one app. */
export async function checkApp(app: AppRow, now = new Date()): Promise<void> {
  const d = await liveRelease(app);
  if (!d || !app.currentSandboxId) return;
  const seen = await look(app.id);
  const { rt } = seen;
  const vm = await on.vmState(app.currentSandboxId);

  if (app.stoppedAt) {
    // Asked to stop, and the stop never reached the VM.
    if (vm.state === 'running' && await wanted(app.id, d) === 'down') await on.stopVm(d, app.currentSandboxId);
    return;
  }
  // Setting its timer, or starting it, goes by the app as its owner last wrote it: a region's copy may be behind.
  if (offPolicy(app, vm) || (DOWN.includes(vm.state) && sleepMinutesOf(app) === 0)) {
    const written = await asItIs(app.id);
    if (!written || written.stoppedAt || written.currentDeploymentId !== d.id) return;
    app = written;
    if (offPolicy(app, vm)) await setSleepPolicy(app, d);
  }
  if (isRestarting(rt?.detail) && (await step(app, d, rt!.detail!, vm)).took) return;
  if (vm.state === 'running') {
    const cfg = releaseConfig(d, app);
    const answer = await on.probe(app.currentSandboxId!, { port: cfg.port, path: cfg.health_path, host: appAuthority(app.slug) });
    const ok = answer.kind === 'answered' && passes(answer.status, cfg.health_allow_auth);
    // It went down after it was read, to sleep or stopped: the answer says nothing about the app.
    if (!ok && (await on.vmState(app.currentSandboxId!)).state !== 'running') return;
    if (answer.kind === 'unreachable') { await conclude(seen, { health: 'unknown', detail: storable(answer.detail, d), checkedAt: now }); return sample(app, rt, now); }
    if (ok) {
      const since = rt?.health === 'healthy' && rt.healthySince ? rt.healthySince : now;
      const settled = now.getTime() - since.getTime() >= HEALTH.settledMs;
      await conclude(seen, { health: 'healthy', detail: null, checkedAt: now, healthySince: since, unhealthySince: null, ...(settled ? { restarts: 0, nextRestartAt: null } : {}) });
      return sample(app, rt, now);
    }
    const detail = storable(answer.kind === 'answered' ? `${cfg.health_path} answered ${answer.status}` : answer.detail, d);
    const since = rt?.unhealthySince ?? now;
    const sick = now.getTime() - since.getTime() >= HEALTH.unhealthyMs;
    // One bad answer is not an outage: it reads unhealthy once it has lasted.
    if (!await conclude(seen, { health: sick ? 'unhealthy' : rt?.health ?? 'unknown', detail, checkedAt: now, unhealthySince: since, healthySince: null })) return;
    if (sick) await recover(seen, now, async () => {
      if (await wanted(app.id, d) !== 'up') return NOT_OURS;
      const r = await on.stopVm(d, app.currentSandboxId!);
      if (r.body?.code === 'sandbox_not_running' || r.body?.code === 'in_progress') return NOT_OURS;
      // The next look finds it stopped and starts it: nothing to lose if this process goes away in between.
      return r.status < 400 ? null : refusal(r, d);
    }, 'restarted');
    return sample(app, rt, now);
  }
  if (MOVING.includes(vm.state)) {
    await conclude(seen, { health: 'unknown', detail: isRestarting(rt?.detail) ? rt!.detail : `the VM is ${vm.state}`, checkedAt: now });
    return;
  }
  // Asleep: stopped for idleness, with its memory. The next request wakes it,
  // and the monitor must not. A cold restart's stop is not sleep.
  if (vm.state === 'stopped' && sleepMinutesOf(app) > 0 && !isRestarting(rt?.detail)) {
    // Written once as it falls asleep, not on every look at a sleeping app.
    if (rt?.health !== 'sleeping') await conclude(seen, { health: 'sleeping', detail: SLEEPING, checkedAt: now, unhealthySince: null, healthySince: null });
    return;
  }
  // Down.
  const gone = !DOWN.includes(vm.state);
  // Nothing left to bring back: only a new deploy helps, so none of its recoveries is spent, and it says so.
  const lost = gone && await mustNotRestore(d, app);
  if (!await conclude(seen, { health: 'unhealthy', detail: lost ? new RestoreRefused().message : gone ? 'the VM no longer exists' : `the VM is ${vm.state}`, checkedAt: now, unhealthySince: rt?.unhealthySince ?? now, healthySince: null })) return;
  if (lost) return;
  const start = async () => {
    const r = await (gone ? bootAgain : startLive)(app, d);
    if (r === NOT_OURS) return r;
    if (r && r.status >= 400) return refusal(r, d);
    if (!gone) await conclude(seen, { health: 'unknown', unhealthySince: null });
    return null;
  };
  await recover(seen, now, start, gone ? 'booted again' : 'started');
}

/** What a VM's own route said no with, as it may be kept: it can hold one of the release's secrets. */
const refusal = (r: LoopbackResult, d: DeploymentRow): string => storable(refusalText(r), d);

/** Boot the live release again, its VM lost. As startLive; a volume it can no longer mount, or an image that went, is a refusal like any other. */
const bootAgain = (app: AppRow, d: DeploymentRow): Promise<LoopbackResult | null | typeof NOT_OURS> =>
  rebuild(app.id, d, null).then((n) => (n ? null : NOT_OURS), (e) => {
    if (e instanceof AppVolumeRefusal) return { status: e.status, body: e.body, retryAfterS: null };
    if (e instanceof RestoreRefused) return { status: 409, body: { error: e.message }, retryAfterS: null };
    throw e;
  });

/** Start the live release's VM. NOT_OURS = the app is not to run it now; null = it is on its way, or booted again. */
async function startLive(app: AppRow, d: DeploymentRow): Promise<LoopbackResult | null | typeof NOT_OURS> {
  if (await wanted(app.id, d) !== 'up') return NOT_OURS;
  const r = await on.startVm(d, app.currentSandboxId!);
  // It never ran, so there is no disk to start again from.
  if (r.body?.code === 'sandbox_not_startable') return bootAgain(app, d);
  return r.body?.code === 'in_progress' ? null : r;
}

// ── what the owner asked for ──────────────────────────────────────────────

/**
 * One move of the VM toward what app_runtime.detail says the owner asked for
 * (state.ts RESTARTING, COLD_RESTART). None of it is a recovery, which run out.
 * `took`: this look is over, the app's health is not the question yet.
 * `refused`: what the VM's own route said no with, for the one who asked.
 */
async function step(app: AppRow, d: DeploymentRow, detail: string, vm: VmState): Promise<{ took: boolean; refused?: LoopbackResult }> {
  if (vm.state === 'running') {
    if (detail !== COLD_RESTART) return { took: false };
    if (await wanted(app.id, d) !== 'up') return { took: true };
    const r = await on.stopVm(d, app.currentSandboxId!);
    // Or it is going down by itself, with its memory: then it is woken to be stopped without.
    if (r.status < 400 || r.body?.code === 'sandbox_not_running' || r.body?.code === 'in_progress') return { took: true };
    await write(app.id, { detail: refusal(r, d) });
    return { took: true, refused: r };
  }
  if (!DOWN.includes(vm.state)) return { took: false };
  // Down without its memory, a start is all that is left. Asleep with it, it is
  // woken first: a stop is what lets go of the memory and keeps the disk, and
  // only a running VM can be stopped.
  if (detail === COLD_RESTART && await on.stoppedCold(app.currentSandboxId!)) {
    await db.update(appRuntime).set({ detail: RESTARTING }).where(and(eq(appRuntime.appId, app.id), eq(appRuntime.detail, COLD_RESTART)));
  }
  const r = await startLive(app, d);
  if (r === NOT_OURS) return { took: true };
  if (!r || r.status < 400) { await write(app.id, { health: 'unknown', unhealthySince: null }); return { took: true }; }
  // Nothing the app or its owner can change: asked again at the next look, however many it takes.
  return { took: r.status >= 500, refused: r };
}

/**
 * Do now what the next health passes would for an app its owner just stopped,
 * restarted or gave another sleep policy, so that it does not wait for them. Returns once the
 * first move is made, with its refusal; the rest goes on by itself.
 */
export async function carryOut(appId: string): Promise<LoopbackResult | null> {
  const move = async (): Promise<{ again: boolean; refused?: LoopbackResult }> => {
    const app = await asItIs(appId);
    const d = app && await liveRelease(app);
    if (!app?.currentSandboxId || !d) return { again: false };
    const vm = await on.vmState(app.currentSandboxId);
    const settling = MOVING.includes(vm.state);
    if (app.stoppedAt) {
      // Woken just before it was stopped: down as soon as it is up.
      if (vm.state === 'running' && await wanted(app.id, d) === 'down') await on.stopVm(d, app.currentSandboxId);
      return { again: settling };
    }
    if (offPolicy(app, vm)) await setSleepPolicy(app, d);
    const { rt } = await look(appId);
    if (!isRestarting(rt?.detail)) return { again: false };
    if (settling) return { again: true };
    const { took, refused } = await step(app, d, rt!.detail!, vm);
    return { again: took && !refused, refused };
  };
  const first = await move();
  if (first.again) void (async () => {
    for (let i = 0; i < 240; i++) { await Bun.sleep(500); if (!(await move()).again) break; }
    await refreshAppState(appId);
  })().catch((e) => console.warn(`[apps] ${appId}: ${e?.message ?? e}`));
  return first.refused ?? null;
}

const SLEEPING = 'sleeping until the next request';

/**
 * Give the live VM the app's sleep policy when it has another: a deploy boots
 * it always on, and an edit that could not reach it is put right here. Nothing
 * but when it falls asleep hangs on it: whether a visit wakes it does not.
 */
async function setSleepPolicy(app: AppRow, d: DeploymentRow): Promise<void> {
  const r = await on.syncSleepPolicy(d, app.currentSandboxId!, sleepMinutesOf(app));
  if (r.status >= 400) console.warn(`[apps] ${app.id}: sleep policy not set on ${app.currentSandboxId}: ${refusal(r, d)}`);
}

/** The live VM has another sleep policy than `app` says. */
function offPolicy(app: AppRow, vm: VmState): boolean {
  if (vm.autoStopMinutes === undefined || (vm.state !== 'running' && vm.state !== 'stopped')) return false;
  const want = sleepPolicy(sleepMinutesOf(app));
  return (vm.autoStopMinutes ?? 0) !== want.auto_stop_minutes || vm.autoResume !== want.auto_resume;
}

/** The VM went down before a recovery reached it, or its owner acted on the app since: what they asked for is the next look's. */
const NOT_OURS: unique symbol = Symbol('not ours');
/** Run one bounded recovery, if one is allowed now. */
async function recover(seen: Seen, now: Date, act: () => Promise<string | null | typeof NOT_OURS>, what: string): Promise<void> {
  const { appId, rt } = seen;
  const done = rt?.restarts ?? 0;
  if (done >= HEALTH.maxRecoveries || (rt?.nextRestartAt && rt.nextRestartAt > now)) return;
  // Counted before it runs: a recovery that takes this process down with it still counts.
  if (!await conclude(seen, { restarts: done + 1, nextRestartAt: new Date(now.getTime() + backoffMs(done)) })) return;
  const why = await act();
  // Not a recovery then, and nothing for the next look to start.
  if (why === NOT_OURS) { await conclude(seen, { restarts: done, nextRestartAt: rt?.nextRestartAt ?? null }); return; }
  console.warn(`[apps] ${appId}: unhealthy, ${why ? `could not be ${what}: ${why}` : `${what} (${done + 1}/${HEALTH.maxRecoveries})`}`);
  if (why) await conclude(seen, { detail: why });
  else if (what === 'restarted') await conclude(seen, { detail: RESTARTING, unhealthySince: null, health: 'unknown' });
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

/**
 * Every app in this region with a live VM: those that should run, and those stopped whose VM still does. A static
 * site has none (current_sandbox_id is null): there is nothing to probe, and its switch marked it healthy.
 */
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
