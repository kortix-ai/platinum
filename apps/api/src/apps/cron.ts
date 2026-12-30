// Cron jobs: a command that an app runs on a schedule, each time in a VM of its own made from the live release, as a
// release command's is. So it also runs while the app sleeps, and never takes anything from the app's own VMs.
//
// Two steps, both by the region's leader:
//   startDue   a job is due: its next time is set and a row says what becomes of this one, both in one transaction;
//   look       one short step of a run: make its VM, send the command, ask how it goes, end the VM. The command goes on
//              in its VM on its own (platform.ts startCmd), so nothing waits for it, and a new control plane finds it there.
//
//   running ─▶ succeeded | failed | timed_out | cancelled        skipped and missed: nothing was run
//
// SENT ONCE. sent_at is written before the command is, so a control plane that dies in between leaves a run that failed
// and says that nobody knows; it is never sent again.
//
// ONE AT A TIME. The next run waits until this one can write no more (endVm). Until then look_at is set, and an index
// allows one such row a job. What is due meanwhile is skipped, not queued.
//
// NO STORM. The next time is always counted from now, or from this one if our clock is behind the database's. What came
// due while nothing here ran is one row that says missed, or, if that is only minutes ago, one run.
import { and, desc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { nextCronTime } from './cronClock';
import { liveRelease, releaseConfig } from './deploys';
import { releaseSecrets } from './env';
import { NOT_SHOWN, tailBytes, type Tx } from './log';
import { NotYet, Refused, VmNotWanted, platform, type Platform } from './platform';
import { redact } from './redact';
import { appDeployments, appCronRuns, appCrons, apps, isSite, type AppCronRunStatus } from './schema';
import { spendRefusal } from './spend';
import type { AppRow, CronRow, CronRunRow, DeploymentRow } from './state';
import { AppVolumeRefusal, admitAppVolumes } from './volumes';

export const CRON = {
  /** Jobs an app can have. */
  perApp: 10,
  everyMs: 5_000,
  /** Due longer ago than this: it is not made up for. */
  lateMs: 5 * 60_000,
  bootMaxMs: 10 * 60_000,
  /** After the time limit, for a VM that has not said that it stopped the command. */
  graceMs: 2 * 60_000,
  pollMs: 1_000,
  /** A run is watched this closely for so long, then looked at every everyMs. */
  closeMs: 30_000,
  leaseMs: 60_000,
  /** Runs in hand at once; the others wait for their turn. Those that are over have places of their own: their VMs only cost money. */
  perProcess: 50, perProcessEnding: 25,
  /** Jobs started at once, and in one pass. */
  batch: 50, perPass: 500,
  /** A job that could not be started is left out for so long, so that it does not keep the others from their turn. */
  putOffMs: 30_000,
  keepRuns: 50, keepDays: 30, outputMax: 16 * 1024, errorMax: 500,
};

let on: Platform = platform;
export function __setCronPlatformForTests(p: Partial<Platform> | null): void { on = p ? { ...platform, ...p } : platform; }

const appOf = async (id: string): Promise<AppRow | null> => (await dbGlobal.select().from(apps).where(eq(apps.id, id)).limit(1))[0] ?? null;
const inMs = (ms: number) => sql`now() + ${`${Math.round(ms)} milliseconds`}::interval`;

// ── what is due ───────────────────────────────────────────────────────────

/** Run it from this release, or do not and say why; null: the app runs nothing now, which is not worth a row. */
export type Verdict = { release: DeploymentRow } | { skip: string } | null;
export async function verdict(cron: Pick<CronRow, 'orgId' | 'createdBy'>, app: AppRow | null): Promise<Verdict> {
  if (!app || app.deletedAt || app.stoppedAt || !appsEnabled(cron.orgId)) return null;
  const release = await liveRelease(app);
  if (release?.status !== 'live') return null;
  if (isSite(release.source)) return { skip: 'the app is a static site, which has no VM to run a command in' };
  const spend = await spendRefusal(cron.orgId, cron.createdBy);
  if (spend) return { skip: spend.body.code === 'insufficient_credits' ? 'insufficient credits: add some under Billing' : spend.body.error };
  // The same question a deploy asks. A disk that one VM alone can write is the app's, and is never taken from it.
  try { await admitAppVolumes(cron.orgId, null, releaseConfig(release, app).volumes); }
  catch (e) {
    if (!(e instanceof AppVolumeRefusal)) throw e;
    return { skip: e.body.code === 'volume_not_shared' ? `volume ${e.body.volume} can be written by one VM only, and the app has it` : e.body.error };
  }
  return { release };
}

const NOT_ENDED = 'the run before it had not ended';

/** Write down a time at which nothing was run. The same reason again adds to the row there is: a job of every minute would fill its list with it. */
async function note(tx: Tx, cron: CronRow, at: Date, status: 'skipped' | 'missed', error: string): Promise<void> {
  const [last] = await tx.select({ id: appCronRuns.id, status: appCronRuns.status, error: appCronRuns.error }).from(appCronRuns)
    .where(eq(appCronRuns.cronId, cron.id)).orderBy(desc(appCronRuns.id)).limit(1);
  if (last?.status === status && last.error === error) {
    await tx.update(appCronRuns).set({ times: sql`${appCronRuns.times} + 1`, scheduledAt: at, finishedAt: sql`now()` }).where(eq(appCronRuns.id, last.id));
    return;
  }
  await tx.insert(appCronRuns).values({ ...rowOf(cron, at), status, error: error.slice(0, CRON.errorMax), finishedAt: new Date() });
  await prune(tx, cron.id);
}
const rowOf = (cron: CronRow, at: Date) => ({ id: `crr_${ulid()}`, cronId: cron.id, appId: cron.appId, orgId: cron.orgId, scheduledAt: at, timeoutS: cron.timeoutS });

/** Start a run of `release`; null while the job has one. The caller holds the job's row. */
export async function startRun(tx: Tx, cron: CronRow, at: Date, release: DeploymentRow): Promise<CronRunRow | null> {
  const [run] = await tx.insert(appCronRuns).values({ ...rowOf(cron, at), deploymentId: release.id, release: release.seq, lookAt: sql`now()` })
    .onConflictDoNothing({ target: appCronRuns.cronId, where: sql`look_at IS NOT NULL` }).returning();
  if (run) await prune(tx, cron.id);
  return run ?? null;
}

/** Run it now, whatever its schedule says: the run, or why there is none. */
export async function runNow(cron: CronRow): Promise<{ run: CronRunRow } | { not: string }> {
  const v = await verdict(cron, await appOf(cron.appId));
  if (!v) return { not: 'the app is stopped, or has no live release' };
  if ('skip' in v) return { not: v.skip };
  return db.transaction(async (tx) => {
    const [held] = await tx.select().from(appCrons).where(eq(appCrons.id, cron.id)).for('update');
    if (!held) return { not: 'the job was deleted' };
    const run = await startRun(tx, held, new Date(), v.release);
    return run ? { run } : { not: NOT_ENDED };
  });
}

/** Only the newest are kept. One whose VM is still to be ended is not deleted. */
const prune = (tx: Tx, cronId: string) => tx.execute(sql`
  DELETE FROM app_cron_runs WHERE cron_id = ${cronId} AND look_at IS NULL
     AND id NOT IN (SELECT id FROM app_cron_runs WHERE cron_id = ${cronId} ORDER BY id DESC LIMIT ${CRON.keepRuns})`);

async function fire(id: string): Promise<void> {
  const [seen] = await db.select().from(appCrons).where(eq(appCrons.id, id)).limit(1);
  if (!seen) return;
  // Asked before the job's row is held: it reads other tables, and another database.
  const app = await appOf(seen.appId), v = await verdict(seen, app);
  await db.transaction(async (tx) => {
    // As it is now: an edit can have moved it, and another control plane can have been here.
    const [cron] = await tx.select().from(appCrons).where(and(eq(appCrons.id, id), sql`${appCrons.nextRunAt} <= now()`)).for('update');
    if (!cron) return;
    // A delete of the app that died half way.
    if (app?.deletedAt) { await tx.delete(appCrons).where(eq(appCrons.id, id)); return; }
    const at = cron.nextRunAt!, now = new Date();
    let next: Date | null = null, broken: string | null = null;
    try { next = nextCronTime(cron.schedule, cron.timezone, at > now ? at : now); }
    catch (e: any) { broken = `the schedule can no longer be read, and is turned off: ${e?.message ?? e}`; }
    await tx.update(appCrons).set({ nextRunAt: next }).where(eq(appCrons.id, id));
    if (broken) return note(tx, cron, at, 'skipped', broken);
    if (!v) return;
    if (now.getTime() - at.getTime() > CRON.lateMs) return note(tx, cron, at, 'missed', 'Platinum could not start it in time');
    if ('skip' in v) return note(tx, cron, at, 'skipped', v.skip);
    if (!await startRun(tx, cron, at, v.release)) await note(tx, cron, at, 'skipped', NOT_ENDED);
  });
}

/** Jobs that could not be started, and until when they are left out. Only the leader starts any, so its memory is enough. */
const putOff = new Map<string, number>();
export async function startDue(): Promise<void> {
  for (const [id, until] of putOff) if (until <= Date.now()) putOff.delete(id);
  for (let left = CRON.perPass; left > 0;) {
    const want = Math.min(CRON.batch, left);
    const due = await db.select({ id: appCrons.id }).from(appCrons)
      .where(and(sql`${appCrons.nextRunAt} <= now()`, notInArray(appCrons.id, [...putOff.keys()]))).orderBy(appCrons.nextRunAt).limit(want);
    const done = await Promise.allSettled(due.map((c) => fire(c.id)));
    const failed = done.flatMap((d, i) => (d.status === 'rejected' ? [{ id: due[i]!.id, why: d.reason?.message ?? d.reason }] : []));
    for (const f of failed) putOff.set(f.id, Date.now() + CRON.putOffMs);
    if (failed.length) console.warn(`[apps] ${failed.length} cron jobs could not be started, the first ${failed[0]!.id}: ${failed[0]!.why}`);
    if (due.length < want) return;
    left -= due.length;
  }
}

// ── a run ─────────────────────────────────────────────────────────────────

type End = { status: Exclude<AppCronRunStatus, 'running' | 'missed'>; error?: string; exitCode?: number; output?: string };
/** It is over; its VM goes next. What was said is kept without the app's secrets. */
async function finish(run: CronRunRow, d: DeploymentRow | null, end: End): Promise<number> {
  const secrets = d && releaseSecrets(d);
  const shown = (s: string) => (secrets ? redact(s.replaceAll('\0', ''), secrets) : NOT_SHOWN.trim());
  await db.update(appCronRuns).set({
    status: end.status, finishedAt: sql`now()`, exitCode: end.exitCode ?? null,
    error: end.error ? shown(end.error).slice(0, CRON.errorMax) : null,
    output: end.output ? tailBytes(shown(end.output), CRON.outputMax) : null,
  }).where(and(eq(appCronRuns.id, run.id), eq(appCronRuns.status, 'running')));
  return 0;
}

/** Why it is to stop, or null: the job, its app, or the app's owner is gone. */
async function unwanted(cron: CronRow | undefined, app: AppRow | null): Promise<string | null> {
  if (!app || app.deletedAt) return 'the app was deleted';
  if (app.stoppedAt) return 'the app was stopped';
  return cron ? null : 'the job was deleted';
}

/** Whether the time limit of a run and the grace are over. The database wrote when it was sent, so its clock says: this one's can be ahead. */
async function pastLimit(run: CronRunRow): Promise<boolean> {
  const [past] = await db.select({ id: appCronRuns.id }).from(appCronRuns).where(and(eq(appCronRuns.id, run.id),
    sql`coalesce(${appCronRuns.sentAt}, ${appCronRuns.createdAt}) + ${`${run.timeoutS * 1000 + CRON.graceMs} milliseconds`}::interval < now()`)).limit(1);
  return !!past;
}

/** One step of a run. When to look again, null: never. */
async function look(run: CronRunRow): Promise<number | null> {
  if (run.status !== 'running') return endVm(run);
  const [[cron], app, [d]] = await Promise.all([
    db.select().from(appCrons).where(eq(appCrons.id, run.cronId)).limit(1), appOf(run.appId),
    db.select().from(appDeployments).where(eq(appDeployments.id, run.deploymentId!)).limit(1),
  ]);
  const stop = await unwanted(cron, app);
  if (stop) return finish(run, d ?? null, { status: 'cancelled', error: stop });
  if (!d) return finish(run, null, { status: 'failed', error: 'its release is gone' });
  const late = Date.now() - run.createdAt.getTime() > CRON.bootMaxMs;
  const notStarted = (why: string) => finish(run, d, { status: 'failed', error: `its VM could not start: ${why}` });

  if (!run.sandboxId) {
    try { await on.createCronVm(app!, d, releaseConfig(d, app!), run, cron!.createdBy); return 0; }
    catch (e) {
      if (e instanceof VmNotWanted) return 0;
      if (e instanceof NotYet) return late ? notStarted(e.message) : e.retryMs;
      if (!(e instanceof Refused)) throw e;
      return e.code === 'quota' ? finish(run, d, { status: 'skipped', error: e.message }) : notStarted(e.message);
    }
  }
  const vm = await on.vmState(run.sandboxId);
  if (vm.state !== 'running' || vm.hostLost) {
    if (run.sentAt) return finish(run, d, { status: 'failed', error: 'its VM was lost while it ran. It may have finished' });
    if (!late && ['provisioning', 'starting'].includes(vm.state)) return CRON.pollMs / 2;
    return notStarted(vm.error || (late ? 'it took too long' : `it ended as ${vm.state}`));
  }
  if (!run.sentAt) {
    const [mine] = await db.update(appCronRuns).set({ sentAt: sql`now()` })
      .where(and(eq(appCronRuns.id, run.id), eq(appCronRuns.status, 'running'), isNull(appCronRuns.sentAt))).returning({ id: appCronRuns.id });
    if (!mine) return 0;
    let process: string;
    try { process = await on.startCmd(run.sandboxId, cron!.command, run.timeoutS * 1000, 'pt-cron'); }
    catch (e: any) {
      if (e instanceof Refused) return finish(run, d, { status: 'failed', error: `the command could not be started: ${e.message}` });
      console.warn(`[apps] cron run ${run.id}: no answer to the send: ${e?.message ?? e}`);
      return finish(run, d, { status: 'failed', error: 'its VM did not answer when the command was sent. It may have run' });
    }
    await db.update(appCronRuns).set({ process }).where(eq(appCronRuns.id, run.id));
    return CRON.pollMs / 2;
  }
  if (!run.process) return finish(run, d, { status: 'failed', error: 'the control plane was replaced just as the command was sent. It may have run' });
  let end: Awaited<ReturnType<Platform['cmdEnd']>>;
  try { end = await on.cmdEnd(run.sandboxId, run.process); }
  catch (e: any) {
    if (!await pastLimit(run)) return CRON.everyMs;
    console.warn(`[apps] cron run ${run.id}: its VM stopped answering: ${e?.message ?? e}`);
    return finish(run, d, { status: 'failed', error: 'its VM stopped answering. It may have finished' });
  }
  const tooLong = `it was still running after ${run.timeoutS} s`;
  if (!end) return await pastLimit(run) ? finish(run, d, { status: 'timed_out', error: tooLong }) : CRON.pollMs;
  if ('lost' in end) return finish(run, d, { status: 'failed', error: `its VM started again while it ran: ${end.lost}` });
  if (end.timedOut) return finish(run, d, { status: 'timed_out', error: tooLong, output: end.output });
  return finish(run, d, { status: end.exitCode === 0 ? 'succeeded' : 'failed', exitCode: end.exitCode, output: end.output });
}

/**
 * Delete the VM of a run that is over, and hold the job until its command can write no more.
 *
 * It cannot if it was never sent: sent_at is written before it is, and only while the run is running. Nor once its host
 * says that the VM is gone. Nor after its time limit: the VM stops it then by itself, so a host that is never heard of
 * again, or a delete that is refused each time, does not hold the job up for good. What is left is a program that the
 * command put in a session of its own, in a VM that could not be deleted.
 *
 * A VM that is not deleted by then has its lifetime, and the sweep of those (sandboxTtl.ts) goes on asking.
 */
async function endVm(run: CronRunRow): Promise<number | null> {
  const past = await pastLimit(run);
  if (run.sandboxId) {
    try {
      if ((await on.vmState(run.sandboxId)).state !== 'gone') await on.deleteVm({ orgId: run.orgId, createdBy: null, config: null }, run.sandboxId);
      if (run.sentAt && !past && !await on.hostEndedVm(run.sandboxId)) return CRON.pollMs;
    } catch (e: any) {
      if (!past) throw e;
      console.warn(`[apps] cron run ${run.id}: its VM is left to its lifetime: ${e?.message ?? e}`);
    }
  }
  await db.update(appCronRuns).set({ lookAt: null }).where(eq(appCronRuns.id, run.id));
  return null;
}

const inHand = { running: new Set<string>(), over: new Set<string>() };
type Kind = keyof typeof inHand;
/** Take the runs that are due a look: pushing look_at ahead is the lease. `more`: there can be others that found no place. */
async function claim(kind: Kind): Promise<{ runs: CronRunRow[]; more: boolean }> {
  const room = (kind === 'over' ? CRON.perProcessEnding : CRON.perProcess) - inHand[kind].size;
  if (room <= 0) return { runs: [], more: false };
  const runs = await db.update(appCronRuns).set({ lookAt: inMs(CRON.leaseMs) }).where(sql`${appCronRuns.id} IN (
    SELECT id FROM app_cron_runs WHERE look_at <= now() AND ${kind === 'over' ? sql`status <> 'running'` : sql`status = 'running'`}
     ORDER BY look_at LIMIT ${room} FOR UPDATE SKIP LOCKED)`).returning();
  return { runs, more: runs.length === room };
}

async function drive(run: CronRunRow): Promise<void> {
  let leased = Date.now();
  // Watched closely as it starts and as it ends. In between it is one short look at a time, and leaves its place to another.
  let close = run.status === 'running' ? run.createdAt.getTime() : leased;
  for (;;) {
    let next: number | null;
    try { next = await look(run); }
    catch (e: any) { console.warn(`[apps] cron run ${run.id}: ${e?.message ?? e}`); next = CRON.everyMs; }
    if (next === null) return;
    // 0: something was done, and the next step can be taken at once.
    const now = Date.now(), leave = next >= CRON.everyMs || (next > 0 && now - close > CRON.closeMs);
    if (leave || now - leased > CRON.leaseMs / 3) {
      leased = now;
      await db.update(appCronRuns).set({ lookAt: inMs(leave ? Math.max(next, CRON.everyMs) : CRON.leaseMs) }).where(eq(appCronRuns.id, run.id));
    }
    if (leave) return;
    await Bun.sleep(next);
    const [again] = await db.select().from(appCronRuns).where(eq(appCronRuns.id, run.id)).limit(1);
    if (!again?.lookAt) return;
    if (run.status === 'running' && again.status !== 'running') close = Date.now();
    run = again;
  }
}

async function driveKind(kind: Kind): Promise<void> {
  const { runs, more } = await claim(kind);
  await Promise.all(runs.map(async (run) => {
    inHand[kind].add(run.id);
    try { await drive(run); }
    catch (e: any) { console.warn(`[apps] cron run ${run.id}: ${e?.message ?? e}`); }
    finally { inHand[kind].delete(run.id); }
    // Its place is free: the next one need not wait for the slowest of these.
    if (more) await driveKind(kind);
  }));
}
/** Every run that is due a look, each on its own. Resolves once they are all let go. */
export async function driveRuns(): Promise<void> { await Promise.all([driveKind('over'), driveKind('running')]); }

/** Jobs of deleted apps, runs too old to keep, and those of jobs that are gone. */
export async function sweepRuns(): Promise<void> {
  // The delete of an app takes its jobs along (deploys.ts releaseDeletedApp). This is for one that died half way: a job that is off never comes due.
  await db.execute(sql`DELETE FROM app_crons c USING apps a WHERE a.id = c.app_id AND a.deleted_at IS NOT NULL`);
  await db.execute(sql`
    DELETE FROM app_cron_runs r WHERE r.look_at IS NULL
       AND (r.created_at < now() - ${`${CRON.keepDays} days`}::interval OR NOT EXISTS (SELECT 1 FROM app_crons c WHERE c.id = r.cron_id))`);
}

let started = false;
export function startAppCrons(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const failed = (e: any) => console.warn(`[apps] cron: ${e?.message ?? e}`);
  let n = 0, starting = false;
  setInterval(() => {
    if (!isLeader()) return;
    if (n++ % 720 === 0) void sweepRuns().catch(failed);
    // With Apps off no run starts, and those under way still end.
    if (cfgBool(K.APPS_ENABLED) && !starting) { starting = true; void startDue().catch(failed).finally(() => { starting = false; }); }
    void driveRuns().catch(failed);
  }, CRON.everyMs).unref?.();
}
