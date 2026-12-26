// When an app is in trouble, and when it is over: the rows of app_alert_events
// (GET /v1/apps/:id/alerts). One process per region looks, every 30 s, at what
// the health checks and the deploy worker left in the database. It asks no VM
// anything and changes no app.
//
// QUIET. An app that was already down when this first ran raises nothing: it has
// to be seen well once, or be on a release from after that (startedAt). And
// nothing is said without evidence: checks that are over a minute old neither
// start an alert nor end one.
//
// ONCE. The row is the alert, and an index allows one (apps/schema.ts). So a
// process that is no longer the leader, or two of them, still make one.
import { and, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { capabilityLost } from '../capabilityLoss';
import { K, appsEnabled, cfgBool } from '../config';
import { db } from '../db/client';
import { regionState, sandboxes } from '../db/schema';
import { dropAlerts, notifyPass } from './alertNotify';
import { ruleOf } from './alertRules';
import { asItIs, errorOf } from './deploys';
import { lastPassAt, serving } from './monitor';
import { appAlertEvents, appAlertState, appDeployments, appRuntime, appVms, apps, type AppAlertKind, type AppAlertResolution, type AppMetricPoint } from './schema';
import { sleepMinutesOf } from './sleep';
import { RUNTIME, withHealth, type VmRow } from './vms';

export const ALERTS = {
  everyMs: 30_000, tellEveryMs: 10_000,
  /** A check older than this says nothing about now. */
  freshMs: 60_000,
  /** Healthy for this long, an app is up again. */
  recoveredMs: 60_000,
  /** Back under its limit for this long, CPU or disk is fine again: one that goes up and down around it is one alert. */
  backMs: 2 * 60_000,
  /** A number older than this says nothing about now (api/sandboxes.ts LIVE_STALE_MS). */
  measuredMs: 95_000,
  /** The least an app may be down for a restart its owner asked for. */
  restartMs: 5 * 60_000,
  /** A deploy that failed longer ago is not told of any more. After that its record may be pruned: it cannot fire again. */
  deployMs: 60 * 60_000, deploysAtOnce: 500,
  /** What is kept of an app's alerts. */
  keep: 200, keepDays: 30,
  pruneEveryMs: 60 * 60_000, pruneBatch: 1000,
  /** Without a finished round for this long, whoever runs the platform is told. */
  lostMs: 5 * 60_000,
};
const MIN = 60_000, DETAIL = 500;

/** When this region first looked for `kind`. Written once, so a later leader reads the same. */
async function startedAt(kind: AppAlertKind, now: Date): Promise<Date> {
  const key = `app_alerts:${kind}:started_at`;
  const read = async () => (await db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, key)).limit(1))[0]?.value as string | undefined;
  let at = await read();
  if (!at) {
    await db.insert(regionState).values({ key, value: now.toISOString(), updatedBy: 'app-alerts' }).onConflictDoNothing();
    at = await read();
  }
  return new Date(at!);
}

/** The alert as it fires, and that it is to be told of, in one row; or null when it has already. */
async function fire(e: Pick<typeof appAlertEvents.$inferInsert, 'appId' | 'orgId' | 'kind' | 'ref' | 'detail' | 'firedAt' | 'value' | 'threshold'>, now: Date): Promise<string | null> {
  const [row] = await db.insert(appAlertEvents).values({ firedAt: now, notifyAt: now, ...e, id: `ale_${ulid()}`, detail: e.detail?.slice(0, DETAIL) }).onConflictDoNothing().returning({ id: appAlertEvents.id });
  if (row) await trim(e.appId, now);
  return row?.id ?? null;
}

const over = (id: string, resolution: AppAlertResolution, now: Date) =>
  db.update(appAlertEvents).set({ resolvedAt: now, resolution, ...(resolution === 'recovered' && { notifyAt: now }) }).where(and(eq(appAlertEvents.id, id), isNull(appAlertEvents.resolvedAt)));

// ── the app is down ───────────────────────────────────────────────────────

/** `unknown`: the checks are too old to say. */
type Up = { is: 'up'; since: Date } | { is: 'down'; detail: string; restarting: boolean } | { is: 'asleep' } | { is: 'unknown' };

