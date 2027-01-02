// After an app goes live: is it still up, and if not, bring it back.
//
// Every few seconds the region leader looks at each app that should be running,
// asks each VM that serves it for its health path the way a visitor would, and
// records the answer (apps/vms.ts says where). What it does about a bad one:
//
//   the app answers wrong or not at all for UNHEALTHY_MS  → cold restart that VM
//   (while it starts: for the time it has to, limits.ts)
//   its program ended, for one that is asked no more       → the same, at once
//   than that it runs (apps/health.ts)
//   the VM is stopped                                     → start it
//   the VM no longer exists                               → boot the live release again;
//                                                           of several, only that VM
//   the platform gave up the VM's host                    → the same, unless it holds a volume
//
// An app that sleeps when idle (apps.sleep_after_minutes) is not down when its
// VM is stopped: it is asleep, and stays so until a request wakes it. The
// monitor also keeps the live VM's sleep policy the app's own.
//
// Each is a recovery, and recoveries are bounded: each waits twice as long as
// the last, and after MAX_RECOVERIES the app stays degraded until its owner
// acts. Being healthy for SETTLED_MS gives the allowance back. A host this
// control plane cannot reach says nothing about the app, so it changes nothing.
// Nor does a platform that cannot do it now, for want of room or because a part
// of it is away: that is asked again for as long as it takes, and counts as none.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { appAuthority } from '../appDomain';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { SANDBOX_STATES } from '../sandboxState';
import { healthOf } from './health';
import { RestoreRefused, asItIs, hasVolumes, liveRelease, makeDue, mustNotRestore, pendingRelease, rebuild, releaseConfig, startsEarly, wanted, type Tx } from './deploys';
import { ASK } from './askToEnd';
import { guestMemory } from './guestMemory';
import { startMs } from './limits';
import { refusalText, type LoopbackResult } from './loopback';
import { storable } from './log';
import { NotYet, platform, refusalOf, sleepPolicy, type Platform, type VmState } from './platform';
import { appDeployments, appRuntime, appVms, apps } from './schema';
import { AppVolumeRefusal } from './volumes';
import { platformLine, type Wrong } from './platformLines';
import type { AppMetricPoint } from './schema';
import { autoscale } from './autoscale';
import { sleepMinutesOf } from './sleep';
import { spendRefusal, startRefusal } from './spend';
import { COLD_RESTART, RESTARTING, isRestarting, passes, refreshAppState, refreshAppStates, type AppRow, type DeploymentRow } from './state';
import { RUNTIME, agree, perVmOf, replaceVm, repoint, runtimePatch, unsettled, vmsAndSample, vmsNow, vmsOf, withHealth, withVms, type VmPatch, type VmRow } from './vms';
import { appRouteChanged } from '../previewRouteCache';
import { offerSamples, sampleDue } from '../telemetry/samples';

export const HEALTH = {
  everyMs: 10_000,
  /** Apps looked at at once: nearly all of that is waiting for an answer, up to 11 s for one that hangs. */
  asks: 256,
  /** Of those, how many are at work in the database at once. */
  width: 16,
  /** From one app to the next in a pass: 125 a second and no more, whatever they answer, so 5,000 take 40 s. */
  apartMs: 8,
  /** How long an app's state waits to be written along with others'. */
  stateMs: 250,
  unhealthyMs: 60_000,
  firstBackoffMs: 120_000,
  maxBackoffMs: 30 * 60_000,
  maxRecoveries: 5,
  /** What the platform cannot do now is asked for again this often (as by worker.ts TUNING.roomMs). */
  waitMs: 60_000,
  settledMs: 10 * 60_000,
};

let on: Platform = platform;
export function __setMonitorPlatformForTests(p: Partial<Platform> | null): void { on = p ? { ...platform, ...p } : platform; }

/** A VM that serves, with the VM it names. */
export type Vm = VmRow & { sandboxId: string };
export const serving = (rows: VmRow[]): Vm[] => rows.filter((v): v is Vm => v.state === 'serving' && v.sandboxId !== null);

/** With its health where that is kept: with the app while it has one VM (apps/vms.ts). */
const write = async (v: Vm, patch: VmPatch): Promise<void> => {
  if (v.perVm) await db.update(appVms).set(patch).where(eq(appVms.id, v.id));
  else await writeRuntime(db, v.appId, runtimePatch(v, patch));
};
const writeRuntime = (ex: Tx | typeof db, appId: string, patch: Partial<typeof appRuntime.$inferInsert>) =>
  ex.insert(appRuntime).values({ appId, ...patch }).onConflictDoUpdate({ target: appRuntime.appId, set: patch });

/**
 * The row as one look at the VM found it. What the look concludes is written
 * only if nobody wrote its health since: a probe can take seconds, and the owner's
 * restart, start or stop in the meantime is the newer word. `rev` is the version
 * in the database of the row that holds it; null = there was none.
 */
