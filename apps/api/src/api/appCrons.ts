// /v1/apps/:id/crons: the commands that an app runs on a schedule, and what became of each run (apps/cron.ts).
import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { z } from 'zod';
import type { AuthCtx } from '../auth';
import { audit } from '../audit';
import { CronError } from '../cronExpr';
import { db } from '../db/client';
import { CRON, runNow } from '../apps/cron';
import { nextCronTime } from '../apps/cronClock';
import { PreviewRefused, liveRelease, lockApp, releaseConfig } from '../apps/deploys';
import { appCronRuns, appCrons, isSite } from '../apps/schema';
import { spendRefusal } from '../apps/spend';
import type { AppRow, CronRow, CronRunRow } from '../apps/state';
import { AppVolumeRefusal, admitAppVolumes, volumeScopeRefusal } from '../apps/volumes';
import { ReleaseCmdZ, gate, loadApp, refusals } from './apps';

const Fields = {
  name: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, 'lowercase letters, digits and dashes, at most 63, not starting or ending with a dash'),
  schedule: z.string().min(1).max(200),
  timezone: z.string().min(1).max(64),
  // apps.ts imports this file too, so it is not there yet as this one is read.
  command: z.lazy(() => ReleaseCmdZ),
  timeout_s: z.number().int().min(10).max(3600),
  enabled: z.boolean(),
};
const NewZ = z.strictObject({ ...Fields, timezone: Fields.timezone.default('UTC'), timeout_s: Fields.timeout_s.default(300), enabled: Fields.enabled.default(true) });
const EditZ = z.strictObject(Fields).partial();

type Listed = Omit<CronRunRow, 'output' | 'command'>;
const runView = ({ id, status, scheduledAt, sentAt, finishedAt, exitCode, error, release, times, lookAt }: Listed) => ({
  id, status, scheduled_at: scheduledAt, started_at: sentAt, finished_at: finishedAt, exit_code: exitCode, error, release, times,
  // It is over, and its VM has not ended: until it has, the job does not run again.
  cleaning_up: status !== 'running' && lookAt !== null,
});
/** All of a run but what it printed and its command: a list does not read those. */
const { output: _, command: _command, ...listed } = getTableColumns(appCronRuns);

const viewOf = (cron: CronRow, app: AppRow, last?: Listed) => ({
  id: cron.id, name: cron.name, schedule: cron.schedule, timezone: cron.timezone, command: cron.command, timeout_s: cron.timeoutS,
  enabled: cron.nextRunAt !== null,
  // A stopped app runs nothing, whatever the schedule says.
  next_run_at: app.stoppedAt ? null : cron.nextRunAt,
  created_at: cron.createdAt, updated_at: cron.updatedAt,
  last_run: last ? runView(last) : null,
});
/** The jobs with the last run of each. */
async function viewsOf(app: AppRow, crons: CronRow[]) {
  const last = crons.length ? await db.selectDistinctOn([appCronRuns.cronId], listed).from(appCronRuns)
    .where(inArray(appCronRuns.cronId, crons.map((c) => c.id))).orderBy(appCronRuns.cronId, desc(appCronRuns.id)) : [];
  return crons.map((cron) => viewOf(cron, app, last.find((r) => r.cronId === cron.id)));
}

type Here = { app: AppRow; auth: AuthCtx };
const NO_APP = { error: 'app not found' }, NO_CRON = { error: 'this app has no such cron job', code: 'cron_not_found' };
async function withApp(c: any, work: (h: Here) => Promise<Response>): Promise<Response> {
  const g = gate(c); if (g) return g;
  const { app, auth } = await loadApp(c);
  return app ? refusals(c, () => work({ app, auth })) : c.json(NO_APP, 404);
}
const withCron = (c: any, work: (h: Here & { cron: CronRow }) => Promise<Response>): Promise<Response> => withApp(c, async (h) => {
  const [cron] = await db.select().from(appCrons).where(and(eq(appCrons.id, c.req.param('cron')), eq(appCrons.appId, h.app.id))).limit(1);
  return cron ? work({ ...h, cron }) : c.json(NO_CRON, 404);
});
const record = (c: any, action: string, app: AppRow, metadata: Record<string, unknown>) => audit(c, action, { resourceType: 'app', resourceId: app.id, metadata, sync: true });