/**
 * Whether any VM that serves the app answers its health check. One bad answer
 * leaves a VM `healthy` for a while (monitor.ts), so that word alone is not
 * enough. A host that cannot be reached counts as down: so does its app.
 */
export function upOf(vms: VmRow[], sleeps: boolean, lookedAt: Date | null, now: Date): Up {
  const fresh = (at: Date | null) => !!at && now.getTime() - at.getTime() <= ALERTS.freshMs;
  const well = vms.filter((v) => v.health === 'healthy' && !v.unhealthySince && v.healthySince && fresh(v.checkedAt));
  if (well.length) return { is: 'up', since: new Date(Math.min(...well.map((v) => v.healthySince!.getTime()))) };
  if (sleeps && vms.some((v) => v.health === 'sleeping')) return { is: 'asleep' };
  // A VM in the middle of a restart is not asked, and its check stays as it was.
  if (vms.length ? !vms.every((v) => v.restart || fresh(v.checkedAt)) : !fresh(lookedAt)) return { is: 'unknown' };
  return {
    // Nothing is said of a VM between its restart and its next check.
    is: 'down', detail: vms.length ? vms.find((v) => v.detail)?.detail ?? 'it was restarted, and has not answered since' : 'no VM serves it',
    // Its owner's: a restart of the monitor's own is counted.
    restarting: vms.some((v) => v.restart && !v.restarts),
  };
}

/** Every app of the region with a live release that has a VM, or with an alert still open. For a kind that is off unless asked for, those that were asked. */
async function lookAtApps(kind: AppAlertKind) {
  return db.select({
    id: apps.id, orgId: apps.orgId, alerts: apps.alerts, stoppedAt: apps.stoppedAt, sleepAfterMinutes: apps.sleepAfterMinutes,
    release: appDeployments.id, siteId: appDeployments.siteId, liveAt: appDeployments.finishedAt,
    state: appAlertState.state, since: appAlertState.since, open: appAlertEvents.id,
  }).from(apps)
    .innerJoin(appDeployments, eq(appDeployments.id, apps.currentDeploymentId))
    .leftJoin(appAlertState, and(eq(appAlertState.appId, apps.id), eq(appAlertState.kind, kind)))
    .leftJoin(appAlertEvents, and(eq(appAlertEvents.appId, apps.id), eq(appAlertEvents.kind, kind), isNull(appAlertEvents.resolvedAt)))
    .where(and(isNull(apps.deletedAt), ruleOf({}, kind).on ? undefined : sql`${apps.alerts} ? ${kind}`, or(isNull(appDeployments.siteId), sql`${appAlertEvents.id} IS NOT NULL`)));
}
type Looked = Awaited<ReturnType<typeof lookAtApps>>[number];

/** Since when it has been so. Written as it changes. From what was read: of two who do this at once, the later one finds it done. */
const turn = (a: Looked, kind: AppAlertKind, state: 'ok' | 'bad', now: Date) => db.insert(appAlertState).values({ appId: a.id, kind, orgId: a.orgId, state, since: now })
  .onConflictDoUpdate({ target: [appAlertState.appId, appAlertState.kind], set: { state, since: now }, setWhere: sql`${appAlertState.state} <> ${state}` });

/** Its owner did it, or asked not to be told: over without a word, and counted afresh when it should be up. */
async function quieted(a: Looked, kind: AppAlertKind, asleep: boolean, now: Date): Promise<boolean> {
  const why = !ruleOf(a.alerts, kind).on ? 'off' : a.stoppedAt ? 'stopped' : asleep ? 'asleep' : null;
  if (!why) return false;
  if (a.state !== 'ok') await turn(a, kind, 'ok', now);
  if (a.open) await over(a.open, why, now);
  return true;
}

/** Asked where apps are written, before an alert fires: a region's copy may not know yet that it was stopped, deployed again or silenced. */
async function stillSo(a: Looked, kind: AppAlertKind): Promise<boolean> {
  const written = await asItIs(a.id);
  return !!written && !written.stoppedAt && written.currentDeploymentId === a.release && ruleOf(written.alerts, kind).on;
}

