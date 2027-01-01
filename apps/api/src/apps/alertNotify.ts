// Telling people that an alert fired, or is over (apps/alerts.ts writes those).
//
// What is owed is the event's own row: written with the alert, so neither is
// lost without the other. notify_at says when to look at it, and it is done with
// once that is null. A lane takes one row at a time under a lease, so two
// control planes never send for the same row, and one that dies leaves the rest
// to the next.
//
// At least once: whoever dies between a send and writing it down sends that mail
// again. It carries the same key, which a provider that knows keys drops. A
// webhook is handed over once: which ones is written down before, and its own
// loop retries it from then on (webhookEmitter.ts).
//
// Whom a mail goes to is asked again right before it, in the database that owns
// that, never in a copy. So is whether the app still is to be told of, the alert
// goes on, and this process still holds the row.
//
// An alert that ended, was switched off, or whose app is gone before it was told
// of is not told any more: old news helps nobody. And nobody is told an app is up
// again who was not told it was down. A webhook that heard of an alert always
// hears of its end, and why: a machine that waits for it cannot know. People are
// mailed only that the app is up again; the rest they did themselves. A day after
// it fired or ended it is done with, told or not (tell).
import { and, desc, eq, gt, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { bauthMember, bauthUser } from '../auth/schema';
import { appBaseUrl, emailEnabled, sendEmail } from '../email/client';
import { renderAppAlertEmail } from '../email/templates/appAlert';
import { deliverOnce, subscribersOf, webhookSubscribed } from '../webhookEmitter';
import { ALERT_KINDS, ruleOf } from './alertRules';
import { appAlertEvents, apps, type AppAlertNotice } from './schema';
import type { AppRow } from './state';

const MIN = 60_000, DAY = 24 * 60 * MIN;
export const NOTIFY = {
  /** One mail per app and kind in this long, the one that says it is over included. */
  mailGapMs: 30 * MIN,
  /** Mails an organization gets in 24 hours, counted one per person. */
  mailsADay: 50,
  /** Rows looked at in one pass, and how many at once. */
  atOnce: 100, lanes: 5,
  leaseMs: 2 * MIN,
  /** A mail is sent only with this much of the lease left: more than the providers' timeouts together. */
  sendMs: 30_000,
  /** This long after it fired, or after it ended, nothing of an alert is tried any more. */
  giveUpMs: DAY,
};
let mail = { enabled: emailEnabled, send: sendEmail };
export function __setMailForTests(m: typeof mail | null): void { mail = m ?? { enabled: emailEnabled, send: sendEmail }; }
export const canMail = (): boolean => mail.enabled();

type Event = typeof appAlertEvents.$inferSelect;
type Step = 'fired' | 'resolved';
type Channel = 'email' | 'webhook';
const done = (n?: AppAlertNotice) => !!n && (!!n.skipped || n.to!.every((id) => n.sent!.includes(id)));
const E = appAlertEvents;

const MAILED = ['owner', 'admin'];
/** The owners and admins, owners first: only they can change what the app does. */
const contacts = async (orgId: string, ids?: string[]) => (await dbGlobal.select({ id: bauthUser.id }).from(bauthMember)
  .innerJoin(bauthUser, eq(bauthUser.id, bauthMember.userId))
  .where(and(eq(bauthMember.organizationId, orgId), inArray(bauthMember.role, MAILED), isNotNull(bauthUser.email), ids && inArray(bauthUser.id, ids)))
  .orderBy(desc(bauthMember.role), bauthUser.id).limit(NOTIFY.mailsADay)).map((p) => p.id);

/** The app as it is written, also one that was deleted, and the address of `userId` if they are to be mailed about it. */
async function askAgain(e: Event, userId?: string): Promise<{ app: AppRow; email: string | null } | null> {
  const [row] = await dbGlobal.select({ app: apps, email: bauthUser.email }).from(apps)
    .leftJoin(bauthMember, and(eq(bauthMember.organizationId, apps.orgId), eq(bauthMember.userId, userId ?? ''), inArray(bauthMember.role, MAILED)))
    .leftJoin(bauthUser, eq(bauthUser.id, bauthMember.userId))
    .where(eq(apps.id, e.appId)).limit(1);
  return row ?? null;
}

/** Written only by who holds the row. False: the lease ran out, and somebody else may have it. */
async function note(e: Event, channel: Channel, step: Step, n: AppAlertNotice, on: Pick<typeof db, 'update'> = db, more = {}): Promise<boolean> {
  const notices = { ...e.notices, [channel]: { ...e.notices[channel], [step]: n } };
  const [row] = await on.update(E).set({ notices, ...more }).where(and(eq(E.id, e.id), eq(E.leaseUntil, e.leaseUntil!))).returning({ id: E.id });
  if (row) e.notices = notices;
  return !!row;
}

/** Why this step is not to be told (any more), if it is not. */
function moot(e: Event, channel: Channel, step: Step, app: AppRow | null): string | null {
  if (!app || app.deletedAt) return 'deleted';
  const rule = ruleOf(app.alerts, e.kind);
  if (!rule.on || !rule[channel]) return 'off';
  if (app.stoppedAt) return 'stopped';
  if (step === 'fired' && e.resolvedAt) return 'over';
  return channel === 'webhook' || mail.enabled() ? null : 'no_mail';
}

/** A deploy that failed goes by the number of its release: the times are from two clocks. */
const byNumber = (e: Event) => e.refSeq !== null;
/** The later alerts of the same app and kind. */
async function laterThan(e: Event) {
  const later = await db.select({ over: E.resolvedAt, notices: E.notices }).from(E)
    .where(and(eq(E.appId, e.appId), eq(E.kind, e.kind), byNumber(e) ? gt(E.refSeq, e.refSeq!) : gt(E.firedAt, e.firedAt))).orderBy(desc(E.firedAt)).limit(50);
  return { told: later.some((x) => x.notices.email?.fired?.sent?.length), open: later.some((x) => !x.over) };
}

/**
 * Take the mails of one step from both limits, or say when to ask again. Counted
 * and taken under one lock per organization, so two alerts that fire together
 * cannot both take what is left.
 */
const take = (e: Event, step: Step, people: string[], now: Date): Promise<AppAlertNotice | Date> => db.transaction(async (tx) => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`app-alert-mail:${e.orgId}`}))`);
  const since = new Date(now.getTime() - DAY);
  const [used] = await tx.select({
    mails: sql<number>`coalesce(sum(${E.mails}), 0)::int`,
    last: sql<string | null>`max(${E.mailedAt}) FILTER (WHERE ${E.appId} = ${e.appId} AND ${E.kind} = ${e.kind})`,
  }).from(E).where(and(eq(E.orgId, e.orgId), gt(E.mailedAt, since)));
  const free = used!.last ? new Date(new Date(used!.last).getTime() + NOTIFY.mailGapMs) : now;
  if (free > now) return free;
  if (used!.mails + people.length > NOTIFY.mailsADay) return new Date(now.getTime() + NOTIFY.mailGapMs);
  // How many like it nobody was told of. Kept, so that a mail sent twice reads the same.
  const [untold] = step === 'resolved' ? [] : await tx.select({ n: sql<number>`count(*)::int` }).from(E)
    .where(and(eq(E.appId, e.appId), eq(E.kind, e.kind), byNumber(e) ? lt(E.refSeq, e.refSeq!) : lt(E.firedAt, e.firedAt), gt(E.firedAt, since), eq(E.mails, 0)));
  const n: AppAlertNotice = people.length ? { at: now.toISOString(), to: people, sent: [], ...(untold?.n && { untold: untold.n }) } : { at: now.toISOString(), skipped: 'nobody' };
  await note(e, 'email', step, n, tx, people.length ? { mailedAt: now, mails: sql`${E.mails} + ${people.length}` } : {});
  return n;
});

/** How the row is now, if it is still held for long enough to send one more: by the clock that decides who may take it. */
async function held(e: Event): Promise<Event | null> {
  const [row] = await db.select().from(E).where(and(eq(E.id, e.id), eq(E.leaseUntil, e.leaseUntil!), sql`${E.leaseUntil} > now() + ${NOTIFY.sendMs} * interval '1 millisecond'`)).limit(1);
  return row ?? null;
}

async function sendAll(e: Event, step: Step): Promise<void> {
  let n = e.notices.email![step]!;
  for (const id of n.to!.filter((x) => !n.sent!.includes(x))) {
    const is = await askAgain(e, id), app = is?.app ?? null, as = await held(e);
    if (!as) return; // taken over, or a slow provider: the rest after another claim
    const skip = moot(as, 'email', step, app);
    if (skip) { await note(e, 'email', step, { ...n, to: n.sent, ...(!n.sent!.length && { skipped: skip }) }); return; }
    if (!is!.email) {
      n = { ...n, to: n.to!.filter((x) => x !== id) };
      if (!await note(e, 'email', step, n)) return;
      continue;
    }
    const m = renderAppAlertEmail({
      kind: e.kind, step, app: app!.name ?? app!.slug, detail: e.detail, value: e.value, limit: e.threshold, firedAt: e.firedAt, resolvedAt: e.resolvedAt, untold: n.untold ?? 0, serves: app!.currentDeploymentId !== null,
      url: `${appBaseUrl()}/dashboard#apps/${e.appId}${e.ref ? `/deployments/${e.ref}` : ''}`, recipientEmail: is!.email,
    });
    const r = await mail.send({ to: is!.email, ...m, category: 'app-alert', idempotencyKey: `app-alert/${e.id}/${step}/${id}`, provider: n.via?.[id] });
    // It may have gone out: only the provider that has it can tell, by the key, so no other one is ever asked.
    if (r.sent) n = { ...n, sent: [...n.sent!, id] };
    else if (r.unclear && r.provider && r.provider !== n.via?.[id]) n = { ...n, via: { ...n.via, [id]: r.provider } };
    else continue;
    if (!await note(e, 'email', step, n)) return;
  }
}

