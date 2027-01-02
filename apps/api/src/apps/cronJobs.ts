// The cron jobs of an app as they are written: made, changed, brought by a deploy. cron.ts runs them.
//
// Everything here is done with the app's lock held (deploys.ts lockApp), as is the admission of a run. So a run is
// admitted by the job, the release and the app as they are together, and who stops the app finds every run there is.
import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { CronError } from '../cronExpr';
import { CRON, leastGap, nextCronTime } from './cronClock';
import { appendLog, type Tx } from './log';
import { appCronRuns, appCrons, appDeployments, isSite, type AppCronSpec, type AppSource } from './schema';
import { PENDING, served, type AppRow, type CronRow, type DeploymentRow } from './state';
import { olderRuns } from './vms';

type Of = Pick<AppRow, 'id' | 'orgId'>;
type Edit = Partial<AppCronSpec> & { enabled?: boolean };

/** Why an app cannot have these jobs. */
export class CronRefused extends Error {
  constructor(readonly code: 'app_has_no_vm' | 'cron_limit' | 'name_taken' | 'crons_need_release' | 'update_in_progress', message: string, readonly more: { max?: number } = {}) { super(message); }
}
export const noVm = () => new CronRefused('app_has_no_vm', 'a static site has no VM to run a command in');
export const tooManyJobs = () => new CronRefused('cron_limit', `an app has at most ${CRON.perApp} cron jobs, with those deleted ones whose VM has not ended yet`, { max: CRON.perApp });

/**
 * Throws while a control plane that knows no jobs works on this database: it would make a release live without the jobs it
 * brought. Where that cannot be told, behind a transaction pooler, jobs are taken: else such an installation would never
 * have any, for a mix that lasts minutes. A release that lost its jobs in one runs none at all (jobsNotTaken).
 */
export async function noneOlder(tx?: Tx): Promise<void> {
  if (await olderRuns('crons', tx)) throw new CronRefused('update_in_progress', 'the platform is being updated, and part of it does not know cron jobs yet; try again in a few minutes');
}

/** When a job with this schedule is next due. Throws CronError for one that no job can have: the only place that says so. */
export function firstDue(schedule: string, timezone: string): Date | null {
  const next = nextCronTime(schedule, timezone, new Date());
  if (leastGap(schedule) < CRON.leastEveryMs) throw new CronError(`'${schedule}' is due more often than every ${CRON.leastEveryMs / 60_000} min`);
  return next;
}

const jobsOf = (tx: Tx, appId: string) => tx.select().from(appCrons).where(eq(appCrons.appId, appId));
/**
 * Whether an app would have too many jobs with these `more` and without the job `but`. Those of a release on its way have
 * their places already, so that they are there when it goes live. A deleted job whose VM has not ended still has a row, and
 * can still write: it takes a place too.
 */
async function tooMany(tx: Tx, appId: string, more: string[], but?: string): Promise<boolean> {
  const coming = await tx.select({ config: appDeployments.config }).from(appDeployments).where(and(eq(appDeployments.appId, appId), inArray(appDeployments.status, PENDING as string[])));
  const names = new Set([...more, ...(await jobsOf(tx, appId)).filter((o) => o.id !== but).map((o) => o.name), ...coming.flatMap((d) => d.config?.crons?.jobs ?? []).map((j) => j.name)]);
  const ending = await tx.select({ id: appCronRuns.id }).from(appCronRuns).where(and(eq(appCronRuns.appId, appId), isNotNull(appCronRuns.lookAt),
    sql`NOT EXISTS (SELECT 1 FROM ${appCrons} j WHERE j.id = ${appCronRuns.cronId})`));
  return names.size + ending.length > CRON.perApp;
}

export async function makeJob(tx: Tx, app: Of, job: AppCronSpec & { enabled?: boolean }, by: string | null): Promise<CronRow | 'taken' | 'full'> {
  if ((await jobsOf(tx, app.id)).some((o) => o.name === job.name)) return 'taken';
  return await tooMany(tx, app.id, [job.name]) ? 'full' : addJob(tx, app, job, by);
}
async function addJob(tx: Tx, app: Of, job: AppCronSpec & { enabled?: boolean }, by: string | null): Promise<CronRow> {
  const { timeout_s = 300, timezone = 'UTC', enabled = true, ...rest } = job, next = firstDue(job.schedule, timezone);
  const [row] = await tx.insert(appCrons).values({ id: `crn_${ulid()}`, appId: app.id, orgId: app.orgId, ...rest, timezone, timeoutS: timeout_s, nextRunAt: enabled ? next : null, createdBy: by }).returning();
  return row!;
}