async function judgeDown(a: Looked, vms: VmRow[], started: Date, now: Date): Promise<void> {
  const rule = ruleOf(a.alerts, 'app_down');
  const up: Up = a.siteId ? { is: 'up', since: a.liveAt ?? now } : upOf(vms, sleepMinutesOf(a) > 0, lastPassAt(), now);
  if (await quieted(a, 'app_down', up.is === 'asleep', now)) return;
  if (up.is === 'up') {
    if (a.state !== 'ok') await turn(a, 'app_down', 'ok', now);
    if (a.open && now.getTime() - up.since.getTime() >= ALERTS.recoveredMs) await over(a.open, 'recovered', now);
    return;
  }
  if (up.is !== 'down' || a.open) return;
  if (a.state !== 'bad') {
    if (a.state === 'ok' || (a.liveAt && a.liveAt > started)) await turn(a, 'app_down', 'bad', now);
    return;
  }
  const lasts = Math.max(rule.for_minutes! * MIN, up.restarting ? ALERTS.restartMs : 0);
  if (now.getTime() - a.since!.getTime() < lasts) return;
  if (await stillSo(a, 'app_down')) await fire({ appId: a.id, orgId: a.orgId, kind: 'app_down', detail: up.detail }, now);
}

/** Judge each app looked at by the VMs that serve its live release. One that cannot be judged keeps no other waiting. */
async function each(looked: Looked[], of: SQL | undefined, judge: (a: Looked, vms: VmRow[]) => Promise<void>): Promise<void> {
  const vms = new Map<string, VmRow[]>();
  for (const r of await db.select({ v: appVms, rt: RUNTIME }).from(appVms).leftJoin(appRuntime, eq(appRuntime.appId, appVms.appId)).where(and(eq(appVms.state, 'serving'), of))) {
    vms.set(r.v.appId, [...vms.get(r.v.appId) ?? [], withHealth(r.v, r.rt)]);
  }
  for (const a of looked) {
    await judge(a, serving(vms.get(a.id) ?? []).filter((v) => v.deploymentId === a.release))
      .catch((e) => console.warn(`[apps] alerts of ${a.id}: ${e?.message ?? e}`));
  }
}

async function appsDown(now: Date): Promise<void> {
  const started = await startedAt('app_down', now);
  await each((await lookAtApps('app_down')).filter((a) => appsEnabled(a.orgId)), undefined, (a, vms) => judgeDown(a, vms, started, now));
}

// ── CPU and disk ──────────────────────────────────────────────────────────

type Level = 'cpu' | 'disk';

/**
 * What was measured last, in percent, or null when that is too old to say:
 * nothing is measured for this. CPU is the newest of the points that are kept
 * for the charts, an average over the VMs. Disk is the fullest VM's own report:
 * an average would hide the one that is about to fail.
 */
async function levelsOf(kind: Level, ids: string[], now: Date): Promise<(a: Looked, vms: VmRow[]) => number | null> {
  if (kind === 'cpu') {
    const last = new Map((await db.select({ id: appRuntime.appId, p: sql<AppMetricPoint | null>`${appRuntime.metrics} -> -1` }).from(appRuntime).where(inArray(appRuntime.appId, ids))).map((r) => [r.id, r.p]));
    return (a) => { const p = last.get(a.id); return p && now.getTime() - p.t * 1000 <= ALERTS.measuredMs ? p.cpu_pct : null; };
  }
  const { liveUtil } = await import('../api/sandboxes');
  const used = new Map((await db.select({ id: sandboxes.id, state: sandboxes.state, metadata: sandboxes.metadata }).from(sandboxes)
    .where(inArray(sandboxes.id, db.select({ id: appVms.sandboxId }).from(appVms).where(and(eq(appVms.state, 'serving'), inArray(appVms.appId, ids)))))).map((s) => [s.id, liveUtil(s)?.disk_used_pct ?? null]));
  return (_, vms) => vms.reduce<number | null>((most, v) => { const u = used.get(v.sandboxId!) ?? null; return u === null ? most : Math.max(most ?? 0, u); }, null);
}