type Seen = { v: Vm; rev: string | null; app: AppRow };
async function look(app: AppRow, id: string): Promise<Seen | null> {
  const [r] = await db.select({ v: appVms, rt: RUNTIME, rev: sql<string>`${appVms}.xmin::text`, runtimeRev: sql<string | null>`${appRuntime}.xmin::text` })
    .from(appVms).leftJoin(appRuntime, eq(appRuntime.appId, appVms.appId)).where(eq(appVms.id, id)).limit(1);
  const [v] = r ? serving([withHealth(r.v, r.rt)]) : [];
  return v ? { v, app, rev: v.perVm ? r!.rev : r!.runtimeRev } : null;
}
/** Whether visitors are sent to it while others do as well (apps/routeSql.ts `well`). */
const well = (v: Pick<VmRow, 'health' | 'unhealthySince' | 'restart'>) => v.unhealthySince === null && (v.health === 'healthy' || v.restart === 'cold');
/** False = overtaken, and nothing was written: the next look starts from what is there now. */
async function conclude(seen: Seen, patch: VmPatch): Promise<boolean> {
  const { v } = seen, rev = sql<string>`xmin::text`;
  const same = (t: typeof appVms | typeof appRuntime) => sql`${t}.xmin::text = ${seen.rev}`;
  const [r] = v.perVm ? await db.update(appVms).set(patch).where(and(eq(appVms.id, v.id), same(appVms))).returning({ rev })
    : seen.rev === null ? await db.insert(appRuntime).values({ appId: v.appId, ...runtimePatch(v, patch) }).onConflictDoNothing().returning({ rev })
      : await db.update(appRuntime).set(runtimePatch(v, patch)).where(and(eq(appRuntime.appId, v.appId), same(appRuntime), eq(appRuntime.perVm, false))).returning({ rev });
  if (!r) return false;
  const was = well(v);
  seen.rev = r.rev;
  seen.v = { ...v, ...patch } as Vm;
  if (v.perVm && well(seen.v) !== was) appRouteChanged(seen.app);
  return true;
}

const FRESH = { unhealthySince: null, restarts: 0, nextRestartAt: null, detail: null, restart: null };
const HEALTHY = () => ({ ...FRESH, health: 'healthy' as const, healthySince: new Date(), checkedAt: new Date() });
// Written with what it is about (`tx`): seen with it and never after it, and the later action's word stands.
/**
 * Release `d` just passed its check on `vms` VMs, or needs none, and goes live
 * in `tx`: they serve, with a clean slate. More than one of them decide about
 * the app from now on (apps/vms.ts); where the rows did already they still do,
 * until what the release before had is gone (layOut).
 */
export async function markLive(tx: Tx, d: Pick<DeploymentRow, 'id' | 'appId'>, vms: number): Promise<void> {
  const { restart: _, ...clean } = HEALTHY();
  await writeRuntime(tx, d.appId, { ...clean, ...(vms > 1 ? { perVm: true } : {}) });
  await tx.update(appVms).set({ ...HEALTHY(), state: 'serving', stateAt: sql`now()`, error: null }).where(and(eq(appVms.deploymentId, d.id), eq(appVms.state, 'ready')));
}
/** What the app's owner did: said of every VM that is to stay, and those given up on are tried again, with all the time a first try has. */
async function markAll(ex: Tx | typeof db, appId: string, restart: 'cold' | 'start' | null): Promise<void> {
  const said = { ...FRESH, health: 'unknown' as const, healthySince: null, restart };
  if (!await perVmOf(ex, appId)) return void await writeRuntime(ex, appId, runtimePatch(said, said));
  await ex.update(appVms).set({ ...said, stateAt: sql`CASE WHEN ${appVms.sandboxId} IS NULL THEN now() ELSE ${appVms.stateAt} END` }).where(and(eq(appVms.appId, appId), sql`${appVms.state} <> 'draining'`));
}
/** The owner stopped the app: nothing is known yet, nothing is left to carry out, and recovery may run again. */
export const markUnknown = (appId: string, tx?: Tx) => markAll(tx ?? db, appId, null);
/** The owner wants it up: started, or (cold) without the memory it has now. Carried out by carryOut, and by every health pass until it is. */
export const markRestarting = (appId: string, tx: Tx, cold = false) => markAll(tx, appId, cold ? 'cold' : 'start');

/** How long until the next recovery may run, after `done` of them. */
export const backoffMs = (done: number): number => Math.min(HEALTH.maxBackoffMs, HEALTH.firstBackoffMs * 2 ** done);

/** Down, with a disk to start from. */
const DOWN = ['stopped', 'archived', 'failed-start'];
/** On its way to another state: any a VM has but these. One being restored on another host comes back by itself, or ends as failed-start. */
const MOVING: string[] = SANDBOX_STATES.filter((s) => s !== 'running' && s !== 'deleted' && !DOWN.includes(s));
/** It has ended: stopped, or gone. Any other state is on its way to one, or runs. */
export const hasEnded = (state: string | null) => state === null || state === 'deleted' || DOWN.includes(state);
/** Said of a VM when neither its app nor its agent answers: that may as well be the network between them and here, so no alert goes by it (alerts.ts). */
export const NOTHING_ANSWERS = 'neither the app nor its VM answered';
/**
 * The app was not asked, so a bad answer from before does not go on. One waiting for a cold restart keeps it: visitors go
 * by it (well). So does one that is `early`: not well yet since its start, with only so long to get there (checkVm).
 */
const notAsked = (v: Vm, early: boolean, now: Date) => (v.restart === 'cold' ? {} : { unhealthySince: early ? unasked(v, now.getTime()) : null });
/**
 * Its first bad answer, later by the time from the last look to `until`, in which it was asleep or not asked: so from it
 * to now is the time its app was seen awake and not well.
 */
const unasked = ({ unhealthySince: since, checkedAt }: VmRow, until: number): Date | null =>
  since && new Date(since.getTime() + Math.max(0, until - Math.max(since.getTime(), checkedAt?.getTime() ?? 0)));

/** Looks under way that are at work, over all apps. */
let working = 0;
const waiting: (() => void)[] = [];
const take = async (): Promise<void> => { if (working >= HEALTH.width) await new Promise<void>((go) => { waiting.push(go); }); else working++; };
const give = (): void => { const next = waiting.shift(); if (next) next(); else working--; };
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  await take();
  try { return await work(); } finally { give(); }
}
/** Within a turn: another look has it while this one waits for an answer. */
async function meanwhile<T>(ask: () => Promise<T>): Promise<T> {
  give();
  try { return await ask(); } finally { await take(); }
}