const hookSteps = (e: Event): Step[] => (e.resolvedAt ? ['fired', 'resolved'] : ['fired']);
/** Every alert goes to the webhooks that take them, and its end to those that had it. */
async function toWebhooks(e: Event, app: AppRow | null, now: Date): Promise<null> {
  for (const step of hookSteps(e)) {
    let n = e.notices.webhook?.[step];
    if (done(n)) continue;
    const event = `app.alert_${step}` as const, heard = e.notices.webhook?.fired?.to ?? [];
    if (!n) {
      const skip = step === 'fired' ? moot(e, 'webhook', step, app) : !heard.length ? 'untold' : null;
      const to = skip ? [] : (await subscribersOf(e.orgId, event)).filter((id) => step === 'fired' || heard.includes(id));
      n = { at: now.toISOString(), ...(to.length ? { to, sent: [] } : { skipped: skip ?? 'nobody' }) };
      if (!await note(e, 'webhook', step, n)) return null;
      if (!to.length) continue;
    }
    // From here it is theirs, whatever becomes of the alert: one that has it already is not given it again.
    const sent = await deliverOnce(n.to!, e.orgId, event, {
      app_id: e.appId, app_name: app && (app.name ?? app.slug), alert_id: e.id, kind: e.kind, ref: e.ref, value: e.value, limit: e.threshold, detail: e.detail,
      fired_at: e.firedAt, resolved_at: step === 'resolved' ? e.resolvedAt : null, resolution: step === 'resolved' ? e.resolution : null,
    }, `${e.id}/${step}`, step === 'fired' ? e.firedAt : e.resolvedAt!);
    if (!await note(e, 'webhook', step, { ...n, to: sent, sent, ...(!sent.length && { skipped: 'nobody' }) })) return null;
  }
  return null;
}