async function judgeLevel(a: Looked, kind: Level, asleep: boolean, value: number | null, now: Date): Promise<void> {
  if (await quieted(a, kind, asleep, now)) return;
  const rule = ruleOf(a.alerts, kind), lasted = a.since ? now.getTime() - a.since.getTime() : 0;
  // Not measured, it neither starts nor ends one. And a stretch with a hole in it is no stretch.
  if (value === null) { if (a.state === 'bad' && !a.open) await turn(a, kind, 'ok', now); return; }
  if (value <= rule.threshold!) {
    if (a.state !== 'ok') await turn(a, kind, 'ok', now);
    else if (a.open && lasted >= ALERTS.backMs) await over(a.open, 'recovered', now);
    return;
  }
  if (a.state !== 'bad') { await turn(a, kind, 'bad', now); return; }
  if (a.open || lasted < rule.for_minutes! * MIN) return;
  if (await stillSo(a, kind)) await fire({ appId: a.id, orgId: a.orgId, kind, value: Math.round(value * 10) / 10, threshold: rule.threshold }, now);
}

/** Only of apps whose owner has ever asked: nobody else's are read. A static site, what a release before it left open included, uses nothing. */
async function levels(kind: Level, now: Date): Promise<void> {
  const looked = (await lookAtApps(kind)).filter((a) => appsEnabled(a.orgId));
  if (!looked.length) return;
  const ids = looked.map((a) => a.id), level = await levelsOf(kind, ids, now);
  await each(looked, inArray(appVms.appId, ids), (a, vms) => judgeLevel(a, kind, !a.siteId && upOf(vms, sleepMinutesOf(a) > 0, lastPassAt(), now).is === 'asleep', a.siteId ? 0 : level(a, vms), now));
}

// ── a deploy failed ───────────────────────────────────────────────────────

/**
 * Read from the releases and not told by the deploy worker: so one that a dead
 * control plane left behind (worker.ts closeAbandonedDeploys) counts too, and
 * none is lost with the process that saw it fail. Of each app, only the last
 * release that ended: a newer one that is live leaves nothing to tell.
 */
async function deploysFailed(now: Date): Promise<void> {
  const started = await startedAt('deploy_failed', now), after = new Date(Math.max(now.getTime() - ALERTS.deployMs, started.getTime()));

  const open = await db.select({ id: appAlertEvents.id, orgId: apps.orgId, alerts: apps.alerts, stoppedAt: apps.stoppedAt, live: sql<boolean>`${appDeployments.finishedAt} > ${appAlertEvents.firedAt}` })
    .from(appAlertEvents).innerJoin(apps, and(eq(apps.id, appAlertEvents.appId), isNull(apps.deletedAt)))
    .leftJoin(appDeployments, and(eq(appDeployments.id, apps.currentDeploymentId), eq(appDeployments.status, 'live')))
    .where(and(eq(appAlertEvents.kind, 'deploy_failed'), isNull(appAlertEvents.resolvedAt)));
  for (const e of open) {
    const as = e.live ? 'recovered' : !ruleOf(e.alerts, 'deploy_failed').on ? 'off' : e.stoppedAt ? 'stopped' : null;
    if (as && appsEnabled(e.orgId)) await over(e.id, as, now);
  }

  // Told of while the app sleeps too: whoever pushed is waiting for it.
  const failed = await db.execute(sql`
    SELECT d.id FROM apps a CROSS JOIN LATERAL (
      SELECT id, status, finished_at FROM app_deployments WHERE app_id = a.id AND status IN ('failed', 'live') ORDER BY seq DESC LIMIT 1) d
     WHERE a.deleted_at IS NULL AND a.stopped_at IS NULL AND d.status = 'failed' AND d.finished_at > ${after.toISOString()}::timestamptz
       AND NOT EXISTS (SELECT 1 FROM app_alert_events e WHERE e.kind = 'deploy_failed' AND e.ref = d.id)
     LIMIT ${ALERTS.deploysAtOnce}`) as unknown as { id: string }[];
  if (!failed.length) return;
  for (const { d, alerts } of await db.select({ d: appDeployments, alerts: apps.alerts }).from(appDeployments).innerJoin(apps, eq(apps.id, appDeployments.appId)).where(inArray(appDeployments.id, failed.map((f) => f.id)))) {
    const since = alerts.deploy_failed?.on_since;
    if (!appsEnabled(d.orgId) || !ruleOf(alerts, 'deploy_failed').on || (since && d.finishedAt! < new Date(since))) continue;
    await fire({ appId: d.appId, orgId: d.orgId, kind: 'deploy_failed', ref: d.id, detail: errorOf(d)?.message, firedAt: d.finishedAt! }, now);
  }
}