/** One look at one app: each VM that serves it, and whether it has as many as it should. */
export async function checkApp(app: AppRow, clock = () => new Date()): Promise<void> {
  const read = await inTurn(async () => {
    const d = await liveRelease(app);
    if (!d) return null;
    let { rows, sampledAt } = await vmsAndSample(app.id);
    // What a control plane from before app_vms did to it.
    if (!agree(rows, app)) rows = await withVms(app.id, vmsOf) ?? [];
    // Not one the deploy worker looks at again by itself within two passes: it does so less and less often while it only waits.
    const next = (d.runAt?.getTime() ?? 0) - Date.now();
    if (!(next > 0 && next < 2 * HEALTH.everyMs) && await unsettled(app, d, rows, HEALTH.maxRecoveries)) await makeDue(d.id);
    return { d, rows, sampledAt };
  });
  if (!read) return;
  const { d, rows, sampledAt } = read;
  // Only the live release's: a row another left behind says nothing about the app (apps/worker.ts tend deletes it).
  const vms = serving(rows).filter((v) => v.deploymentId === d.id);
  await Promise.all(vms.map((v) => inTurn(() => checkVm(app, d, v, rows, clock))));
  if (!app.stoppedAt) await inTurn(() => sample(app, d, vms, clock(), sampledAt));
  if (app.autoscale) await inTurn(() => autoscale(app, d, clock));
}

/** What a VM that runs says of its app. `sure`: waiting for it to pass would only be waiting. */
type Answer = { ok: true } | { ok: false; wrong: Wrong; detail: string; sure?: boolean } | { ok: null; detail: string };
async function ask(app: AppRow, d: DeploymentRow, id: string): Promise<Answer> {
  const cfg = releaseConfig(d, app), health = healthOf(cfg);
  if (health.by !== 'http') {
    const said = await on.inside(id, health);
    if (said.is === 'well') return { ok: true };
    if (said.is === 'unreachable') return { ok: null, detail: said.detail };
    return { ok: false, wrong: said.is === 'cmd_failed' && said.exit !== undefined ? { exit: said.exit } : said.is, detail: said.is === 'silent' ? NOTHING_ANSWERS : said.detail, sure: said.is === 'ended' };
  }
  const said = await on.probe(id, { port: cfg.port, path: health.path, host: appAuthority(app.slug) });
  if (said.kind === 'unreachable') return { ok: null, detail: said.detail };
  if (said.kind === 'answered') return passes(said.status, cfg.health_allow_auth) ? { ok: true } : { ok: false, wrong: said.status, detail: `${health.path} answered ${said.status}` };
  return said.asked === false || !await on.vmAnswers(id) ? { ok: false, wrong: 'silent', detail: NOTHING_ANSWERS } : { ok: false, wrong: 'no_answer', detail: said.detail };
}

/** Whether its last start was one from nothing. A wake with its memory is none; where its host does not say which, it goes on as it was. */
const fromNothing = ({ started = null, remembers }: VmState): boolean => started !== null && remembers === false;
/** Whether that was since the app last started. */
const sinceStart = (at: Date | null, vm: VmState): boolean => !!at && (!fromNothing(vm) || at.getTime() >= vm.started!);
/**
 * Whether what was written of a VM says that its app was well since it last started. One that sleeps or is on its way has
 * that in `healthySince` (atRest). One that sleeps and has neither that nor a bad answer from before it woke was well too:
 * a control plane from before this wrote it.
 */
function wasWell(rt: VmRow, vm: VmState): boolean {
  return sinceStart(rt.healthySince, vm)
    || (rt.health === 'sleeping' && !fromNothing(vm) && (!rt.unhealthySince || rt.unhealthySince.getTime() >= (vm.started ?? 0)))
    || (sinceStart(rt.unhealthySince, vm) && (rt.health === 'healthy' || (rt.health === 'unhealthy' && rt.detail !== HOST_LOST)));
}

/** What tells the next looks that its app was well in this start, whatever else is written of it. */
const wellSince = (rt: VmRow, vm: VmState, now: Date): Date => (rt.healthySince && sinceStart(rt.healthySince, vm) ? rt.healthySince : new Date(vm.started ?? now));
/**
 * What is kept of a VM that is not asked, asleep, on its way or on a host that is lost: whether its app was well, and for
 * how long it was bad. Only a start from nothing ends that, or a restart.
 */
function atRest(rt: Vm, vm: VmState, now: Date): { well: boolean; kept: Pick<VmPatch, 'healthySince'> & { unhealthySince: Date | null } } {
  const well = !isRestarting(rt.restart) && wasWell(rt, vm);
  // One that waits for its cold restart keeps its bad answer as it is: visitors go by it (well).
  const since = rt.restart === 'cold' ? rt.unhealthySince : sinceStart(rt.unhealthySince, vm) ? unasked(rt, now.getTime()) : null;
  return { well, kept: { healthySince: well ? wellSince(rt, vm, now) : null, unhealthySince: since } };
}

/**
 * Since when its bad answers go on, without the time it slept: it may have slept since the last look at it, seen asleep or
 * not. With its memory it goes on as it was before, and without, it has given none yet. An app that is not well yet since
 * its start is at it from the moment it woke. Of one that was well nothing is known of then: it may have been well again.
 */
function badSince(rt: VmRow, vm: VmState, good: boolean, now: Date): Date | null {
  const since = rt.unhealthySince, { started = null } = vm;
  if (!since || started === null || since.getTime() >= started) return since;
  if (fromNothing(vm)) return null;
  // Moved once for each wake, at the first look since.
  if ((rt.checkedAt?.getTime() ?? 0) >= started) return since;
  // Never past the wake for one that starts: that tells it from an answer of this wake (wasWell).
  return good ? unasked(rt, now.getTime()) : new Date(Math.min(unasked(rt, started)!.getTime(), started - 1));
}

