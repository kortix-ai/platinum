// Telling people that an alert fired, or is over (apps/alerts.ts writes those).
//
// What is owed is the event's own row: written with the alert, so neither is
// lost without the other. notify_at says when to look at it, and it is done with
// once that is null. A lane takes one row at a time under a lease, so two
// control planes never send for the same row, and one that dies leaves the rest
// to the next.
//
// At least once: whoever dies between a send and writing it down sends that mail
// again. It carries the same key, which a provider that knows keys drops.
//
// An alert that ended, was switched off, or whose app is gone before its mail
// went out is not mailed: old news helps nobody. And nobody is told an app is up
// again who was not told it was down.
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { bauthMember, bauthUser } from '../auth/schema';
import { appBaseUrl, emailEnabled, sendEmail } from '../email/client';
import { renderAppAlertEmail } from '../email/templates/appAlert';
import { ruleOf } from './alertRules';
import { asItIs } from './deploys';
import { appAlertEvents, type AppAlertNotice } from './schema';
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
  /** After this long it is not tried any more. */
  giveUpMs: DAY,
};
let mail = { enabled: emailEnabled, send: sendEmail };
export function __setMailForTests(m: typeof mail | null): void { mail = m ?? { enabled: emailEnabled, send: sendEmail }; }
export const canMail = (): boolean => mail.enabled();

type Event = typeof appAlertEvents.$inferSelect;
type Step = 'fired' | 'resolved';
const done = (n?: AppAlertNotice) => !!n && (!!n.skipped || n.to!.every((id) => n.sent!.includes(id)));
const E = appAlertEvents;

/** The owners and admins, owners first: only they can change what the app does. */
const contacts = (orgId: string, ids?: string[]) => db.select({ id: bauthUser.id, email: bauthUser.email }).from(bauthMember)
  .innerJoin(bauthUser, eq(bauthUser.id, bauthMember.userId))
  .where(and(eq(bauthMember.organizationId, orgId), inArray(bauthMember.role, ['owner', 'admin']), isNotNull(bauthUser.email), ids && inArray(bauthUser.id, ids)))
  .orderBy(desc(bauthMember.role), bauthUser.id).limit(NOTIFY.mailsADay);

/** Written only by who holds the row. False: the lease ran out, and somebody else may have it. */
async function note(e: Event, step: Step, n: AppAlertNotice, on: Pick<typeof db, 'update'> = db, more = {}): Promise<boolean> {
  const notices = { ...e.notices, email: { ...e.notices.email, [step]: n } };
  const [row] = await on.update(E).set({ notices, ...more }).where(and(eq(E.id, e.id), eq(E.leaseUntil, e.leaseUntil!))).returning({ id: E.id });
  if (row) e.notices = notices;
  return !!row;
}

/** Why this step is not to be mailed (any more), if it is not. */
function moot(e: Event, step: Step, app: AppRow | null, now: Date): string | null {
  const rule = app && ruleOf(app.alerts, e.kind);
  if (!app) return 'deleted';
  if (!rule!.on || !rule!.email) return 'off';
  if (app.stoppedAt) return 'stopped';
  if (step === 'fired' && e.resolvedAt) return 'over';
  if (now.getTime() - (step === 'fired' ? e.firedAt : e.resolvedAt!).getTime() > NOTIFY.giveUpMs) return 'late';
  return mail.enabled() ? null : 'no_mail';
}

/** The later alerts of the same app and kind. */
async function laterThan(e: Event) {
  const later = await db.select({ over: E.resolvedAt, notices: E.notices }).from(E)
    .where(and(eq(E.appId, e.appId), eq(E.kind, e.kind), gt(E.firedAt, e.firedAt))).orderBy(desc(E.firedAt)).limit(50);
  return { told: later.some((x) => x.notices.email?.fired?.sent?.length), open: later.some((x) => !x.over) };
}

/**
 * Take the mails of one step from both limits, or say when to ask again. Counted
 * and taken under one lock per organization, so two alerts that fire together
 * cannot both take what is left.
 */
