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
// AS IT WAS ADMITTED. The row of a run has its own release, command, time limit and who it is charged to, written as it
// starts. An edit of the job, or turning it off, is for the next one. Deleting the job, or stopping or deleting the app,
// ends the run that is under way.
//
// ONE OWNER. Who takes a run adds one to its claim, and writes to it only while that number stands. So whoever was away
// for longer than the lease changes nothing any more, whatever it still does.
//
// SENT ONCE. sent_at is written before the command is, and the command has the run's name in its VM. A control plane that
// finds the one without word of the other looks for it there; it never sends it again.
//
// IN TIME OR NOT AT ALL. A command that is not sent bootMaxMs after the run was admitted is not sent any more.
//
// ONE AT A TIME. The next run waits until the host says that the VM of this one has ended (endVm). Until then look_at is
// set, and an index allows one such row a job. What is due meanwhile is skipped, not queued.
//
// NO STORM. The next time is always counted from now. What came due while nothing here ran is one row that says missed,
// or, if that is only minutes ago, one run.
//
// The database's clock says what is late, not this process's.
import { and, desc, eq, isNotNull, isNull, ne, notInArray, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import type { AuthCtx } from '../auth';
import { appsEnabled, cfgBool, K } from '../config';
import { db } from '../db/client';
import { GLOBAL_DB_IS_SEPARATE, dbGlobal } from '../db/global';
import { nextCronTime } from './cronClock';
import { liveRelease, lockApp, releaseConfig } from './deploys';
import { releaseSecrets } from './env';
import { NOT_SHOWN, tailBytes, type Tx } from './log';
import { captureMessage } from '../observability';
import { CMD, NotYet, Refused, VmNotWanted, platform, type Platform } from './platform';
import { redact } from './redact';
import { appDeployments, appCronRuns, appCrons, apps, isSite, type AppCronRunStatus } from './schema';
import { spendRefusal } from './spend';
import type { AppRow, CronRow, CronRunRow, DeploymentRow } from './state';
import { AppVolumeRefusal, admitAppVolumes } from './volumes';

export const CRON = {
  /** Jobs an app can have. */
  perApp: 10,
  /** No job is due more often than this (cronJobs.ts firstDue). A minute is the least that a schedule can say. */
  leastEveryMs: 60_000,
  everyMs: 5_000,
  /** Due longer ago than this: it is not made up for. */
  lateMs: 5 * 60_000,
  /** From when a run is admitted until its command is sent, at most. */
  bootMaxMs: 10 * 60_000,
  /** After the time limit, for a VM that has not said that it stopped the command. */
  graceMs: 2 * 60_000,
  pollMs: 1_000,
  /** A run is watched this closely for so long, then looked at every everyMs. */
  closeMs: 30_000,
  leaseMs: 60_000,
  /** A VM that has not ended so long after its run is asked for only now and then, and is reported. */
  stuckMs: 10 * 60_000, stuckEveryMs: 5 * 60_000,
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

const appOf = async (id: string, on: Pick<Tx, 'select'> = dbGlobal): Promise<AppRow | null> => (await on.select().from(apps).where(eq(apps.id, id)).limit(1))[0] ?? null;
/**
 * Hold the app for the admission of a run, and say whether it is still as it was `seen`: whoever stops or deletes it, edits
 * its jobs or gives it another release takes the same lock. Who comes first is seen here, and who comes after finds the run.
 */
async function stillAs(tx: Tx, appId: string, seen: AppRow | null): Promise<boolean> {
  await lockApp(tx, appId);
  return (await appOf(appId, GLOBAL_DB_IS_SEPARATE ? dbGlobal : tx))?.updatedAt.getTime() === seen?.updatedAt.getTime();
}
const ms = (n: number) => sql`${`${Math.round(n)} milliseconds`}::interval`;
const inMs = (n: number) => sql`now() + ${ms(n)}`;

// ── what is due ───────────────────────────────────────────────────────────

/** Why nothing may be charged to the organization now, or to who asks; null: it may. */
async function mayNotSpend(orgId: string, by: string | null): Promise<string | null> {
  const no = await spendRefusal(orgId, by);
  return no && (no.body.code === 'insufficient_credits' ? 'insufficient credits: add some under Billing' : no.body.error);
}

/** Run it from this release, or do not and say why; null: the app runs nothing now, which is not worth a row. `auth`: who asks, if not the schedule; what its key may not mount is thrown. */
export type Verdict = { release: DeploymentRow } | { skip: string } | null;
export async function verdict(cron: Pick<CronRow, 'orgId' | 'createdBy'>, app: AppRow | null, auth: AuthCtx | null = null): Promise<Verdict> {
  if (!app || app.deletedAt || app.stoppedAt || !appsEnabled(cron.orgId)) return null;
  const release = await liveRelease(app);
  if (release?.status !== 'live') return null;
  if (isSite(release.source)) return { skip: 'the app is a static site, which has no VM to run a command in' };
  // From before a release had its size written down: it would be that of the app as it is by then.
  if (!release.config) return { skip: 'the live release is from before cron jobs: deploy the app again' };
  const broke = await mayNotSpend(cron.orgId, cron.createdBy);
  if (broke) return { skip: broke };
  // The same question a deploy asks. A disk that one VM alone can write is the app's, and is never taken from it.
  try { await admitAppVolumes(cron.orgId, auth, releaseConfig(release, app).volumes); }
  catch (e) {
    if (!(e instanceof AppVolumeRefusal) || e.status === 403) throw e;
    return { skip: e.body.code === 'volume_not_shared' ? `volume ${e.body.volume} can be written by one VM only, and the app has it` : e.body.error };
  }
  return { release };
}

const STILL_RUNS = 'the run before it had not ended', NOT_GONE = 'the VM of the run before it had not ended';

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

/** Start a run of `release`, for `by`, or say why not: the job has one that is not over and done with. The caller holds the job's row. */
async function startRun(tx: Tx, cron: CronRow, at: Date, release: DeploymentRow, by: string | null): Promise<{ run: CronRunRow } | { not: string }> {
  const [run] = await tx.insert(appCronRuns).values({ ...rowOf(cron, at), deploymentId: release.id, release: release.seq, command: cron.command, createdBy: by, lookAt: sql`now()` })
    .onConflictDoNothing({ target: appCronRuns.cronId, where: sql`look_at IS NOT NULL` }).returning();
  if (run) { await prune(tx, cron.id); return { run }; }
  const [open] = await tx.select({ status: appCronRuns.status }).from(appCronRuns).where(and(eq(appCronRuns.cronId, cron.id), isNotNull(appCronRuns.lookAt))).limit(1);
  return { not: !open || open.status === 'running' ? STILL_RUNS : NOT_GONE };
}

/** Run it now for who asks, whatever its schedule says: the run, or why there is none. */
export async function runNow(cron: CronRow, auth: AuthCtx): Promise<{ run: CronRunRow } | { not: string }> {
  const by = auth.userId ?? null;
  for (let asks = 0; asks < 5; asks++) {
    const app = await appOf(cron.appId), v = await verdict({ orgId: cron.orgId, createdBy: by }, app, auth);
    if (!v) return { not: 'the app is stopped, or has no live release' };
    if ('skip' in v) return { not: v.skip };
    const r = await db.transaction(async (tx) => {
      if (!await stillAs(tx, cron.appId, app)) return null;
      const [held] = await tx.select().from(appCrons).where(eq(appCrons.id, cron.id)).for('update');
      return held ? startRun(tx, held, new Date(), v.release, by) : { not: 'the job was deleted' };
    });
    if (r) return r;
  }
  return { not: 'the app is being changed: try again' };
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
    // Changed since it was asked about: it stays due, and is asked about again.
    if (!await stillAs(tx, seen.appId, app)) return;
    // As it is now: an edit can have moved it, and another control plane can have been here.
    const [due] = await tx.select({ cron: appCrons, now: sql<number>`extract(epoch FROM clock_timestamp()) * 1000`.mapWith(Number) }).from(appCrons)
      .where(and(eq(appCrons.id, id), sql`${appCrons.nextRunAt} <= now()`)).for('update');
    if (!due) return;
    const { cron } = due;
    // A delete of the app that died half way.
    if (app?.deletedAt) { await tx.delete(appCrons).where(eq(appCrons.id, id)); return; }
    const at = cron.nextRunAt!, now = new Date(due.now);
    let next: Date | null = null, broken: string | null = null;
    try { next = nextCronTime(cron.schedule, cron.timezone, at > now ? at : now); }
    catch (e: any) { broken = `the schedule can no longer be read, and is turned off: ${e?.message ?? e}`; }
    await tx.update(appCrons).set({ nextRunAt: next }).where(eq(appCrons.id, id));
    if (broken) return note(tx, cron, at, 'skipped', broken);
    if (!v) return;
    if (now.getTime() - at.getTime() > CRON.lateMs) return note(tx, cron, at, 'missed', 'Platinum could not start it in time');
    if ('skip' in v) return note(tx, cron, at, 'skipped', v.skip);
    const r = await startRun(tx, cron, at, v.release, cron.createdBy);
    if ('not' in r) await note(tx, cron, at, 'skipped', r.not);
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

/** The run as long as it is this one's who took it. Everything that is written about a run asks for it. */
const mine = (run: CronRunRow): SQL => and(eq(appCronRuns.id, run.id), eq(appCronRuns.claim, run.claim))!;
const running = (run: CronRunRow): SQL => and(mine(run), eq(appCronRuns.status, 'running'))!;
/** What its command is called in its VM. */
const nameOf = (run: CronRunRow): string => `pt-cron-${run.id}`;

/** What is said of a run, without the app's secrets. */
function shownOf(d: DeploymentRow | null): (said: string) => string {
  // Without its release nothing of the app's is said, only words from here.
  if (!d) return (said) => said;
  const secrets = releaseSecrets(d);
  return (said) => (secrets ? redact(said.replaceAll('\0', ''), secrets) : NOT_SHOWN.trim());
}

type End = { status: Exclude<AppCronRunStatus, 'running' | 'missed'>; error?: string; exitCode?: number; output?: string };
/** It is over; its VM goes next. */
async function finish(run: CronRunRow, d: DeploymentRow | null, end: End): Promise<number> {
  const shown = shownOf(d);
  await db.update(appCronRuns).set({
    status: end.status, finishedAt: sql`now()`, exitCode: end.exitCode ?? null,
    error: end.error ? shown(end.error).slice(0, CRON.errorMax) : null,
    output: end.output ? tailBytes(shown(end.output), CRON.outputMax) : null,
  }).where(running(run));
  return 0;
}

/** Why it is to stop, or null: the job, its app, or the app's owner is gone. */
function unwanted(job: boolean, app: AppRow | null): string | null {
  if (!app || app.deletedAt) return 'the app was deleted';
  if (app.stoppedAt) return 'the app was stopped';
  return job ? null : 'the job was deleted';
}

const passed = (since: SQL, n: number): SQL => sql`${since} + ${ms(n)} < now()`;
const isSo = async (run: CronRunRow, what: SQL): Promise<boolean> =>
  (await db.select({ id: appCronRuns.id }).from(appCronRuns).where(and(eq(appCronRuns.id, run.id), what)).limit(1)).length > 0;
/** Whether the time limit of its command, and the grace, are over: its VM has stopped it then. Of one that was never sent: the grace, since it ended. */
const pastLimit = (run: CronRunRow): Promise<boolean> =>
  isSo(run, run.sentAt ? passed(sql`${appCronRuns.sentAt}`, run.timeoutS * 1000 + CRON.graceMs) : passed(sql`${appCronRuns.finishedAt}`, CRON.graceMs));

/** One step of a run. When to look again, null: never. */
async function look(run: CronRunRow): Promise<number | null> {
  if (run.status !== 'running') return endVm(run);
  const [[job], app, [d]] = await Promise.all([
    db.select({ id: appCrons.id }).from(appCrons).where(eq(appCrons.id, run.cronId)).limit(1), appOf(run.appId),
    db.select().from(appDeployments).where(eq(appDeployments.id, run.deploymentId!)).limit(1),
  ]);
  const stop = unwanted(!!job, app);
  if (stop) return finish(run, d ?? null, { status: 'cancelled', error: stop });
  if (!d?.config) return finish(run, null, { status: 'failed', error: 'its release is gone' });
  return run.sentAt ? follow(run, d) : start(run, app!, d);
}

/** Up to the sending of its command, which is once and in time or not at all. */
async function start(run: CronRunRow, app: AppRow, d: DeploymentRow): Promise<number> {
  const notStarted = (why: string) => finish(run, d, { status: 'failed', error: `its VM could not start: ${why}` });
  // Asked before anything is made or sent: this process can have been away since it was admitted.
  if (await isSo(run, lateToSend())) return notStarted(run.error ?? 'it took too long');
  if (!run.sandboxId) {
    const broke = await mayNotSpend(run.orgId, run.createdBy);
    if (broke) return finish(run, d, { status: 'skipped', error: broke });
    try { await on.createCronVm(app, d, releaseConfig(d, app), run); return 0; }
    catch (e) {
      if (e instanceof VmNotWanted) return 0;
      if (e instanceof NotYet) {
        // What it waits for, for who looks at it, and to be said should it never come.
        const why = shownOf(d)(e.message).slice(0, CRON.errorMax);
        if (why !== run.error) await db.update(appCronRuns).set({ error: why }).where(running(run));
        return e.retryMs;
      }
      if (!(e instanceof Refused)) throw e;
      return e.code === 'quota' ? finish(run, d, { status: 'skipped', error: e.message }) : notStarted(e.message);
    }
  }
  const vm = await on.vmState(run.sandboxId);
  if (vm.state !== 'running' || vm.hostLost) {
    if (['provisioning', 'starting'].includes(vm.state) && !vm.hostLost) return CRON.pollMs / 2;
    return notStarted(vm.error || `it ended as ${vm.state}`);
  }
  const broke = await mayNotSpend(run.orgId, run.createdBy);
  if (broke) return finish(run, d, { status: 'skipped', error: broke });
  const [sends] = await db.update(appCronRuns).set({ sentAt: sql`now()`, error: null })
    .where(and(running(run), isNull(appCronRuns.sentAt), sql`NOT (${lateToSend()})`)).returning({ id: appCronRuns.id });
  if (!sends) return 0;
  try {
    const process = await on.startCmd(run.sandboxId, run.command!, run.timeoutS * 1000, nameOf(run));
    await db.update(appCronRuns).set({ process }).where(mine(run));
  } catch (e: any) {
    if (e instanceof Refused) return finish(run, d, { status: 'failed', error: `the command could not be started: ${e.message}` });
    // It may be there all the same: looked for under its name.
    console.warn(`[apps] cron run ${run.id}: no answer to the send: ${e?.message ?? e}`);
  }
  return CRON.pollMs / 2;
}
const lateToSend = (): SQL => passed(sql`${appCronRuns.createdAt}`, CRON.bootMaxMs);

/** From the sending of its command to its end. */
async function follow(run: CronRunRow, d: DeploymentRow): Promise<number> {
  const id = run.sandboxId!, vm = await on.vmState(id);
  if (vm.state !== 'running' || vm.hostLost) return finish(run, d, { status: 'failed', error: 'its VM was lost while it ran. It may have finished' });
  if (!run.process) {
    const process = await on.findCmd(id, nameOf(run), 0);
    if (process) { await db.update(appCronRuns).set({ process }).where(mine(run)); return 0; }
    if (!await isSo(run, passed(sql`${appCronRuns.sentAt}`, CMD.arrivesMs))) return CRON.pollMs;
    return finish(run, d, { status: 'failed', error: 'its VM does not say that it got the command. It may have run' });
  }
  let end: Awaited<ReturnType<Platform['cmdEnd']>>;
  try { end = await on.cmdEnd(id, run.process); }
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
 * Delete the VM of a run that is over, and hold the job until nothing in it can write any more.
 *
 * The word of its host is waited for, for as long as it takes, of every VM that was made: the time limit ends the command,
 * not what it left running in a session of its own, and a VM that was sent none still holds its size and its volumes. A
 * host that the platform has given up, or that no longer has the VM on its books, gives no word: then the time limit has to
 * be over, as nothing better is to be had. What runs on a host that was given up too early can then overlap the next run.
 *
 * So a delete that is refused, or fails each time, holds the job. It says so in the runs it skips, it is asked for again
 * every few minutes, and stuckVms reports it. The VM's lifetime (sandboxTtl.ts) asks for its delete as well.
 */
async function endVm(run: CronRunRow): Promise<number | null> {
  const wait = run.finishedAt && Date.now() - run.finishedAt.getTime() > CRON.stuckMs ? CRON.stuckEveryMs : CRON.pollMs;
  if (run.sandboxId) {
    try {
      if ((await on.vmState(run.sandboxId)).state !== 'gone') await on.deleteVm({ orgId: run.orgId, createdBy: null, config: null }, run.sandboxId, false, true);
      const end = await on.endOfDeleted(run.sandboxId);
      if (end === 'failed') await on.deleteAgain(run.sandboxId);
      if (end !== 'ended' && !(end === 'no word' && await pastLimit(run))) return wait;
    } catch (e: any) {
      console.warn(`[apps] cron run ${run.id}: its VM ${run.sandboxId} is not deleted: ${e?.message ?? e}`);
      return Math.max(wait, CRON.everyMs);
    }
  }
  // Its command is needed no more, and can be long.
  await db.update(appCronRuns).set({ lookAt: null, command: null }).where(mine(run));
  return null;
}

/** Runs whose VM has not ended long after they have: reported, for each of them keeps its job from running, and its VM can go on costing money. */
export async function stuckVms(): Promise<number> {
  const stuck = await db.select({ run: appCronRuns.id, vm: appCronRuns.sandboxId }).from(appCronRuns)
    .where(and(isNotNull(appCronRuns.lookAt), ne(appCronRuns.status, 'running'), passed(sql`${appCronRuns.finishedAt}`, CRON.stuckMs))).limit(100);
  if (!stuck.length) return 0;
  console.warn(`[apps] the VMs of ${stuck.length} cron runs have not ended: ${stuck.slice(0, 5).map((s) => `${s.run} ${s.vm}`).join(', ')}`);
  captureMessage('VMs of cron jobs have not ended long after their runs', 'error', { alertKey: 'apps.cron_vm_not_ended', count: stuck.length, vms: stuck.slice(0, 20).map((s) => s.vm) });
  return stuck.length;
}

const inHand = { running: new Set<string>(), over: new Set<string>() };
type Kind = keyof typeof inHand;
/** Take the runs that are due a look: pushing look_at ahead is the lease, and the claim ends that of whoever had it. `more`: there can be others that found no place. */
async function claim(kind: Kind): Promise<{ runs: CronRunRow[]; more: boolean }> {
  const room = (kind === 'over' ? CRON.perProcessEnding : CRON.perProcess) - inHand[kind].size;
  if (room <= 0) return { runs: [], more: false };
  const runs = await db.update(appCronRuns).set({ lookAt: inMs(CRON.leaseMs), claim: sql`${appCronRuns.claim} + 1` }).where(sql`${appCronRuns.id} IN (
    SELECT id FROM app_cron_runs WHERE look_at <= now() AND ${kind === 'over' ? sql`status <> 'running'` : sql`status = 'running'`}
     ORDER BY look_at LIMIT ${room} FOR UPDATE SKIP LOCKED)`).returning();
  return { runs, more: runs.length === room };
}

/** See to a run until it can be left alone for a while, and hold the lease meanwhile, however long a step takes. */
async function drive(run: CronRunRow): Promise<void> {
  const lookIn = (n: number) => db.update(appCronRuns).set({ lookAt: inMs(n) }).where(and(mine(run), isNotNull(appCronRuns.lookAt)));
  const lease = setInterval(() => { lookIn(CRON.leaseMs).catch((e: any) => console.warn(`[apps] cron run ${run.id}: its lease: ${e?.message ?? e}`)); }, CRON.leaseMs / 3);
  try {
    const next = await watch(run);
    clearInterval(lease);
    if (next !== null) await lookIn(Math.max(next, CRON.everyMs));
  } finally { clearInterval(lease); }
}
/** Step after step. When somebody is to look again; null: it is over, or another's. */
async function watch(run: CronRunRow): Promise<number | null> {
  // Watched closely as it starts and as it ends. In between it is one short look at a time, and leaves its place to another.
  let close = run.status === 'running' ? run.createdAt.getTime() : Date.now();
  for (;;) {
    let next: number | null;
    try { next = await look(run); }
    catch (e: any) { console.warn(`[apps] cron run ${run.id}: ${e?.message ?? e}`); next = CRON.everyMs; }
    // 0: something was done, and the next step can be taken at once.
    if (next === null || next >= CRON.everyMs || (next > 0 && Date.now() - close > CRON.closeMs)) return next;
    await Bun.sleep(next);
    const [again] = await db.select().from(appCronRuns).where(eq(appCronRuns.id, run.id)).limit(1);
    if (!again?.lookAt || again.claim !== run.claim) return null;
    if (run.status === 'running' && again.status !== 'running') close = Date.now();
    run = again;
  }
}

async function driveKind(kind: Kind): Promise<void> {
  const { runs, more } = await claim(kind);
  await Promise.all(runs.map(async (run) => {
    const one = `${run.id} ${run.claim}`;
    inHand[kind].add(one);
    try { await drive(run); }
    catch (e: any) { console.warn(`[apps] cron run ${run.id}: ${e?.message ?? e}`); }
    finally { inHand[kind].delete(one); }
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
    if (n % 720 === 0) void sweepRuns().catch(failed);
    if (n++ % 120 === 0) void stuckVms().catch(failed);
    // With Apps off no run starts, and those under way still end.
    if (cfgBool(K.APPS_ENABLED) && !starting) { starting = true; void startDue().catch(failed).finally(() => { starting = false; }); }
    void driveRuns().catch(failed);
  }, CRON.everyMs).unref?.();
}