/** One look at one VM that serves. */
async function checkVm(app: AppRow, d: DeploymentRow, at: Vm, rows: VmRow[], clock: () => Date): Promise<void> {
  const seen = await look(app, at.id);
  if (!seen) return;
  const { v: rt } = seen, id = rt.sandboxId;
  const vm = await on.vmState(id);

  if (app.stoppedAt) {
    // Asked to stop, and the stop never reached the VM.
    if (vm.state === 'running') await stopCold(app, d, id, 'down');
    return;
  }
  // Setting its timer, or starting it, goes by the app as its owner last wrote it: a region's copy may be behind.
  if (offPolicy(app, vm) || (DOWN.includes(vm.state) && sleepMinutesOf(app) === 0)) {
    const written = await asItIs(app.id);
    if (!written || written.stoppedAt || written.currentDeploymentId !== d.id) return;
    app = written;
    if (offPolicy(app, vm)) await setSleepPolicy(app, d, id);
  }
  if (isRestarting(rt.restart) && (await step(app, d, rt, vm, rows)).took) return;
  // The platform takes it off that host, from its backup or as failed (reconciler.ts), once there is room: nothing to ask or to do here.
  if (vm.state === 'running' && vm.hostLost) {
    // Nor is it asked: for how long is not time it was bad. That it has a bad answer keeps visitors and releases off it.
    const now = clock(), { kept } = atRest(rt, vm, now);
    await conclude(seen, { health: 'unhealthy', detail: HOST_LOST, checkedAt: now, ...kept, unhealthySince: kept.unhealthySince ?? now });
    return;
  }
  if (vm.state === 'running') {
    // It runs, so what was asked is done but for the answer. One still waiting for its turn is an app like any other meanwhile.
    const restart = rt.restart === 'start' ? 'check' : rt.restart;
    const said = await meanwhile(() => ask(app, d, id)), now = clock(), lost = lostProgram(vm);
    const answer: Answer = said.ok && lost ? { ok: false, wrong: 'told_to_end', detail: 'its program was told to end' } : said;
    // It went down after it was read, to sleep or stopped: the answer says nothing about the app.
    if (!answer.ok && (await on.vmState(id)).state !== 'running') return;
    // It has the time to start that a deploy gives it at every start, not only at its first: until the first good answer
    // of that start. What was written tells of one: `good`, or that it was well, or sick, since then. Woken with its
    // memory it goes on as it was, which is no start; without, it is one. Not known which: as with it.
    const limitMs = startMs(releaseConfig(d, app)), started = vm.started ?? null, good = wasWell(rt, vm);
    // Bad since before it last woke, and not well yet: it is still at that start, and has what is left of its time.
    const bad = badSince(rt, vm, good, now), startedAt = !good && bad && started !== null ? Math.min(bad.getTime(), started) : started;
    if (answer.ok === null) {
      await conclude(seen, { health: 'unknown', detail: storable(answer.detail, d), restart, checkedAt: now, ...notAsked(rt, startedAt !== started, now), healthySince: good ? wellSince(rt, vm, now) : null });
      return;
    }
    if (answer.ok) {
      const since = rt.health === 'healthy' && rt.healthySince && sinceStart(rt.healthySince, vm) ? rt.healthySince : now;
      const settled = now.getTime() - since.getTime() >= HEALTH.settledMs;
      const said = await conclude(seen, { health: 'healthy', detail: null, restart: restart === 'cold' ? restart : null, checkedAt: now, healthySince: since, unhealthySince: null, ...(settled ? { restarts: 0, nextRestartAt: null } : {}) });
      if (said && rt.health === 'sleeping') platformLine(app, `${id}:${now.getTime()}`, { what: 'awake' }, { vm: id, release: d.seq });
      // Down for as long as a recovery takes to begin, and up for the first time since.
      if (said && rt.restarts > 0 && rt.health !== 'healthy' && (rt.healthySince === null || rt.unhealthySince !== null)) platformLine(app, `${rt.id}:${now.getTime()}`, { what: 'recovered' }, { vm: id, release: d.seq });
      return;
    }
    const detail = answer.wrong === 'silent' ? NOTHING_ANSWERS : storable(answer.detail, d);
    const since = bad ?? now;
    const starting = startedAt !== null && !good && now.getTime() - startedAt < limitMs;
    const sick = lost || answer.sure || (!starting && now.getTime() - since.getTime() >= HEALTH.unhealthyMs);
    // One bad answer is not an outage: it reads unhealthy once it has lasted. Well or sick before this start says nothing of it.
    const health = sick ? 'unhealthy' : starting && rt.health !== 'sleeping' ? 'unknown' : rt.health;
    const wasGood = good && health !== 'healthy' && health !== 'unhealthy' ? wellSince(rt, vm, now) : null;
    if (!await conclude(seen, { health, detail: stillSaid(rt.detail, detail), restart, checkedAt: now, unhealthySince: since, healthySince: wasGood })) return;
    if (sick) await recover(seen, d, now, async () => {
      let r = await meanwhile(() => stopCold(app, d, id, 'up'));
      while (r === 'asked') r = await meanwhile(() => Bun.sleep(ASK.againMs).then(() => stopCold(app, d, id, 'up')));
      if (r === NOT_OURS) return r;
      // The next look finds it stopped and starts it: nothing to lose if this process goes away in between.
      return r.body?.code === 'sandbox_not_running' || r.body?.code === 'in_progress' ? NOT_OURS : r;
    }, 'restart', answer.wrong, detail);
    return;
  }
  const now = clock(), away = leftBehind(app, d, vm), { well: good, kept } = atRest(rt, vm, now);
  // What is written of one that sleeps holds until it runs, unless it started without its memory since.
  const sleeps = rt.health === 'sleeping' && sinceStart(rt.checkedAt ?? now, vm);
  if (MOVING.includes(vm.state) && !away) {
    if (sleeps && !isRestarting(rt.restart)) return;
    await conclude(seen, { health: 'unknown', detail: isRestarting(rt.restart) ? null : `the VM is ${vm.state}`, checkedAt: now, ...kept });
    return;
  }
  // Asleep: stopped for idleness, with its memory. The next request wakes it,
  // and the monitor must not. A cold restart's stop is not sleep. Nor is it for one that no request can wake: its host
  // is lost, and all there was of it.
  if (vm.state === 'stopped' && sleepMinutesOf(app) > 0 && !isRestarting(rt.restart) && !(away && !await on.wakesElsewhere(id))) {
    // Written once as it falls asleep, not on every look at a sleeping app. One that was not well has a bad answer, which tells it.
    if (!sleeps && await conclude(seen, { health: 'sleeping', detail: SLEEPING, checkedAt: now, ...kept, ...(good ? {} : { unhealthySince: kept.unhealthySince ?? now }) }) && rt.health !== 'sleeping') {
      platformLine(app, `${id}:${now.getTime()}`, { what: 'asleep', minutes: sleepMinutesOf(app) }, { vm: id, release: d.seq });
    }
    return;
  }
  // Down.
  const gone = away || !DOWN.includes(vm.state);
  // The release that brings its new VM is on its way, however long that waits for room: no recovery is spent meanwhile.
  const coming = away && !rt.perVm ? await pendingRelease(app.id, db) : null;
  // Of several VMs one is made again for the release there is, never a new one (replace). An app with one:
  // nothing left to bring back: only a new deploy helps, so none of its recoveries is spent, and it says so.
  const lost = gone && !coming && !rt.perVm && await mustNotRestore(d, app);
  const wrong = lost ? new RestoreRefused().message : away ? `${HOST_LOST}${coming ? '; another VM is on its way' : ''}${coming?.errorMessage ? `, and waits: ${coming.errorMessage}` : ''}`
    : gone ? 'the VM no longer exists' : `the VM is ${vm.state}`;
  if (!await conclude(seen, { health: 'unhealthy', detail: coming ? wrong : stillSaid(rt.detail, wrong), checkedAt: now, unhealthySince: rt.unhealthySince ?? now, healthySince: null })) return;
  if (lost || coming) return;
  const start = async () => {
    const r = await (gone ? bootAgain(app, d, rt, away) : startLive(app, d, rt));
    if (r !== NOT_OURS && !gone && !(r && r.status >= 400)) await conclude(seen, { health: 'unknown', unhealthySince: null });
    return r;
  };
  await recover(seen, d, now, start, gone ? 'boot' : 'start', away ? 'host_lost' : gone ? 'gone' : 'down', wrong);
}