/** Both ends of a deploy that failed are not worth a mail: whoever fixed it knows. */
const mailSteps = (e: Event): Step[] => (e.resolution === 'recovered' && !e.ref ? ['fired', 'resolved'] : ['fired']);

/** Mail what is due of one event. When to look at it again, or null for never. */
async function mailOf(e: Event, app: AppRow | null, now: Date): Promise<Date | null> {
  for (const step of mailSteps(e)) {
    if (done(e.notices.email?.[step])) continue;
    const later = await laterThan(e), told = e.notices.email?.fired?.sent?.length;
    const skip = moot(e, 'email', step, app) ?? (step === 'fired' ? later.open && 'newer' : !told ? 'untold' : later.told && 'newer');
    if (skip) { await note(e, 'email', step, { ...e.notices.email?.[step], at: now.toISOString(), skipped: skip }); continue; }
    // It went down again: that is what there is to say, once its mail has gone.
    if (step === 'resolved' && later.open) return new Date(now.getTime() + MIN);
    if (!e.notices.email?.[step]) {
      const taken = await take(e, step, await contacts(e.orgId, step === 'resolved' ? e.notices.email!.fired!.sent : undefined), now);
      if (taken instanceof Date) return taken;
      if (taken.skipped) continue;
    }
    await sendAll(e, step);
    // Waits as long as it has tried, a minute at least and an hour at most.
    if (!done(e.notices.email?.[step])) return new Date(now.getTime() + Math.min(60 * MIN, Math.max(MIN, now.getTime() - Date.parse(e.notices.email![step]!.at))));
  }
  return null;
}