// ── what is kept ──────────────────────────────────────────────────────────

/**
 * Nothing more is to be sent for it, its mails no longer count towards the day's limit, and it is no outage that
 * goes on. A deploy that failed is history as it fails.
 */
const settled = and(sql`(${appAlertEvents.resolvedAt} IS NOT NULL OR ${appAlertEvents.ref} IS NOT NULL)`, isNull(appAlertEvents.notifyAt),
  sql`(${appAlertEvents.mailedAt} IS NULL OR ${appAlertEvents.mailedAt} < now() - interval '24 hours')`)!;

/** The newest of an app's alerts, as another one is written. */
async function trim(appId: string, now: Date): Promise<void> {
  await dropAlerts(and(settled, inArray(appAlertEvents.id,
    db.select({ id: appAlertEvents.id }).from(appAlertEvents).where(eq(appAlertEvents.appId, appId)).orderBy(sql`${appAlertEvents.firedAt} DESC, ${appAlertEvents.id} DESC`).offset(ALERTS.keep)))!);
}

/** The old ones, and those a delete of their app raced with. In batches, each found by an index. */
export async function pruneAlerts(now = new Date()): Promise<number> {
  const old = new Date(now.getTime() - ALERTS.keepDays * 24 * 60 * MIN);
  let n = 0;
  for (const which of [
    and(settled, lt(appAlertEvents.firedAt, old)),
    sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${apps.id} = ${appAlertEvents.appId} AND ${apps.deletedAt} IS NOT NULL)`,
  ]) {
    for (;;) {
      const gone = await dropAlerts(which!, ALERTS.pruneBatch);
      n += gone;
      if (gone < ALERTS.pruneBatch) break;
    }
  }
  await db.delete(appAlertState).where(sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${apps.id} = ${appAlertState.appId} AND ${apps.deletedAt} IS NOT NULL)`);
  return n;
}

// ── the loop ──────────────────────────────────────────────────────────────

let passing: Promise<void> | null = null;
/** One look at every app. Asked for while one runs, it is that one. Neither kind waits on the other, or fails with it. */
export const alertsPass = (now = new Date()): Promise<void> => (passing ??= (async () => {
  const failed = (await Promise.allSettled([appsDown(now), deploysFailed(now), levels('cpu', now), levels('disk', now)])).find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
})().finally(() => { passing = null; }));

let started = false;
/** Region leader only. */
export function startAppsAlerts(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  const mine = () => isLeader() && cfgBool(K.APPS_ENABLED);
  let finished = Date.now();
  setInterval(() => {
    if (!mine()) { finished = Date.now(); return; }
    if (Date.now() - finished >= ALERTS.lostMs) {
      capabilityLost('apps.alerts', 'no round of the alerts on apps has finished for 5 minutes: an app that goes down now raises no alert');
      finished = Date.now();
    }
    void alertsPass().then(() => { finished = Date.now(); }, (e) => console.warn(`[apps] alerts: ${e?.message ?? e}`));
  }, ALERTS.everyMs).unref?.();
  // Apart from the look, which must not wait for a slow mail provider.
  setInterval(() => { if (mine()) void notifyPass().catch((e) => console.warn(`[apps] telling of alerts: ${e?.message ?? e}`)); }, ALERTS.tellEveryMs).unref?.();
  setInterval(() => { if (mine()) void pruneAlerts().catch((e) => console.warn(`[apps] alerts prune: ${e?.message ?? e}`)); }, ALERTS.pruneEveryMs).unref?.();
}