export const HOST_LOST = 'the host of its VM is lost';
/** What is `wrong`, with what the last recovery from it was refused with (recover), for as long as the same is wrong. */
const stillSaid = (was: string | null, wrong: string): string => (was?.startsWith(`${wrong}, and `) ? was : wrong);
/**
 * Whether this VM is down on a host that the platform has given up, or was told to stop there, which nothing will ever
 * answer: the platform moves only what runs or starts (reconciler.ts). It is not started there again: another takes its
 * place, and it is deleted, whether or not its host comes back. Not one that holds a volume: it may still run there and
 * write, and a second one on its disk is worse than none.
 */
const leftBehind = (app: AppRow, d: DeploymentRow, vm: VmState): boolean => !!vm.hostLost && (DOWN.includes(vm.state) || vm.state === 'stopping') && !hasVolumes(d, app);

/** What a VM's own route said no with, as it may be kept: it can hold one of the release's secrets. */
const refusal = (r: LoopbackResult, d: DeploymentRow): string => storable(refusalText(r), d);

/**
 * Another VM for the one row `v` lost, if the app should still run it. An app
 * with one VM is deployed again as it was. Of several, only this one is made
 * again, by the deploy worker, which deletes what is left of it and has that end
 * first (worker.ts tend): the others serve on. No other wait: the one before the
 * next recovery is for the VM this makes.
 * `away`: its host was lost, which says nothing about the app: the new one has every try a first one has.
 */
export async function replace(app: AppRow, d: DeploymentRow, v: Vm, away = false): Promise<boolean> {
  if (!v.perVm) return !!await rebuild(app.id, d, null);
  const lost = await withVms(app.id, async (tx, a) => {
    if (a.stoppedAt || a.currentDeploymentId !== d.id) return false;
    if (!await replaceVm(tx, v, away ? { restarts: 0 } : {})) return false;
    await repoint(tx, a);
    return true;
  });
  if (lost) await makeDue(d.id);
  return !!lost;
}
/** As startLive, for a VM that is lost: a volume the release can no longer mount, or an image that went, is a refusal like any other. */
const bootAgain = (app: AppRow, d: DeploymentRow, v: Vm, away = false): Promise<LoopbackResult | null | typeof NOT_OURS> =>
  replace(app, d, v, away).then((n) => (n ? null : NOT_OURS), (e) => {
    if (e instanceof AppVolumeRefusal) return { status: e.status, body: e.body, retryAfterS: null };
    if (e instanceof RestoreRefused) return { status: 409, body: { error: e.message }, retryAfterS: null };
    throw e;
  });

/**
 * Stop this VM of the live release without its memory, once its program was asked to end (askToEnd.ts). 'asked' = it is
 * still at it: call again. To be `up` again it is not stopped while its start would be refused: that refusal. NOT_OURS = the app is no longer to be `want`, also if that changed meanwhile.
 */
async function stopCold(app: AppRow, d: DeploymentRow, vm: string, want: 'up' | 'down'): Promise<LoopbackResult | 'asked' | typeof NOT_OURS> {
  if (await wanted(app.id, d) !== want) return NOT_OURS;
  const no = want === 'up' ? await startRefusal(app.orgId) : null;
  if (no) return { ...no, retryAfterS: null };
  if (!await on.askToEnd(vm)) return 'asked';
  return await wanted(app.id, d) === want ? on.stopVm(d, vm) : NOT_OURS;
}

