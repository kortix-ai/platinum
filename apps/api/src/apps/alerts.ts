// When an app is in trouble, and when it is over: the rows of app_alert_events
// (GET /v1/apps/:id/alerts). One process per region looks, every 30 s, at what
// the health checks and the deploy worker left in the database. It asks no VM
// anything and changes no app.
//
// QUIET. An app that was already down when this first ran raises nothing: it has
// to be seen well once, or be on a release from after that (startedAt).
//
// OUR TROUBLE IS NOT THE APP'S. An app is down by its own wrong answer, by no
// answer while its VM answers another way, or by the confirmed end of its VM,
// which that of its host is too (tells). Anything else is unknown: a network or a host that is silent, a check
// over a minute old. Such time does not count towards an alert, and ends none.
// And when many apps of several organizations go down together it is taken for
// ours: for half an hour nobody but whoever runs the platform is told
// (ALERTS.many).
//
// NO PREVIEW. Nobody is told about one, and it does not count as one of the many.
//
// ONCE. The row is the alert, and an index allows one (apps/schema.ts). So a
// process that is no longer the leader, or two of them, still make one.
import { and, eq, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { ulid } from 'ulid';
import { capabilityLost } from '../capabilityLoss';
import { K, appsEnabled, cfgBool } from '../config';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { guestDiskUsedPct } from '../diskGrow';
import { hosts, regionState, sandboxes } from '../db/schema';
import { notifyPass } from './alertNotify';
import { countedFrom, isOnSql, ruleOf } from './alertRules';
import { errorOf } from './deploys';
import { guestMemory } from './guestMemory';
import { NOTHING_ANSWERS, hasEnded, lastPassAt, serving } from './monitor';
import { appAlertEvents, appAlertState, appDeployments, appRuntime, appVms, apps, type AppAlertKind, type AppAlertResolution, type AppAlertSettings } from './schema';
import { sleepMinutesOf } from './sleep';
import { RUNTIME, withHealth, type VmRow } from './vms';

export const ALERTS = {
  everyMs: 30_000, tellEveryMs: 10_000,
  /** A check older than this says nothing about now. */
  freshMs: 60_000,
  /** After a longer pause between two rounds, the pause counts towards no alert. */
  gapMs: 90_000,
  /** Healthy for this long, from one check to a later one, an app is up again. */
  recoveredMs: 60_000,
  /**
   * So many apps down at once are taken for our trouble: a tenth of those watched, at least `min` and at most `max`, of
   * at least `orgs` organizations. Their owners are not told for `holdMs` at most from its start, and trouble that is
   * back within `holdMs` is the same one.
   */
  many: { share: 0.1, min: 5, max: 50, orgs: 3, holdMs: 30 * 60_000 },
  /** Back under its limit for this long, CPU or disk is fine again: one that goes up and down around it is one alert. */
  backMs: 2 * 60_000,
  /** A number measured longer ago says nothing about now (api/sandboxes.ts LIVE_STALE_MS), nor does one from this far ahead of our clock. */
  measuredMs: 95_000, aheadMs: 5_000,
  /** The least an app may be down for a restart its owner asked for. */
  restartMs: 5 * 60_000,
  /** A deploy that failed longer ago is not told of any more. After that its record may be pruned: it cannot fire again. */
  deployMs: 60 * 60_000,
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
async function fire(e: Pick<typeof appAlertEvents.$inferInsert, 'appId' | 'orgId' | 'kind' | 'ref' | 'refSeq' | 'detail' | 'firedAt' | 'value' | 'threshold'>, now: Date): Promise<string | null> {
  const [row] = await db.insert(appAlertEvents).values({ firedAt: now, notifyAt: now, ...e, id: `ale_${ulid()}`, detail: e.detail?.slice(0, DETAIL) }).onConflictDoNothing().returning({ id: appAlertEvents.id });
  if (row) await trim(e.appId, now);
  return row?.id ?? null;
}

const over = async (ids: string[], resolution: AppAlertResolution, now: Date) => {
  if (ids.length) await db.update(appAlertEvents).set({ resolvedAt: now, resolution, notifyAt: now }).where(and(inArray(appAlertEvents.id, ids), isNull(appAlertEvents.resolvedAt)));
};

// ── the rounds ────────────────────────────────────────────────────────────

/** The last round of a kind, the first (`from`) and last (`many`) one of the last trouble of many apps, and since when many could not be judged (`blind`). As times. */
type Round = { at: number; from: number; many: number; blind: number | null };
const roundOf = (kind: AppAlertKind) => `app_alerts:${kind}:round`;
async function lastRound(kind: AppAlertKind): Promise<Round | null> {
  return ((await db.select({ value: regionState.value }).from(regionState).where(eq(regionState.key, roundOf(kind))).limit(1))[0]?.value as Round | undefined) ?? null;
}
const saveRound = (kind: AppAlertKind, value: Round) => db.insert(regionState).values({ key: roundOf(kind), value, updatedBy: 'app-alerts' })
  .onConflictDoUpdate({ target: regionState.key, set: { value, updatedAt: sql`now()` } });

type Turn = typeof appAlertState.$inferInsert;
async function saveTurns(turns: Turn[]): Promise<void> {
  for (let i = 0; i < turns.length; i += 500) {
    await db.insert(appAlertState).values(turns.slice(i, i + 500))
      .onConflictDoUpdate({ target: [appAlertState.appId, appAlertState.kind], set: { state: sql`excluded.state`, since: sql`excluded.since` } });
  }
}

// ── the app is down ───────────────────────────────────────────────────────

/** A VM that serves, with its state in the database. `silent`: its host has said nothing for so long that an end written here may be a guess (reconciler.ts demoteSilentHosts). `lost`: for longer still, and the platform has given it up. */
export type Served = { v: VmRow; state: string | null; silent: boolean; lost?: boolean };

/** What is known of one VM. Null: nothing. */
function tells({ v, state, silent, lost }: Served, sleeps: boolean, now: Date): 'well' | 'asleep' | { down: string } | null {
  if (sleeps && v.health === 'sleeping') return 'asleep';
  if (lost) return { down: (hasEnded(state) && v.detail) || 'the host of its VM is lost' };
  const fresh = !!v.checkedAt && now.getTime() - v.checkedAt.getTime() <= ALERTS.freshMs;
  if (hasEnded(state)) {
    // Of an app that sleeps, only the monitor can say whether a VM that is stopped is asleep. And one the monitor has
    // just stopped, to start it again, has not ended: it says nothing of the start yet (monitor.ts recover).
    const asleep = sleeps && (state === 'stopped' || state === 'archived'), ours = fresh && v.restart === 'start' && v.restarts > 0 && !v.detail;
    return silent || asleep || ours ? null : { down: v.detail ?? 'its VM does not run' };
  }
  if (state !== 'running' || !fresh) return null;
  // One bad answer leaves a VM `healthy` for a while (monitor.ts), so that word alone is not enough.
  if (v.health === 'healthy' && !v.unhealthySince && v.healthySince) return 'well';
  // One about to be started again (`start`), or waiting for its turn (`cold`), keeps this from before.
  const before = v.restart === 'start' || (v.restart === 'cold' && v.health === 'unknown');
  return v.unhealthySince && !before && v.detail !== NOTHING_ANSWERS ? { down: v.detail ?? 'it does not answer' } : null;
}

/** `unknown`: nothing says that it is up, and not every VM is known to be down. */
type Up = { is: 'up' } | { is: 'down'; detail: string; restarting: boolean } | { is: 'asleep' } | { is: 'unknown' };

/** Whether any VM that serves the app answers its health check. `lookedAt`: when the checks last went over every app. */
export function upOf(vms: Served[], sleeps: boolean, lookedAt: Date | null, now: Date): Up {
  if (!vms.length) return lookedAt && now.getTime() - lookedAt.getTime() <= ALERTS.freshMs ? { is: 'down', detail: 'no VM serves it', restarting: false } : { is: 'unknown' };
  const said = vms.map((s) => tells(s, sleeps, now));
  if (said.includes('well')) return { is: 'up' };
  if (said.includes('asleep')) return { is: 'asleep' };
  const downs = said.flatMap((t) => (t && typeof t === 'object' ? [t.down] : []));
  if (downs.length < vms.length) return { is: 'unknown' };
  // Its owner's restart: one of the monitor's own is counted.
  return { is: 'down', detail: downs[0]!, restarting: vms.some(({ v }) => v.restart && !v.restarts) };
}
/** Healthy from one check to a later one, for long enough: when many apps make the checks slow, two of them can be all there is. */
const recovered = (vms: Served[], now: Date) => vms.some((s) => tells(s, false, now) === 'well' && s.v.checkedAt!.getTime() - s.v.healthySince!.getTime() >= ALERTS.recoveredMs);

/** Every app of the region with a live release that has a VM, or with an alert still open. For a kind that is off unless asked for, those that were asked. */
async function lookAtApps(kind: AppAlertKind) {
  return db.select({
    id: apps.id, orgId: apps.orgId, alerts: apps.alerts, stoppedAt: apps.stoppedAt, sleepAfterMinutes: apps.sleepAfterMinutes, accessMode: apps.accessMode,
    release: appDeployments.id, siteId: appDeployments.siteId, liveAt: appDeployments.finishedAt,
    state: appAlertState.state, since: appAlertState.since, open: appAlertEvents.id,
  }).from(apps)
    .innerJoin(appDeployments, eq(appDeployments.id, apps.currentDeploymentId))
    .leftJoin(appAlertState, and(eq(appAlertState.appId, apps.id), eq(appAlertState.kind, kind)))
    .leftJoin(appAlertEvents, and(eq(appAlertEvents.appId, apps.id), eq(appAlertEvents.kind, kind), isNull(appAlertEvents.resolvedAt)))
    .where(and(isNull(apps.deletedAt), isNull(apps.previewOf), ruleOf({}, kind).on ? undefined : sql`${apps.alerts} ? ${kind}`, or(isNull(appDeployments.siteId), sql`${appAlertEvents.id} IS NOT NULL`)));
}
type Looked = Awaited<ReturnType<typeof lookAtApps>>[number];

/** The VMs that serve, by app. */
async function servedBy(of?: SQL): Promise<(a: Looked) => Served[]> {
  const vms = new Map<string, Served[]>(), { onLostHostSql } = await import('../reconciler');
  for (const r of await db.select({ v: appVms, rt: RUNTIME, state: sandboxes.state, deletedAt: sandboxes.deletedAt, hostState: hosts.state, lost: onLostHostSql(sql`${sandboxes.id}`) }).from(appVms)
    .leftJoin(appRuntime, eq(appRuntime.appId, appVms.appId)).leftJoin(sandboxes, eq(sandboxes.id, appVms.sandboxId)).leftJoin(hosts, eq(hosts.id, sandboxes.hostId))
    .where(and(eq(appVms.state, 'serving'), of))) {
    const [v] = serving([withHealth(r.v, r.rt)]);
    if (v) vms.set(v.appId, [...vms.get(v.appId) ?? [], { v, state: r.deletedAt && r.state !== 'deleted' ? 'stopping' : r.state, silent: r.hostState === 'lost', lost: r.lost }]);
  }
  return (a) => (vms.get(a.id) ?? []).filter((s) => s.v.deploymentId === a.release);
}

/** Its owner did it, or asked not to be told: over without a mail, and counted afresh when it should be up. */
const quiet = (a: Looked, kind: AppAlertKind, asleep: boolean): AppAlertResolution | null => (!ruleOf(a.alerts, kind).on ? 'off' : a.stoppedAt ? 'stopped' : asleep ? 'asleep' : null);

/** What one look at an app comes to: `since` moves on by the time that does not count. `down`: it is, and has not been told of. */
type Judged = { is?: Up['is']; turn?: { state: 'ok' | 'bad' | 'unsure'; since: Date }; end?: AppAlertResolution; down?: { since: Date; detail: string; restarting: boolean } };
function judge(a: Looked, vms: Served[], started: Date, last: Round | null, now: Date): Judged {
  const well = () => (a.state === 'ok' ? {} : { turn: { state: 'ok' as const, since: now } });
  const up: Up = a.siteId ? { is: 'up' } : upOf(vms, sleepMinutesOf(a) > 0, lastPassAt(), now);
  const hush = quiet(a, 'app_down', up.is === 'asleep');
  if (hush) return { ...well(), ...(a.open ? { end: hush } : {}) };
  if (up.is === 'up') return { is: 'up', ...well(), ...(a.open && (a.siteId || recovered(vms, now)) ? { end: 'recovered' } : {}) };
  if (a.open) return { is: up.is };
  // The time since the last round counts if the app was down then and is now, and the rounds went on as they should.
  const past = last ? Math.max(0, now.getTime() - last.at) : 0;
  const counts = a.state === 'bad' && up.is === 'down' && past <= ALERTS.gapMs;
  const since = !a.since || counts ? a.since : new Date(Math.min(now.getTime(), a.since.getTime() + past));
  if (up.is === 'unknown') return { is: 'unknown', ...(a.state && a.state !== 'ok' ? { turn: { state: 'unsure', since: since! } } : {}) };
  if (up.is !== 'down') return {};
  if (!a.state && !(a.liveAt && a.liveAt > started)) return {};
  const from = a.state && a.state !== 'ok' ? since! : now;
  return { is: 'down', ...(counts ? {} : { turn: { state: 'bad', since: from } }), down: { since: from, detail: up.detail, restarting: up.restarting } };
}

/**
 * What is asked of an alert before it fires, of its app as it is written: a region's copy may not know yet that it was
 * stopped, deployed again or silenced. The settings of those still to be told of.
 */
async function stillSo(due: Looked[], kind: AppAlertKind): Promise<Map<string, AppAlertSettings>> {
  const out = new Map<string, AppAlertSettings>(), ids = due.map((a) => a.id), of = new Map(due.map((a) => [a.id, a]));
  for (let i = 0; i < ids.length; i += 500) {
    for (const { id, ...a } of await dbGlobal.select({ id: apps.id, alerts: apps.alerts, stoppedAt: apps.stoppedAt, release: apps.currentDeploymentId })
      .from(apps).where(and(inArray(apps.id, ids.slice(i, i + 500)), isNull(apps.deletedAt)))) {
      if (!a.stoppedAt && a.release === of.get(id)!.release && ruleOf(a.alerts, kind).on) out.set(id, a.alerts);
    }
  }
  return out;
}

async function appsDown(now: Date): Promise<void> {
  const started = await startedAt('app_down', now), last = await lastRound('app_down');
  const looked = (await lookAtApps('app_down')).filter((a) => appsEnabled(a.orgId)), served = await servedBy();

  const turns: Turn[] = [], ends = new Map<AppAlertResolution, string[]>();
  const down: { a: Looked; since: Date; detail: string; restarting: boolean }[] = [], unsure: Looked[] = [];
  let watched = 0, unknown = 0;
  for (const a of looked) {
    const j = judge(a, served(a), started, last, now);
    if (j.turn) turns.push({ appId: a.id, kind: 'app_down', orgId: a.orgId, ...j.turn });
    if (j.end) ends.set(j.end, [...ends.get(j.end) ?? [], a.open!]);
    if (j.down) down.push({ a, ...j.down });
    if (j.is) watched++;
    if (j.is === 'unknown') unknown++;
    if (j.turn?.state === 'unsure') unsure.push(a);
  }
  await saveTurns(turns);
  for (const [why, ids] of ends) await over(ids, why, now);

  const t = now.getTime(), { share, min, max, orgs, holdMs } = ALERTS.many, many = Math.min(max, Math.max(min, Math.ceil(watched * share)));
  // Not over while they are only being restarted.
  const inIt = [...down.map((d) => d.a), ...(last && last.many === last.at ? unsure : [])];
  const trouble = inIt.length >= many && new Set(inIt.map((a) => a.orgId)).size >= orgs, before = !!last?.many && t - last.many < holdMs;
  const from = trouble && !before ? t : last?.from ?? 0, holds = t - from < holdMs;
  const blind = unknown >= many ? last?.blind ?? t : null, blindFor = (at: number) => blind !== null && at - blind >= ALERTS.lostMs;
  await saveRound('app_down', { at: t, from, many: trouble ? t : last?.many ?? 0, blind });
  // Said as it begins, and again once it is no longer kept from them.
  if (trouble && (!before || (!holds && last!.many - from < holdMs))) {
    capabilityLost('apps.alerts.held', `${inIt.length} of ${watched} apps are down at once, which looks like our trouble and not theirs: ${holds ? 'their owners are not told for 30 minutes, unless it clears before' : 'it has gone on for 30 minutes, so their owners are told now'}`, { down: inIt.length, watched, told: !holds });
  }
  if (blindFor(t) && !(last && blindFor(last.at))) {
    capabilityLost('apps.alerts.blind', `${unknown} of ${watched} apps could not be checked for 5 minutes: if one of them is down, its owner is not told`, { unknown, watched });
  }
  if (trouble && holds) return;

  // What is still down as it clears is counted from there.
  const cleared = holds ? last?.many ?? 0 : 0;
  const ripe = (d: (typeof down)[number], alerts: AppAlertSettings) => t - Math.max(d.since.getTime(), countedFrom(alerts, 'app_down'), cleared)
    >= Math.max(ruleOf(alerts, 'app_down').for_minutes! * MIN, d.restarting ? ALERTS.restartMs : 0);
  const due = down.filter((d) => ripe(d, d.a.alerts)), written = await stillSo(due.map((d) => d.a), 'app_down');
  for (const d of due) {
    const settings = written.get(d.a.id);
    if (!settings || !ripe(d, settings)) continue;
    await fire({ appId: d.a.id, orgId: d.a.orgId, kind: 'app_down', detail: d.detail }, now).catch((e) => console.warn(`[apps] alerts of ${d.a.id}: ${e?.message ?? e}`));
  }
}

// ── CPU, memory and disk ──────────────────────────────────────────────────

type Level = 'cpu' | 'memory' | 'disk';

/** Where each is in what a VM last reported, and what it says in percent. Memory is what programs cannot have any more, as the VM's own kernel counts it: file cache is not in it. */
const REPORTED: Record<Level, { key: string; pct: (said: any) => unknown }> = {
  cpu: { key: 'res', pct: (said) => said?.cpuPct },
  memory: { key: 'vmMem', pct: (said) => { const m = guestMemory(said); return m && m.used / m.total * 100; } },
  disk: { key: 'vmDisk', pct: guestDiskUsedPct },
};

type Sample = { value: number; at: number };
/** What each VM last reported, in percent and when, if that is of now: nothing is measured for this. The charts' points are older than what is in them. */
async function reported(kind: Level, vms: Served[], now: Date): Promise<Map<string, Sample>> {
  const out = new Map<string, Sample>(), ids = vms.map((s) => s.v.sandboxId!), { key, pct } = REPORTED[kind];
  for (let i = 0; i < ids.length; i += 500) {
    const from = sql<any>`${sandboxes.metadata} -> ${key}::text`;
    for (const { id, said } of await db.select({ id: sandboxes.id, said: from }).from(sandboxes).where(and(inArray(sandboxes.id, ids.slice(i, i + 500)), eq(sandboxes.state, 'running'), isNull(sandboxes.deletedAt)))) {
      const at = Date.parse(said?.at), age = now.getTime() - at, value = pct(said);
      if (age <= ALERTS.measuredMs && age >= -ALERTS.aheadMs && typeof value === 'number') out.set(id, { value, at });
    }
  }
  return out;
}

/**
 * One number for the app: of CPU the average over its VMs, of memory and disk the fullest,
 * as an average would hide the one that is about to fail. `least`: with a VM that
 * said nothing, it is at least that much. So it can be over the limit then, and
 * never under it. `first` and `last`: the oldest and the newest sample in it.
 */
function levelOf(kind: Level, vms: Served[], said: Map<string, Sample>): { value: number; least: string | null; first: number; last: number } | null {
  const known = vms.flatMap((s) => said.get(s.v.sandboxId!) ?? []);
  if (!known.length) return null;
  const of = known.map((k) => k.value), at = known.map((k) => k.at), missing = vms.length - known.length;
  return {
    value: kind === 'cpu' ? of.reduce((a, b) => a + b, 0) / vms.length : Math.max(...of),
    least: missing ? `${missing} of its ${vms.length} VMs said nothing, so it may be more` : null, first: Math.min(...at), last: Math.max(...at),
  };
}

/**
 * Only of apps whose owner has ever asked: nobody else's are read. A number that
 * is missing neither starts an alert nor ends one, and what is counted starts
 * again after it: a stretch with a hole in it is no stretch. It is as long as what
 * was measured says, from its first number to its last: a number that several looks
 * see is one moment.
 */
async function levels(kind: Level, now: Date): Promise<void> {
  const looked = (await lookAtApps(kind)).filter((a) => appsEnabled(a.orgId));
  if (!looked.length) return;
  const last = await lastRound(kind), went = !!last && now.getTime() - last.at <= ALERTS.gapMs;
  const served = await servedBy(inArray(appVms.appId, looked.map((a) => a.id))), said = await reported(kind, looked.flatMap(served), now);
  const turns: Turn[] = [], ends = new Map<AppAlertResolution, string[]>(), due: { a: Looked; level: NonNullable<ReturnType<typeof levelOf>>; since: Date }[] = [];
  const lasted = (since: Date, to: number, settings: AppAlertSettings) => to - Math.max(since.getTime(), countedFrom(settings, kind));
  const ripe = (since: Date, to: number, settings: AppAlertSettings) => lasted(since, to, settings) >= ruleOf(settings, kind).for_minutes! * MIN;
  for (const a of looked) {
    const vms = served(a), hush = quiet(a, kind, !a.siteId && upOf(vms, sleepMinutesOf(a) > 0, lastPassAt(), now).is === 'asleep');
    // Files alone use nothing, what a release before them left open included.
    const level = a.siteId ? { value: 0, least: null, first: now.getTime(), last: now.getTime() } : levelOf(kind, vms, said), limit = ruleOf(a.alerts, kind).threshold!;
    const state = hush ? 'ok' : level && level.value > limit ? 'bad' : level && !level.least ? 'ok' : 'unsure';
    const goesOn = a.state === state && (went || hush), since = goesOn ? a.since! : state === 'unsure' || hush ? now : new Date(level!.last);
    if (!goesOn) turns.push({ appId: a.id, kind, orgId: a.orgId, state, since });
    const end = hush ?? (state === 'ok' && lasted(since, level!.first, a.alerts) >= ALERTS.backMs ? 'recovered' : null);
    if (a.open && end) ends.set(end, [...ends.get(end) ?? [], a.open]);
    if (!a.open && state === 'bad' && ripe(since, level!.first, a.alerts)) due.push({ a, level: level!, since });
  }
  await saveTurns(turns);
  for (const [why, ids] of ends) await over(ids, why, now);
  await saveRound(kind, { at: now.getTime(), from: 0, many: 0, blind: null });
  const written = await stillSo(due.map((d) => d.a), kind);
  for (const { a, level: { value, least, first }, since } of due) {
    const settings = written.get(a.id), limit = settings && ruleOf(settings, kind).threshold!;
    if (!settings || value <= limit! || !ripe(since, first, settings)) continue;
    await fire({ appId: a.id, orgId: a.orgId, kind, value: Math.round(value * 10) / 10, threshold: limit, detail: least }, now).catch((e) => console.warn(`[apps] alerts of ${a.id}: ${e?.message ?? e}`));
  }
}

// ── a deploy failed ───────────────────────────────────────────────────────

/**
 * Read from the releases and not told by the deploy worker: so one that a dead
 * control plane left behind (worker.ts closeAbandonedDeploys) counts too, and
 * none is lost with the process that saw it fail. Each one is found, however
 * fast the next came: one that a newer release already made good is written
 * down as over.
 */
async function deploysFailed(now: Date): Promise<void> {
  const started = await startedAt('deploy_failed', now), after = new Date(Math.max(now.getTime() - ALERTS.deployMs, started.getTime())).toISOString();
  // Told of while the app sleeps too: whoever pushed is waiting for it. An app deploys one release at a time, so its
  // last one says whether any ended lately (give or take two clocks), and the others are read of those apps only.
  const failed = (await db.execute(sql`
    SELECT d.id, a.org_id FROM apps a
      CROSS JOIN LATERAL (SELECT finished_at FROM app_deployments WHERE app_id = a.id AND finished_at IS NOT NULL ORDER BY seq DESC LIMIT 1) last
      JOIN app_deployments d ON d.app_id = a.id AND d.status = 'failed' AND d.finished_at > ${after}::timestamptz
     WHERE last.finished_at > ${after}::timestamptz - interval '10 minutes' AND a.deleted_at IS NULL AND a.preview_of IS NULL AND a.stopped_at IS NULL AND ${isOnSql(sql`a.alerts`, 'deploy_failed')}
       AND d.finished_at >= coalesce((a.alerts -> 'deploy_failed' ->> 'on_since')::timestamptz, '-infinity')
       AND NOT EXISTS (SELECT 1 FROM app_alert_events e WHERE e.kind = 'deploy_failed' AND e.ref = d.id)
     ORDER BY d.app_id, d.seq`) as unknown as { id: string; org_id: string }[]).filter((d) => appsEnabled(d.org_id));
  for (let i = 0; i < failed.length; i += 500) {
    for (const d of await db.select().from(appDeployments).where(inArray(appDeployments.id, failed.slice(i, i + 500).map((f) => f.id))).orderBy(appDeployments.appId, appDeployments.seq)) {
      await fire({ appId: d.appId, orgId: d.orgId, kind: 'deploy_failed', ref: d.id, refSeq: d.seq, detail: errorOf(d)?.message, firedAt: d.finishedAt! }, now);
    }
  }

  // Over once a newer release serves, by its number: two control planes' clocks need not agree.
  const open = await db.select({ id: appAlertEvents.id, orgId: apps.orgId, alerts: apps.alerts, stoppedAt: apps.stoppedAt, newer: sql<boolean>`${apps.currentSeq} > ${appAlertEvents.refSeq}` })
    .from(appAlertEvents).innerJoin(apps, and(eq(apps.id, appAlertEvents.appId), isNull(apps.deletedAt)))
    .where(and(eq(appAlertEvents.kind, 'deploy_failed'), isNull(appAlertEvents.resolvedAt)));
  const ends = new Map<AppAlertResolution, string[]>();
  for (const e of open) {
    const as = e.newer ? 'recovered' : !ruleOf(e.alerts, 'deploy_failed').on ? 'off' : e.stoppedAt ? 'stopped' : null;
    if (as && appsEnabled(e.orgId)) ends.set(as, [...ends.get(as) ?? [], e.id]);
  }
  for (const [why, ids] of ends) await over(ids, why, now);
}

// ── what is kept ──────────────────────────────────────────────────────────

/**
 * Nothing more is to be sent for it, its mails no longer count towards the day's limit, and it is no outage that
 * goes on. A deploy that failed is history as it fails.
 */
const settled = and(sql`(${appAlertEvents.resolvedAt} IS NOT NULL OR ${appAlertEvents.ref} IS NOT NULL)`, isNull(appAlertEvents.notifyAt),
  sql`(${appAlertEvents.mailedAt} IS NULL OR ${appAlertEvents.mailedAt} < now() - interval '24 hours')`)!;

/** The newest of an app's alerts, as another one is written. A deploy that failed is kept while it could fire again without its row, and an hour more for clocks. */
async function trim(appId: string, now: Date): Promise<void> {
  await db.delete(appAlertEvents).where(and(settled, or(isNull(appAlertEvents.ref), lt(appAlertEvents.firedAt, new Date(now.getTime() - 2 * ALERTS.deployMs))), inArray(appAlertEvents.id,
    db.select({ id: appAlertEvents.id }).from(appAlertEvents).where(eq(appAlertEvents.appId, appId)).orderBy(sql`${appAlertEvents.firedAt} DESC, ${appAlertEvents.id} DESC`).offset(ALERTS.keep))));
}

/** The old ones, and those of deleted apps once their end is told. In batches, each found by an index. */
export async function pruneAlerts(now = new Date()): Promise<number> {
  const old = new Date(now.getTime() - ALERTS.keepDays * 24 * 60 * MIN);
  let n = 0;
  for (const which of [
    and(settled, lt(appAlertEvents.firedAt, old)),
    and(isNull(appAlertEvents.notifyAt), sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${apps.id} = ${appAlertEvents.appId} AND ${apps.deletedAt} IS NOT NULL)`),
  ]) {
    for (;;) {
      const gone = await db.delete(appAlertEvents).where(inArray(appAlertEvents.id, db.select({ id: appAlertEvents.id }).from(appAlertEvents).where(which).orderBy(appAlertEvents.firedAt).limit(ALERTS.pruneBatch))).returning({ id: appAlertEvents.id });
      n += gone.length;
      if (gone.length < ALERTS.pruneBatch) break;
    }
  }
  await db.delete(appAlertState).where(sql`EXISTS (SELECT 1 FROM ${apps} WHERE ${apps.id} = ${appAlertState.appId} AND ${apps.deletedAt} IS NOT NULL)`);
  return n;
}

// ── the loop ──────────────────────────────────────────────────────────────

let passing: Promise<void> | null = null;
/** One look at every app. Asked for while one runs, it is that one. Neither kind waits on the other, or fails with it. */
export const alertsPass = (now = new Date()): Promise<void> => (passing ??= (async () => {
  const failed = (await Promise.allSettled([appsDown(now), deploysFailed(now), levels('cpu', now), levels('memory', now), levels('disk', now)])).find((r) => r.status === 'rejected');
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