/** One row that is due, held by nobody else. A kind this version does not know is left to the newer one that wrote it, until it is too late for that one too. */
async function claim(now: Date): Promise<Event | undefined> {
  const [row] = await db.update(E).set({ leaseUntil: sql`date_trunc('milliseconds', now()) + ${NOTIFY.leaseMs} * interval '1 millisecond'` })
    .where(sql`${E.id} = (SELECT id FROM ${E} WHERE (${inArray(E.kind, ALERT_KINDS)} OR coalesce(resolved_at, fired_at) < ${new Date(now.getTime() - NOTIFY.giveUpMs).toISOString()}::timestamptz)
      AND notify_at <= ${now.toISOString()}::timestamptz AND (lease_until IS NULL OR lease_until < now()) ORDER BY notify_at LIMIT 1 FOR UPDATE SKIP LOCKED)`)
    .returning();
  return row;
}

/** Tell what is still to be told of one event. When to look at it again, or null for never. */
async function tell(e: Event, now: Date): Promise<Date | null> {
  // By this row alone: whatever keeps it from being told, it is not tried for ever.
  if (now.getTime() - (e.resolvedAt ?? e.firedAt).getTime() > NOTIFY.giveUpMs) {
    for (const [channel, steps] of [['webhook', hookSteps(e)], ['email', mailSteps(e)]] as const) for (const step of steps) {
      const n = e.notices[channel]?.[step];
      if (!done(n)) await note(e, channel, step, { ...n, at: now.toISOString(), skipped: 'late' });
    }
    return null;
  }
  // Neither channel waits for the other, or fails with it.
  const app = (await askAgain(e))?.app ?? null;
  const due = [await toWebhooks(e, app, now).catch(again(e, now)), await mailOf(e, app, now).catch(again(e, now))].filter((d) => d !== null);
  return due.length ? new Date(Math.min(...due.map(Number))) : null;
}
const again = (e: Event, now: Date) => (err: any) => { console.warn(`[apps] telling of ${e.id}: ${err?.message ?? err}`); return new Date(now.getTime() + MIN); };

async function tellOne(now: Date): Promise<boolean> {
  const e = await claim(now);
  if (!e) return false;
  const next = await tell(e, now).catch(again(e, now));
  // It ended while it was told of: then there is that to tell too.
  await db.update(E).set({ leaseUntil: null, notifyAt: e.resolvedAt ? next : sql`CASE WHEN ${E.resolvedAt} IS NOT NULL THEN ${now.toISOString()}::timestamptz ELSE ${next?.toISOString() ?? null}::timestamptz END` })
    .where(and(eq(E.id, e.id), eq(E.leaseUntil, e.leaseUntil!)));
  return true;
}

let passing: Promise<void> | null = null;
/** Tell what is due. Asked for while one runs, it is that one. */
export const notifyPass = (now = new Date()): Promise<void> => (passing ??= (async () => {
  let left = NOTIFY.atOnce;
  await Promise.all(Array.from({ length: NOTIFY.lanes }, async () => { while (left-- > 0 && await tellOne(now)); }));
})().finally(() => { passing = null; }));

/** Whether a webhook of the organization would get an alert now. */
export const canCall = (orgId: string): Promise<boolean> => webhookSubscribed(orgId, 'app.alert_fired');

/** An app is deleted: a webhook that was to hear of an alert, and has not been given its end, is given that yet. The rest goes with the app; those go as old ones do (apps/alerts.ts). */
export async function endAlerts(appId: string): Promise<void> {
  const now = new Date(), end = sql`${E.notices} #> '{webhook,resolved}'`;
  const some = (of: ReturnType<typeof sql>) => sql`jsonb_array_length(coalesce(${of}, '[]'::jsonb)) > 0`;
  // Chosen but not handed over (`to` without `sent`) is not given.
  const owed = sql`${some(sql`${E.notices} #> '{webhook,fired,to}'`)} AND ${end} -> 'skipped' IS NULL AND NOT ${some(sql`${end} -> 'sent'`)}`;
  await db.update(E).set({ resolvedAt: sql`coalesce(${E.resolvedAt}, ${now.toISOString()}::timestamptz)`, resolution: sql`coalesce(${E.resolution}, 'deleted')`, notifyAt: now }).where(and(eq(E.appId, appId), owed));
  await db.delete(E).where(and(eq(E.appId, appId), sql`NOT (${owed})`));
}

/** What was told of an alert, and to how many. Never to whom. */
export const told = (e: Pick<Event, 'notices'>) => Object.entries(e.notices).flatMap(([channel, steps]) =>
  Object.entries(steps ?? {}).map(([step, n]) => ({ channel, of: step, at: n.at, to: n.to?.length ?? 0, sent: n.sent?.length ?? 0, skipped: n.skipped ?? null })));