/**
 * It runs, and its program was asked to end (platform.ts askToEnd): for a stop that the app was started again before,
 * or by a control plane that is gone. What runs there is no longer the app, whatever it answers: if that is to be up,
 * the VM is restarted, for what its owner asked (step) or as a recovery (checkVm).
 */
const lostProgram = (vm: VmState): boolean => vm.state === 'running' && !vm.hostLost && vm.askedMs !== undefined;

/** Start the live release's VM. NOT_OURS = the app is not to run it now; null = it is on its way, or booted again. */
async function startLive(app: AppRow, d: DeploymentRow, v: Vm): Promise<LoopbackResult | null | typeof NOT_OURS> {
  if (await wanted(app.id, d) !== 'up') return NOT_OURS;
  // It would start the app before its volumes are mounted, and what is on its way will not.
  if (await startsEarly(d, app) && await pendingRelease(app.id, db)) return NOT_OURS;
  const r = await on.startVm(d, v.sandboxId);
  // It never ran, so there is no disk to start again from.
  if (r.body?.code === 'sandbox_not_startable') return bootAgain(app, d, v);
  return r.body?.code === 'in_progress' ? null : r;
}

// ── what the owner asked for ──────────────────────────────────────────────

/**
 * One move of a VM toward what app_vms.restart says the owner asked for
 * (state.ts VmRestart). None of it is a recovery, which run out.
 * `took`: this look is over, the app's health is not the question yet.
 * `waits`: another VM goes first. One at a time goes down: the next once this one passed its check.
 * `refused`: what the VM's own route said no with, for the one who asked.
 */
async function step(app: AppRow, d: DeploymentRow, v: Vm, vm: VmState, rows: VmRow[]): Promise<{ took: boolean; waits?: boolean; refused?: LoopbackResult }> {
  if (vm.state === 'running') {
    const lost = lostProgram(vm);
    if (v.restart === 'start' && lost) {
      await write(v, { restart: 'cold' });
      return { took: true };
    }
    if (v.restart !== 'cold') return { took: false };
    // One without its program serves nobody: it waits for no other's turn.
    if (!lost && (!await isNext(app, d, v, rows) || !await isNext(app, d, v, await vmsNow(v.appId)))) return { took: false, waits: true };
    const r = await stopCold(app, d, v.sandboxId, 'up');
    if (r === 'asked' || r === NOT_OURS) return { took: true };
    // Or it is going down by itself, with its memory: then it is woken to be stopped without.
    if (r.status < 400 || r.body?.code === 'sandbox_not_running' || r.body?.code === 'in_progress') return { took: true };
    await write(v, { detail: refusal(r, d), restart: null });
    return { took: true, refused: r };
  }
  const away = leftBehind(app, d, vm);
  if (!DOWN.includes(vm.state) && !away) return { took: false };
  // Down without its memory, a start is all that is left. Asleep with it, it is
  // woken first: a stop is what lets go of the memory and keeps the disk, and
  // only a running VM can be stopped.
  if (v.restart === 'cold' && await on.stoppedCold(v.sandboxId)) {
    if (v.perVm) await db.update(appVms).set({ restart: 'start' }).where(and(eq(appVms.id, v.id), eq(appVms.restart, 'cold')));
    else await db.update(appRuntime).set({ detail: RESTARTING }).where(and(eq(appRuntime.appId, v.appId), eq(appRuntime.detail, COLD_RESTART)));
  }
  const r = await (away ? bootAgain(app, d, v, true) : startLive(app, d, v));
  if (r === NOT_OURS) return { took: true };
  // With another VM on its way there is nothing left to start: the next looks say what that one waits for.
  if (!r || r.status < 400) { await write(v, { health: 'unknown', unhealthySince: null, ...(away ? { restart: null } : {}) }); return { took: true }; }
  // Nothing the app or its owner can change: asked again at the next look, however many it takes.
  return { took: r.status >= 500, refused: r };
}

/**
 * Whether `v` is the next of the app's VMs (`rows`) to go down for a cold restart: none
 * is still on its way back, or on its way at all, but one no longer tried.
 */
const itsTurn = (v: Vm, rows: VmRow[]): boolean => !rows.some((o) => o.id !== v.id && o.deploymentId === v.deploymentId && (o.state === 'serving'
  ? o.restart === 'start' || o.restart === 'check' || (o.restart === 'cold' && o.id < v.id)
  : o.state !== 'draining' && (o.sandboxId !== null || o.restarts < HEALTH.maxRecoveries)));
/** The same, but for those that have no VM while no more may be spent: nobody knows when they will (worker.ts advance), and the restart does not wait for it. */
const isNext = async (app: AppRow, d: DeploymentRow, v: Vm, rows: VmRow[]): Promise<boolean> =>
  itsTurn(v, rows) || (itsTurn(v, rows.filter((o) => o.sandboxId)) && !!await spendRefusal(app.orgId, d.createdBy));

/**
 * Do now what the next health passes would for an app its owner just stopped,
 * restarted or gave another sleep policy, so that it does not wait for them. Returns once the
 * first move is made, with its refusal; the rest goes on by itself.
 */