const take = (e: Event, step: Step, now: Date): Promise<AppAlertNotice | Date> => db.transaction(async (tx) => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`app-alert-mail:${e.orgId}`}))`);
  const since = new Date(now.getTime() - DAY);
  const [used] = await tx.select({
    mails: sql<number>`coalesce(sum(${E.mails}), 0)::int`,
    last: sql<string | null>`max(${E.mailedAt}) FILTER (WHERE ${E.appId} = ${e.appId} AND ${E.kind} = ${e.kind})`,
  }).from(E).where(and(eq(E.orgId, e.orgId), gt(E.mailedAt, since)));
  const free = used!.last ? new Date(new Date(used!.last).getTime() + NOTIFY.mailGapMs) : now;
  if (free > now) return free;
  const people = (await contacts(e.orgId, step === 'resolved' ? e.notices.email!.fired!.sent : undefined)).map((p) => p.id);
  if (used!.mails + people.length > NOTIFY.mailsADay) return new Date(now.getTime() + NOTIFY.mailGapMs);
  // How many like it nobody was told of. Kept, so that a mail sent twice reads the same.
  const [untold] = step === 'resolved' ? [] : await tx.select({ n: sql<number>`count(*)::int` }).from(E)
    .where(and(eq(E.appId, e.appId), eq(E.kind, e.kind), lt(E.firedAt, e.firedAt), gt(E.firedAt, since), eq(E.mails, 0)));
  const n: AppAlertNotice = people.length ? { at: now.toISOString(), to: people, sent: [], ...(untold?.n && { untold: untold.n }) } : { at: now.toISOString(), skipped: 'nobody' };
  await note(e, step, n, tx, people.length ? { mailedAt: now, mails: sql`${E.mails} + ${people.length}` } : {});
  return n;
});

async function sendAll(e: Event, step: Step, app: AppRow, stopAt: number): Promise<void> {
  let n = e.notices.email![step]!;
  for (const p of await contacts(e.orgId, n.to!.filter((id) => !n.sent!.includes(id)))) {
    if (Date.now() > stopAt) return; // a slow provider: the rest after another claim
    const m = renderAppAlertEmail({
      kind: e.kind, step, app: app.name ?? app.slug, detail: e.detail, firedAt: e.firedAt, resolvedAt: e.resolvedAt, untold: n.untold ?? 0,
      url: `${appBaseUrl()}/dashboard#apps/${app.id}${e.ref ? `/deployments/${e.ref}` : ''}`, recipientEmail: p.email,
    });
    const r = await mail.send({ to: p.email, ...m, category: 'app-alert', idempotencyKey: `app-alert/${e.id}/${step}/${p.id}` });
    if (!r.sent) continue;
    n = { ...n, sent: [...n.sent!, p.id] };
    if (!await note(e, step, n)) return;
  }
  // Who is no owner or admin any more, since the mail was taken, is not waited for.
  const still = new Set((await contacts(e.orgId, n.to)).map((p) => p.id));
  if (n.to!.some((id) => !still.has(id) && !n.sent!.includes(id))) await note(e, step, { ...n, to: n.to!.filter((id) => still.has(id) || n.sent!.includes(id)) });
}

/** Mail what is due of one event. When to look at it again, or null for never. */
async function mailOf(e: Event, app: AppRow | null, now: Date, stopAt: number): Promise<Date | null> {
  // Both ends of a deploy that failed are not worth a mail: whoever fixed it knows.
  const steps: Step[] = e.resolution === 'recovered' && !e.ref ? ['fired', 'resolved'] : ['fired'];
  for (const step of steps) {
    if (done(e.notices.email?.[step])) continue;
    const later = await laterThan(e), told = e.notices.email?.fired?.sent?.length;
    const skip = moot(e, step, app, now) ?? (step === 'fired' ? later.open && 'newer' : !told ? 'untold' : later.told && 'newer');
    if (skip) { await note(e, step, { ...e.notices.email?.[step], at: now.toISOString(), skipped: skip }); continue; }
    // It went down again: that is what there is to say, once its mail has gone.
    if (step === 'resolved' && later.open) return new Date(now.getTime() + MIN);
    if (!e.notices.email?.[step]) {
      const taken = await take(e, step, now);
      if (taken instanceof Date) return taken;
      if (taken.skipped) continue;
    }
    await sendAll(e, step, app!, stopAt);
    // Waits as long as it has tried, a minute at least and an hour at most.
    if (!done(e.notices.email?.[step])) return new Date(now.getTime() + Math.min(60 * MIN, Math.max(MIN, now.getTime() - Date.parse(e.notices.email![step]!.at))));
  }
  return null;
}

/** One row that is due, held by nobody else. */
async function claim(now: Date): Promise<Event | undefined> {
  const [row] = await db.update(E).set({ leaseUntil: new Date(Date.now() + NOTIFY.leaseMs) })
    .where(sql`${E.id} = (SELECT id FROM ${E} WHERE notify_at <= ${now.toISOString()}::timestamptz AND (lease_until IS NULL OR lease_until < now()) ORDER BY notify_at LIMIT 1 FOR UPDATE SKIP LOCKED)`)
    .returning();
  return row;
}

async function tellOne(now: Date): Promise<boolean> {
  const e = await claim(now);
  if (!e) return false;
  let next: Date | null = new Date(now.getTime() + MIN);
  try {
    next = await mailOf(e, await asItIs(e.appId), now, e.leaseUntil!.getTime() - 30_000);
  } catch (err: any) {
    console.warn(`[apps] telling of ${e.id}: ${err?.message ?? err}`);
  }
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

/** What was told of an alert, and to how many. Never to whom. */
export const told = (e: Pick<Event, 'notices'>) => Object.entries(e.notices).flatMap(([channel, steps]) =>
  Object.entries(steps ?? {}).map(([step, n]) => ({ channel, of: step, at: n.at, to: n.to?.length ?? 0, sent: n.sent?.length ?? 0, skipped: n.skipped ?? null })));
