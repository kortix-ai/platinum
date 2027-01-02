// The cron jobs of an app as they are written: made, changed, brought by a deploy. cron.ts runs them.
//
// Everything here is done with the app's lock held (deploys.ts lockApp), as is the admission of a run. So a run is
// admitted by the job, the release and the app as they are together, and who stops the app finds every run there is.
import { and, desc, eq, inArray, isNotNull, lte, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { CronError } from '../cronExpr';
import { CRON, leastGap, nextCronTime } from './cronClock';
import { sameCode } from './deploys';
import { appendLog, type Tx } from './log';
import { appCronRuns, appCrons, appDeployments, isSite, type AppCronSpec, type AppSource } from './schema';
import type { AppRow, CronRow, DeploymentRow } from './state';

type Of = Pick<AppRow, 'id' | 'orgId'>;
type Edit = Partial<AppCronSpec> & { enabled?: boolean };

/** Why an app cannot have these jobs. */
export class CronRefused extends Error {
  constructor(readonly code: 'app_has_no_vm' | 'cron_limit' | 'name_taken' | 'crons_need_release', message: string, readonly more: { max?: number } = {}) { super(message); }
}
export const noVm = () => new CronRefused('app_has_no_vm', 'a static site has no VM to run a command in');
export const tooManyJobs = () => new CronRefused('cron_limit', `an app has at most ${CRON.perApp} cron jobs, with those deleted ones whose VM has not ended yet`, { max: CRON.perApp });

/** When a job with this schedule is next due. Throws CronError for one that no job can have: the only place that says so. */
export function firstDue(schedule: string, timezone: string): Date | null {
  const next = nextCronTime(schedule, timezone, new Date());
  if (leastGap(schedule) < CRON.leastEveryMs) throw new CronError(`'${schedule}' is due more often than every ${CRON.leastEveryMs / 60_000} minutes`);
  return next;
}

const jobsOf = (tx: Tx, appId: string) => tx.select().from(appCrons).where(eq(appCrons.appId, appId));
/** Whether an app that would have `n` jobs has too many. A deleted job whose VM has not ended still has a row, and can still write: it takes a place too. */
export async function tooMany(tx: Tx, appId: string, n: number): Promise<boolean> {
  const ending = await tx.select({ id: appCronRuns.id }).from(appCronRuns).where(and(eq(appCronRuns.appId, appId), isNotNull(appCronRuns.lookAt),
    sql`NOT EXISTS (SELECT 1 FROM ${appCrons} j WHERE j.id = ${appCronRuns.cronId})`));
  return n + ending.length > CRON.perApp;
}

export async function makeJob(tx: Tx, app: Of, job: AppCronSpec & { enabled?: boolean }, by: string | null): Promise<CronRow | 'taken' | 'full'> {
  const { timeout_s = 300, timezone = 'UTC', enabled = true, ...rest } = job, next = firstDue(job.schedule, timezone);
  const there = await jobsOf(tx, app.id);
  if (there.some((o) => o.name === job.name)) return 'taken';
  if (await tooMany(tx, app.id, there.length + 1)) return 'full';
  const [row] = await tx.insert(appCrons).values({ id: `crn_${ulid()}`, appId: app.id, orgId: app.orgId, ...rest, timezone, timeoutS: timeout_s, nextRunAt: enabled ? next : null, createdBy: by }).returning();
  return row!;
}

/** What is not named stays as it is. Null: there is no such job any more. */
export async function changeJob(tx: Tx, id: string, edit: Edit): Promise<CronRow | 'taken' | null> {
  const { timeout_s, enabled, ...rest } = edit;
  // As it is now, and not as it was when this was asked for: another edit can have turned it off or moved it since, and a run can have started.
  const [was] = await tx.select().from(appCrons).where(eq(appCrons.id, id)).for('update');
  if (!was) return null;
  const schedule = edit.schedule ?? was.schedule, timezone = edit.timezone ?? was.timezone, on = enabled ?? was.nextRunAt !== null;
  // Left as it is unless this changes when: an edit of the command, or the same schedule once more, does not put off a run that is due.
  const retimed = on !== (was.nextRunAt !== null) || schedule !== was.schedule || timezone !== was.timezone;
  const next = retimed ? firstDue(schedule, timezone) : null;
  if (edit.name && (await jobsOf(tx, was.appId)).some((o) => o.name === edit.name && o.id !== id)) return 'taken';
  const [row] = await tx.update(appCrons).set({ ...rest, ...(timeout_s === undefined ? {} : { timeoutS: timeout_s }), ...(retimed ? { nextRunAt: on ? next : null } : {}), updatedAt: sql`now()` })
    .where(eq(appCrons.id, id)).returning();
  return row!;
}

/** End the runs under way, in the transaction that says why: no VM is made for them and no command sent from here on. Their look_at stays, so the runner ends their VMs. */
export async function cancelRuns(tx: Tx, which: SQL, why: string): Promise<void> {
  await tx.update(appCronRuns).set({ status: 'cancelled', error: why, finishedAt: sql`now()` }).where(and(which, eq(appCronRuns.status, 'running')));
}
export const cancelAppRuns = (tx: Tx, appId: string, why: string): Promise<void> => cancelRuns(tx, eq(appCronRuns.appId, appId), why);

/** Whether a release of this source can bring these jobs. Throws what stands in the way: asked as it is queued, so that it is not if they cannot be. */
export async function admitJobs(tx: Tx, appId: string, source: AppSource, jobs: AppCronSpec[]): Promise<void> {
  if (isSite(source)) throw noVm();
  const names = new Set(jobs.map((j) => j.name));
  if (names.size < jobs.length) throw new CronRefused('name_taken', 'two of these cron jobs have the same name');
  for (const j of jobs) {
    try { firstDue(j.schedule, j.timezone ?? 'UTC'); }
    catch (e) { throw e instanceof CronError ? new CronError(`cron job ${j.name}: ${e.message}`) : e; }
  }
  for (const o of await jobsOf(tx, appId)) names.add(o.name);
  if (await tooMany(tx, appId, names.size)) throw tooManyJobs();
}

/** Make the jobs a deploy brought that the app has not, and change those that differ. One that only the app has stays: it can have been made by hand. What cannot be is said in the release's log. */
export async function setJobs(tx: Tx, d: DeploymentRow, { by, jobs }: { by: string | null; jobs: AppCronSpec[] }): Promise<void> {
  const there = await jobsOf(tx, d.appId);
  for (const job of jobs) {
    const was = there.find((o) => o.name === job.name);
    let no: string | null = null;
    try { if ((was ? await changeJob(tx, was.id, job) : await makeJob(tx, { id: d.appId, orgId: d.orgId }, job, by)) === 'full') no = `the app has ${CRON.perApp} already`; }
    catch (e) { if (!(e instanceof CronError)) throw e; no = e.message; }
    if (no) await appendLog(tx, d.id, `\nThe cron job ${job.name} was not set: ${no}\n`);
  }
}

/**
 * A release goes live: so do the jobs that were brought with it, in the same transaction, so that no command is run from a
 * release it was not written for. Until then, and if it never does, the jobs stay as they are.
 *
 * Those of a release before it that never went live are taken if that was of the same code: an edit of a variable, say,
 * took its place, or it is tried again. Another upload or commit brings its own, or none. A rollback leaves the jobs alone, and what was still to come is no longer wanted.
 */
export async function jobsGoLive(tx: Tx, d: DeploymentRow): Promise<void> {
  // The live release, booted again: nothing of the app changes.
  if (d.restoreOf && !d.rollbackOf) return;
  const waiting = await tx.select().from(appDeployments)
    .where(and(eq(appDeployments.appId, d.appId), lte(appDeployments.seq, d.seq), sql`${appDeployments.config} ? 'crons'`)).orderBy(desc(appDeployments.seq));
  if (!waiting.length) return;
  const from = d.rollbackOf ? null : waiting.find((w) => sameCode(w, d));
  if (from) await setJobs(tx, d, from.config!.crons!);
  await tx.update(appDeployments).set({ config: sql`${appDeployments.config} - 'crons'` }).where(inArray(appDeployments.id, waiting.map((w) => w.id)));
}