export async function carryOut(appId: string): Promise<LoopbackResult | null> {
  type Move = { again: boolean; refused?: LoopbackResult };
  const moveVm = async (app: AppRow, d: DeploymentRow, at: Vm, rows: VmRow[], first: boolean): Promise<Move> => {
    // Of several only the one whose turn it is is asked about; what it did shows in the rows the next time.
    if (!app.stoppedAt && !first && at.perVm && (!isRestarting(at.restart) || (at.restart === 'cold' && !await isNext(app, d, at, rows)))) return { again: isRestarting(at.restart) };
    const v = (await look(app, at.id))?.v;
    if (!v) return { again: false };
    const vm = await on.vmState(v.sandboxId);
    const settling = MOVING.includes(vm.state) && !leftBehind(app, d, vm);
    if (app.stoppedAt) {
      // Woken just before it was stopped: down as soon as it is up.
      const asked = vm.state === 'running' && await stopCold(app, d, v.sandboxId, 'down') === 'asked';
      return { again: settling || asked };
    }
    if (offPolicy(app, vm)) await setSleepPolicy(app, d, v.sandboxId);
    if (!isRestarting(v.restart)) return { again: false };
    if (settling) return { again: true };
    const { took, waits, refused } = await step(app, d, v, vm, rows);
    return { again: (took || !!waits) && !refused, refused };
  };
  const move = async (first = false): Promise<Move> => {
    const app = await asItIs(appId);
    const d = app && await liveRelease(app);
    if (!app || !d) return { again: false };
    let rows = await vmsNow(appId);
    // As in checkApp: an app from before app_vms, or one that a control plane from before it changed, has no row yet that says so.
    if (!agree(rows, app)) rows = await withVms(appId, vmsOf) ?? [];
    const moves = await Promise.all(serving(rows).filter((v) => app.stoppedAt || v.deploymentId === d.id).map((v) => moveVm(app, d, v, rows, first)));
    return { again: moves.some((m) => m.again), refused: moves.find((m) => m.refused)?.refused };
  };
  const first = await move(true);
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
async function setSleepPolicy(app: AppRow, d: DeploymentRow, vm: string): Promise<void> {
  const r = await on.syncSleepPolicy(d, vm, sleepMinutesOf(app));
  if (r.status >= 400) console.warn(`[apps] ${app.id}: sleep policy not set on ${vm}: ${refusal(r, d)}`);
}

/** The live VM has another sleep policy than `app` says. */
function offPolicy(app: AppRow, vm: VmState): boolean {
  if (vm.autoStopMinutes === undefined || (vm.state !== 'running' && vm.state !== 'stopped')) return false;
  const want = sleepPolicy(sleepMinutesOf(app));
  return (vm.autoStopMinutes ?? 0) !== want.auto_stop_minutes || vm.autoResume !== want.auto_resume;
}

/** The VM went down before a recovery reached it, or its owner acted on the app since: what they asked for is the next look's. */
const NOT_OURS: unique symbol = Symbol('not ours');
/** Said of a recovery that has to wait, and of one that was refused. */
const WAITS = { restart: 'its restart waits', start: 'its start waits', boot: 'another VM waits' };
const REFUSED = { restart: 'its VM could not be restarted', start: 'it could not be started', boot: 'another VM could not be made' };
/** Run one bounded recovery from what is `wrong` (`said`: in the words the app shows), if one is allowed now. */
async function recover(seen: Seen, d: DeploymentRow, now: Date, act: () => Promise<LoopbackResult | null | typeof NOT_OURS>, by: keyof typeof WAITS, wrong: Wrong, said: string): Promise<void> {
  const { v } = seen, { appId } = v, done = v.restarts;
  if (done >= HEALTH.maxRecoveries || (v.nextRestartAt && v.nextRestartAt > now)) return;
  // Counted before it runs: a recovery that takes this process down with it still counts.
  // So is the start that a stop is to be followed by: who keeps the app's health can change during the stop (vms.ts
  // rowsDecide), and what is concluded after it is then lost.
  const stops = by === 'restart', what = { restart: 'restarted', start: 'started', boot: 'booted again' }[by];
  if (!await conclude(seen, { restarts: done + 1, nextRestartAt: new Date(now.getTime() + backoffMs(done)), ...(stops ? { restart: 'start' as const } : { detail: said }) })) return;
  const r = await act();
  const asBefore = stops ? { restart: v.restart, detail: v.detail } : {};
  // Not a recovery then, and nothing for the next look to start.
  if (r === NOT_OURS) { await conclude(seen, { restarts: done, nextRestartAt: v.nextRestartAt, ...asBefore }); return; }
  const no = r && r.status >= 400 ? r : null, why = no && refusal(no, d);
  // Beside what is wrong, but where that may be the network between the VM and here: no alert goes by that one (alerts.ts).
  const but = (how: string) => (said === NOTHING_ANSWERS ? said : `${said}, and ${how}: ${why}`);
  if (no && refusalOf(no, 'boot_failed') instanceof NotYet) {
    const detail = but(WAITS[by]);
    // Once for the whole wait.
    if (detail !== v.detail) console.warn(`[apps] ${appId}: unhealthy, ${WAITS[by]}: ${why}`);
    await conclude(seen, { restarts: done, nextRestartAt: new Date(now.getTime() + HEALTH.waitMs), ...asBefore, detail });
    return;
  }
  console.warn(`[apps] ${appId}: unhealthy, ${why ? `could not be ${what}: ${why}` : `${what} (${done + 1}/${HEALTH.maxRecoveries})`}`);
  platformLine(seen.app, `${v.id}:${now.getTime()}`, { what: 'recovery', wrong, by, asked: !why, try: { n: done + 1, of: HEALTH.maxRecoveries } }, { vm: v.sandboxId, release: d.seq });
  if (why) await conclude(seen, { ...asBefore, detail: but(REFUSED[by]) });
  else if (stops) await conclude(seen, { detail: null, restart: 'start', unhealthySince: null, health: 'unknown' });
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

/** Keep the VMs' own latest usage samples, in every minute once: their memory together, their CPU on average (they are all of one size). Nothing new is measured. Where telemetry is stored, each VM's go there as well. */
async function sample(app: AppRow, d: DeploymentRow, vms: Vm[], now: Date, sampledAt: number | null): Promise<void> {
  // Asleep, none has anything to say.
  if (vms.every((v) => v.health === 'sleeping')) return;
  const t = Math.floor(now.getTime() / 1000);
  if (sampledAt !== null && Math.floor(t / MIN) <= Math.floor(sampledAt / MIN)) return;
  const { liveUtil, LIVE_STALE_MS } = await import('../api/sandboxes');
  // What a VM's own kernel says it has and can still give. Nothing in its place where it says none: the host's number holds the file cache too.
  const own = (m: any) => (now.getTime() - Date.parse(m?.vmMem?.at) < LIVE_STALE_MS ? guestMemory(m.vmMem) : null);
  const used = (await db.select({ id: sandboxes.id, state: sandboxes.state, metadata: sandboxes.metadata, ramMb: sandboxes.ramMb }).from(sandboxes)
    .where(and(inArray(sandboxes.id, vms.map((v) => v.sandboxId)), eq(sandboxes.state, 'running')))).flatMap((s) => { const u = liveUtil(s); return u ? [{ id: s.id, ...u, limit: u.mem_limit_mb ?? s.ramMb, own: own(s.metadata) }] : []; });
  if (used.length && sampleDue(app.id, now)) offerSamples(app, d.seq, now, used);
  const [rt] = await db.select({ metrics: appRuntime.metrics }).from(appRuntime).where(eq(appRuntime.appId, app.id)).limit(1);
  const points = rt?.metrics ?? [];
  const known = (of: (number | null)[]) => of.filter((n): n is number => typeof n === 'number');
  const sum = (of: number[]) => of.reduce((a, b) => a + b, 0), cpus = known(used.map((u) => u.cpu_pct)), mems = used.filter((u) => typeof u.mem_used_mb === 'number');
  const owns = mems.flatMap((u) => u.own ?? []), mb = (bytes: number[]) => Math.round(sum(bytes) / 2 ** 20);
  // Every point says how much memory its own VMs had: the next one can have more of them, or larger ones.
  const point: AppMetricPoint = {
    t, cpu_pct: cpus.length ? Math.round(sum(cpus) / cpus.length * 100) / 100 : null,
    mem_mb: mems.length ? Math.round(sum(mems.map((u) => u.mem_used_mb!)) * 100) / 100 : null,
    vms: mems.length, mem_limit_mb: mems.length ? sum(mems.map((u) => u.limit)) : null,
    // Of so many VMs nothing was heard: the load is at least this, and can be more (autoscale.ts).
    cpu_missing: vms.length - cpus.length,
    ...(owns.length && owns.length === mems.length ? { mem_own_mb: mb(owns.map((o) => o.used)), mem_own_limit_mb: mb(owns.map((o) => o.total)) } : {}),
  };
  if (point.cpu_pct === null && point.mem_mb === null) return;
  const metrics = keepPoints([...points, point], t);
  await db.insert(appRuntime).values({ appId: app.id, metrics }).onConflictDoUpdate({ target: appRuntime.appId, set: { metrics } });
}

// ── the loop ──────────────────────────────────────────────────────────────

/**
 * Every app in this region with a live release: those that should run, whether they have a VM or not, and those stopped
 * that still have one running or going away. A static site has no VM and nothing to look at, but for what a release
 * before it left: its VMs, and that they decided.
 */
async function due(): Promise<AppRow[]> {
  return db.select().from(apps).where(and(isNull(apps.deletedAt),
    sql`(${apps.stoppedAt} IS NULL OR EXISTS (SELECT 1 FROM app_vms v WHERE v.app_id = ${apps.id} AND v.state <> 'serving')
      OR EXISTS (SELECT 1 FROM sandboxes s WHERE s.state = 'running' AND s.deleted_at IS NULL
      AND (s.id = ${apps.currentSandboxId} OR s.id IN (SELECT v.sandbox_id FROM app_vms v WHERE v.app_id = ${apps.id}))))`,
    sql`EXISTS (SELECT 1 FROM ${appDeployments} d WHERE d.id = ${apps.currentDeploymentId}
      AND (d.site_id IS NULL OR EXISTS (SELECT 1 FROM app_vms v WHERE v.app_id = ${apps.id}) OR EXISTS (SELECT 1 FROM app_runtime r WHERE r.app_id = ${apps.id} AND r.per_vm)))`,
  )).orderBy(apps.id); // the same in every pass, so that no app waits for two of them
}

let passing = false, passedAt: Date | null = null;
/** When this process last had looked at every app: null, never. */
export const lastPassAt = (): Date | null => passedAt;
/** Every app once. A pass can take minutes, so each check is stamped when it is made; `at`: the time a test wants it to be. */
export async function monitorPass(at?: Date): Promise<void> {
  const clock = () => at ?? new Date();
  if (passing) return;
  passing = true;
  try {
    // An organization whose grant was taken back can no longer see its apps: nothing brings their VMs back.
    const rows = (await due()).filter((a) => appsEnabled(a.orgId));
    const looked: string[] = [];
    let next = 0, over = false;
    const looks = Promise.all(Array.from({ length: Math.min(HEALTH.asks, rows.length) }, async () => {
      for (let a = rows.shift(); a; a = rows.shift()) {
        const now = performance.now();
        next = Math.max(next + HEALTH.apartMs, now);
        if (next > now) await Bun.sleep(next - now);
        try { await checkApp(a, clock); looked.push(a.id); }
        catch (e: any) { console.warn(`[apps] health of ${a.id}: ${e?.message ?? e}`); }
      }
    })).then(() => { over = true; });
    // Their states meanwhile, for all those looked at since the last time together.
    while (!over || looked.length) {
      if (!over) await Promise.race([looks, Bun.sleep(HEALTH.stateMs)]);
      const ids = looked.splice(0, 200);
      if (ids.length) await inTurn(() => refreshAppStates(ids)).catch((e) => console.warn(`[apps] state of ${ids.length} apps: ${e?.message ?? e}`));
    }
    passedAt = clock();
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