/**
 * Whether this caller may have the app run a command. It reads and writes what the live release mounts, which can be more
 * than what the app is to mount from its next one on. Throws what refuses it.
 */
async function mayRun({ app, auth }: Here): Promise<void> {
  if (app.previewOf) throw new PreviewRefused();
  try { await admitAppVolumes(app.orgId, auth, app.volumes); }
  catch (e) {
    if (!(e instanceof AppVolumeRefusal) || e.body.code !== 'volume_not_shared') throw e;
    throw new AppVolumeRefusal(409, { ...e.body, error: `a cron job runs in a VM of its own, and volume ${e.body.volume} can be written by one VM only, which is the app's` });
  }
  const live = await liveRelease(app), refused = live && volumeScopeRefusal(auth, releaseConfig(live, app).volumes);
  if (refused) throw refused;
}

/** When it is next due; a Response, if the schedule or the time zone cannot be read. */
function nextOf(c: any, schedule: string, timezone: string): Date | null | Response {
  try { return nextCronTime(schedule, timezone, new Date()); }
  catch (e) {
    if (!(e instanceof CronError)) throw e;
    return c.json({ error: e.message, code: 'bad_schedule' }, 400);
  }
}
const nameTaken = (c: any, name: string) => c.json({ error: `the app has a cron job named ${name}`, code: 'name_taken' }, 409);

export const listCrons = (c: any): Promise<Response> => withApp(c, async ({ app }) =>
  c.json({ crons: await viewsOf(app, await db.select().from(appCrons).where(eq(appCrons.appId, app.id)).orderBy(asc(appCrons.name))) }));

export const makeCron = (c: any): Promise<Response> => withApp(c, async (h) => {
  const { app, auth } = h, body = NewZ.parse(await c.req.json().catch(() => null));
  await mayRun(h);
  if (isSite(app.source)) return c.json({ error: 'a static site has no VM to run a command in', code: 'app_has_no_vm' }, 409);
  const next = nextOf(c, body.schedule, body.timezone);
  if (next instanceof Response) return next;
  const made = await db.transaction(async (tx) => {
    // One at a time, so that the count holds. One made as the app is deleted is found by the runner, and goes.
    await lockApp(tx, app.id);
    const there = await tx.select({ name: appCrons.name }).from(appCrons).where(eq(appCrons.appId, app.id));
    if (there.some((o) => o.name === body.name)) return 'taken';
    // A deleted job whose VM has not ended still has a row, and can still write.
    const ending = await tx.select({ id: appCronRuns.id }).from(appCronRuns).where(and(eq(appCronRuns.appId, app.id), isNotNull(appCronRuns.lookAt),
      sql`NOT EXISTS (SELECT 1 FROM ${appCrons} j WHERE j.id = ${appCronRuns.cronId})`));
    if (there.length + ending.length >= CRON.perApp) return 'full';
    const { timeout_s, enabled, ...rest } = body;
    const [row] = await tx.insert(appCrons).values({ id: `crn_${ulid()}`, appId: app.id, orgId: app.orgId, ...rest, timeoutS: timeout_s, nextRunAt: enabled ? next : null, createdBy: auth.userId ?? null }).returning();
    return row!;
  });
  if (made === 'taken') return nameTaken(c, body.name);
  if (made === 'full') return c.json({ error: `an app has at most ${CRON.perApp} cron jobs, with those deleted ones whose VM has not ended yet`, code: 'cron_limit', max: CRON.perApp }, 409);
  await record(c, 'app.cron.create', app, { cron: made.id, name: made.name, schedule: made.schedule, timezone: made.timezone });
  return c.json(viewOf(made, app), 201);
});