/** What is not named stays as it is. Null: there is no such job any more. */
export async function changeJob(tx: Tx, id: string, edit: Edit): Promise<CronRow | 'taken' | 'full' | null> {
  const { timeout_s, enabled, ...rest } = edit;
  // As it is now, and not as it was when this was asked for: another edit can have turned it off or moved it since, and a run can have started.
  const [was] = await tx.select().from(appCrons).where(eq(appCrons.id, id)).for('update');
  if (!was) return null;
  const schedule = edit.schedule ?? was.schedule, timezone = edit.timezone ?? was.timezone, on = enabled ?? was.nextRunAt !== null;
  // Left as it is unless this changes when: an edit of the command, or the same schedule once more, does not put off a run that is due.
  const retimed = on !== (was.nextRunAt !== null) || schedule !== was.schedule || timezone !== was.timezone;
  const next = retimed ? firstDue(schedule, timezone) : null;
  if (edit.name && (await jobsOf(tx, was.appId)).some((o) => o.name === edit.name && o.id !== id)) return 'taken';
  if (edit.name && edit.name !== was.name && await tooMany(tx, was.appId, [edit.name], id)) return 'full';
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
  await noneOlder(tx);
  if (isSite(source)) throw noVm();
  const names = new Set(jobs.map((j) => j.name));
  if (names.size < jobs.length) throw new CronRefused('name_taken', 'two of these cron jobs have the same name');
  for (const j of jobs) {
    try { firstDue(j.schedule, j.timezone ?? 'UTC'); }
    catch (e) { throw e instanceof CronError ? new CronError(`cron job ${j.name}: ${e.message}`) : e; }
  }
  if (await tooMany(tx, appId, [...names])) throw tooManyJobs();
}

/**
 * Release `d` goes live, in this transaction: the jobs it brought become the app's, so that no command is run from a release
 * it was not written for. Those the app has not are made, those that differ are changed, and one that only the app has stays:
 * it can have been made by hand. What cannot be is said in the release's log. Until then, and if it never does, all stay.
 *
 * An edit that overtook it has the same jobs. They are taken once, so that what the owner does to them from here on stays.
 * A release made again brings none.
 */
export async function takeJobs(tx: Tx, d: DeploymentRow): Promise<void> {
  const brought = d.config?.crons;
  if (!brought || d.restoreOf) return;
  const there = await jobsOf(tx, d.appId);
  for (const job of brought.jobs) {
    const was = there.find((o) => o.name === job.name);
    try { await (was ? changeJob(tx, was.id, job) : addJob(tx, { id: d.appId, orgId: d.orgId }, job, brought.by)); }
    catch (e) { if (!(e instanceof CronError)) throw e; await appendLog(tx, d.id, `\nThe cron job ${job.name} was not set: ${e.message}\n`); }
  }
  await tx.update(appDeployments).set({ config: sql`${appDeployments.config} - 'crons'` }).where(and(eq(appDeployments.appId, d.appId), sql`${appDeployments.config}->'crons'->>'of' = ${brought.of}`));
}

/**
 * The jobs, by name, that a release should have brought and did not: a control plane from before cron jobs made it live, and
 * left them with it. The app's own can be of other code, so none is run from it, nor from one made from it, until a deploy
 * (cron.ts verdict). One made again by such a control plane has a copy of them, which is never taken.
 */
export const jobsNotTaken = (d: Pick<DeploymentRow, 'config' | 'status' | 'steps' | 'restoreOf'>): string[] | undefined =>
  d.config?.crons_not_taken ?? (d.config?.crons && (d.restoreOf || served(d)) ? d.config.crons.jobs.map((j) => j.name) : undefined);

/** Delete a job and its runs. A release on its way does not bring it back: the owner's word is the later one. */
export async function dropJob(tx: Tx, id: string): Promise<void> {
  const [was] = await tx.delete(appCrons).where(eq(appCrons.id, id)).returning();
  if (!was) return;
  await tx.update(appDeployments).set({ config: sql`jsonb_set(${appDeployments.config}, '{crons,jobs}', jsonb_path_query_array(${appDeployments.config}, '$.crons.jobs[*] ? (@.name != $name)', jsonb_build_object('name', ${was.name}::text)))` })
    .where(and(eq(appDeployments.appId, was.appId), sql`${appDeployments.config} ? 'crons'`));
  await cancelRuns(tx, eq(appCronRuns.cronId, id), 'the job was deleted');
  await tx.delete(appCronRuns).where(and(eq(appCronRuns.cronId, id), isNull(appCronRuns.lookAt)));
}

/** A stopped app is started: what was due until now is not run. */
export async function skipDue(tx: Tx, appId: string): Promise<void> {
  const due = await tx.select({ job: appCrons, now: sql<number>`extract(epoch FROM clock_timestamp()) * 1000`.mapWith(Number) }).from(appCrons).where(and(eq(appCrons.appId, appId), sql`${appCrons.nextRunAt} <= clock_timestamp()`)).for('update', { of: appCrons });
  for (const { job, now } of due) {
    let next: Date | null;
    try { next = nextCronTime(job.schedule, job.timezone, new Date(now)); } catch { continue; } // cron.ts fire turns it off, and says so
    await tx.update(appCrons).set({ nextRunAt: next }).where(eq(appCrons.id, job.id));
  }
}