export const editCron = (c: any): Promise<Response> => withCron(c, async (h) => {
  const { app, cron } = h, edit = EditZ.parse(await c.req.json().catch(() => null));
  // Turning it off runs nothing, so nothing that stands in the way of a run stands in the way of that.
  if (edit.enabled !== false || Object.keys(edit).length > 1) await mayRun(h);
  const { timeout_s, enabled, ...rest } = edit;
  const now = await db.transaction(async (tx) => {
    await lockApp(tx, app.id);
    // As it is now, and not as it was when this was asked for: another edit can have turned it off or moved it since, and a run can have started.
    const [was] = await tx.select().from(appCrons).where(eq(appCrons.id, cron.id)).for('update');
    if (!was) return;
    const schedule = edit.schedule ?? was.schedule, timezone = edit.timezone ?? was.timezone;
    const next = nextOf(c, schedule, timezone);
    if (next instanceof Response) return next;
    const on = enabled ?? was.nextRunAt !== null;
    // Left as it is unless this changes when: an edit of the command, or the same schedule once more, does not put off a run that is due.
    const retimed = on !== (was.nextRunAt !== null) || schedule !== was.schedule || timezone !== was.timezone;
    if (edit.name && (await tx.select({ id: appCrons.id }).from(appCrons).where(and(eq(appCrons.appId, app.id), eq(appCrons.name, edit.name)))).some((o) => o.id !== cron.id)) return 'taken';
    const [row] = await tx.update(appCrons).set({ ...rest, ...(timeout_s === undefined ? {} : { timeoutS: timeout_s }), ...(retimed ? { nextRunAt: on ? next : null } : {}), updatedAt: sql`now()` })
      .where(eq(appCrons.id, cron.id)).returning();
    return row;
  });
  if (now instanceof Response) return now;
  if (now === 'taken') return nameTaken(c, edit.name!);
  if (!now) return c.json(NO_CRON, 404);
  await record(c, 'app.cron.update', app, { cron: cron.id, name: now.name, fields: Object.keys(edit) });
  return c.json((await viewsOf(app, [now]))[0]);
});

export const deleteCron = (c: any): Promise<Response> => withCron(c, async ({ app, cron }) => {
  await db.transaction(async (tx) => {
    await tx.delete(appCrons).where(eq(appCrons.id, cron.id));
    // One under way is over from here on: no VM is made for it and no command sent. Its look_at stays, so the runner ends its VM.
    await tx.update(appCronRuns).set({ status: 'cancelled', error: 'the job was deleted', finishedAt: sql`now()` })
      .where(and(eq(appCronRuns.cronId, cron.id), eq(appCronRuns.status, 'running')));
    await tx.delete(appCronRuns).where(and(eq(appCronRuns.cronId, cron.id), isNull(appCronRuns.lookAt)));
  });
  await record(c, 'app.cron.delete', app, { cron: cron.id, name: cron.name });
  return c.json({ id: cron.id, deleted: true });
});

export const runCron = (c: any): Promise<Response> => withCron(c, async (h) => {
  const { app, auth, cron } = h;
  await mayRun(h);
  const spend = await spendRefusal(app.orgId, auth.userId ?? null);
  if (spend) return c.json(spend.body, spend.status);
  const r = await runNow(cron, auth);
  if ('not' in r) return c.json({ error: r.not, code: 'cron_not_run' }, 409);
  await record(c, 'app.cron.run', app, { cron: cron.id, name: cron.name, run: r.run.id });
  return c.json(runView(r.run), 202);
});

export const cronRuns = (c: any): Promise<Response> => withCron(c, async ({ cron }) =>
  c.json({ runs: (await db.select(listed).from(appCronRuns).where(eq(appCronRuns.cronId, cron.id)).orderBy(desc(appCronRuns.id)).limit(CRON.keepRuns)).map(runView) }));

export const cronRun = (c: any): Promise<Response> => withCron(c, async ({ cron }) => {
  const [run] = await db.select().from(appCronRuns).where(and(eq(appCronRuns.id, c.req.param('run')), eq(appCronRuns.cronId, cron.id))).limit(1);
  return run ? c.json({ ...runView(run), output: run.output }) : c.json({ error: 'this cron job has no such run', code: 'run_not_found' }, 404);
});
