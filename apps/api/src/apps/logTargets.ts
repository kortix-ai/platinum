// The places organizations want the log lines of their apps sent (app_log_targets), as the telemetry process beside this
// control plane is told of them, and how each does, as that process says. telemetry/logExport.ts does the sending.
//
//   every control plane, every 5 seconds   the whole list, without addresses and headers  →  the process
//                                          ←  how each target does here, and which it lacks the address of
//                                          those addresses and headers, once              →  the process
//
// Every control plane and not only the leader: each box has a process of its own with queues of its own, and one that
// hears of no targets sends nothing. Nothing here is done where no store is configured, as no process reads logs there.
import { lookup as dnsLookup } from 'node:dns/promises';
import { type SQL, and, eq, gt, inArray, isNull, lt, ne, not, or, sql } from 'drizzle-orm';
import { appsDomain } from '../appDomain';
import { capabilityLost } from '../capabilityLoss';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { hosts } from '../db/schema';
import { decryptWithAad, encryptWithAad, sealedUnder } from '../secrets';
import { LOG_TARGETS, LOG_TARGET_SECRETS, LOG_TARGET_TEST, type ReadAt, type TargetAnswer, type TargetList, type TargetSecrets, type TargetState, type To, type Tried } from '../telemetry/logExport';
import { EXPORT_REQUEST_MS } from '../telemetry/limits';
import { FEED_EVERY_MS, toProcess } from './logFeed';
import { appLogTargetState, appLogTargets, apps } from './schema';

export type TargetRow = typeof appLogTargets.$inferSelect;
const DAY_MS = 24 * 3600_000;

// ── where a target is, at rest ─────────────────────────────────────────────────────────────────────────────────────
/** Binds a ciphertext to its row, as webhookSecret.ts does and for its reason: copied into another row it does not open. */
function aad(t: Pick<TargetRow, 'id' | 'orgId'>): Buffer {
  if (!t.id || !t.orgId) throw new Error('log target: id and org are required');
  return Buffer.concat(['pt.app_log_target.v1', 'AES-256-GCM', t.orgId, t.id].flatMap((s) => { const body = Buffer.from(s), size = Buffer.alloc(4); size.writeUInt32BE(body.length); return [size, body]; }));
}
export const sealTo = (to: To, t: Pick<TargetRow, 'id' | 'orgId'>) => encryptWithAad(JSON.stringify({ url: to.url, headers: to.headers }), aad(t));
/** Which key opens it: PT_SECRETS_KEY, the one before it, or null for neither. For scripts/rekey-log-targets.ts. */
export const sealedWith = (t: Pick<TargetRow, 'id' | 'orgId' | 'secretEnc'>) => sealedUnder(t.secretEnc, aad(t));

const unreadable = new Set<string>();
/** null: this control plane has not the key it was sealed with, or it is another row's. */
export function openTo(t: Pick<TargetRow, 'id' | 'orgId' | 'secretEnc'>): To | null {
  try { const to = JSON.parse(decryptWithAad(t.secretEnc, aad(t))) as To; unreadable.delete(t.id); return to; }
  catch {
    // It is asked for every few seconds, and said once.
    if (!unreadable.has(t.id)) capabilityLost('apps.log_target', `the address of log target ${t.id} cannot be decrypted here: its lines wait for a day, and then the oldest go. Check that this region has the same PT_SECRETS_KEY.`);
    unreadable.add(t.id);
    return null;
  }
}

// ── addresses that are ours ────────────────────────────────────────────────────────────────────────────────────────
const OURS_MS = 60_000;
let ours: { ips: string[]; until: number } | null = null;
type Lookup = (host: string) => Promise<string[]>;
const resolve: Lookup = async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address);

/**
 * The hosts of this region, and what the names of apps and sandboxes resolve to. A target is never at one of them: from
 * here such a request would come with an address of ours, and an app that is sent its own lines prints more of them.
 *
 * Throws where they are not known, so that nothing is sent then. webhookEmitter.ts has a list of hosts too, which is
 * empty when it could not be read.
 */
export async function ourAddresses(now = Date.now(), find = resolve): Promise<string[]> {
  if (ours && now < ours.until) return ours.ips;
  try {
    const own = db.select({ public: hosts.publicIp, internal: hosts.internalIp }).from(hosts).where(ne(hosts.state, 'gone'));
    // Any name under either: they are wildcards.
    const fronts = [appsDomain(), (process.env.PT_SBX_DOMAIN ?? '').trim().replace(/^\.+|\.+$/g, '')].filter(Boolean)
      .map((d) => find(`log-target.${d}`).catch((e: any) => { if (e?.code === 'ENOTFOUND' || e?.code === 'ENODATA') return [] as string[]; throw e; }));
    const [rows, ...named] = await Promise.all([own, ...fronts]);
    const ips = [...rows.flatMap((h) => [h.public, h.internal]), ...named.flat()];
    ours = { ips: [...new Set(ips.filter((ip): ip is string => !!ip))], until: now + OURS_MS };
  } catch (e) {
    // What was known holds until it can be read again.
    if (!ours) throw e;
    ours.until = now + FEED_EVERY_MS;
  }
  return ours.ips;
}
export function __forgetOurAddressesForTests(): void { ours = null; }

// ── what the process is told ───────────────────────────────────────────────────────────────────────────────────────
/**
 * When the database saw what a statement read, to tell two lists apart: no clock of a box does, and the one that was read
 * first can arrive last. Of a snapshot `xmin:xmax:those,that,ran` the xmax only grows. Of two with the same one, whatever
 * still ran for the later ran for the earlier too, so fewer of them is later, or the same moment.
 */
export function readAt(snapshot: string): ReadAt {
  const [, xmax, ran] = snapshot.split(':');
  return [Number(xmax), ran ? -ran.split(',').length : 0];
}
/**
 * What goes where, as one word that is another one after any change of it. `rev` alone does not say it: a database that was
 * put back to an earlier day can count to the same number again with another address. Of the sealed value, so it says
 * nothing, and is another one too once that is sealed again.
 */
const version = sql<string>`left(encode(sha256(convert_to(jsonb_build_array(${appLogTargets.rev}, ${appLogTargets.appId}, ${appLogTargets.format}, ${appLogTargets.secretEnc})::text, 'UTF8')), 'hex'), 32)`;
/** One change by its owner, and no other: the time of it does not come back, as `rev` can. Sealing it again is none. */
const change = sql<string>`${appLogTargets.rev} || '.' || (extract(epoch from ${appLogTargets.updatedAt}) * 1000000)::bigint`;
/**
 * Whether what was said of a target being off is of it as it is now: found out after its last change. `rev` alone does not
 * say it, as it can come back after a restore, and the time of a change does not. Two clocks are compared here, a box's and
 * the database's. That is safe: a target is off three days after a change at the earliest, and between an earlier finding
 * and a change after a restore is the restore.
 */
const isOff = (t: Pick<TargetRow, 'rev' | 'updatedAt'>, said: Pick<typeof appLogTargetState.$inferSelect, 'rev' | 'since'>): boolean => said.rev === t.rev && said.since >= t.updatedAt;

/** Every target of every organization, whatever region its apps are in: a box has lines only of those that run in its own. */
export async function targetList(): Promise<TargetList> {
  // One row at least, as an empty list has its moment too.
  const all = await dbGlobal.select({ snapshot: sql<string>`pg_current_snapshot()::text`, id: appLogTargets.id, org: appLogTargets.orgId, app: appLogTargets.appId, format: appLogTargets.format, rev: appLogTargets.rev, version, change, updatedAt: appLogTargets.updatedAt })
    .from(sql`(select 1) as one`).leftJoin(appLogTargets, sql`true`).orderBy(appLogTargets.id);
  const rows = all.flatMap(({ snapshot: _, ...t }) => (t.id === null ? [] : [t as Omit<TargetList['targets'][number], 'off'> & { updatedAt: Date }]));
  const [off, named, ips] = await Promise.all([
    offs(),
    // One that was just deleted still has lines that wait.
    rows.length ? dbGlobal.select({ id: apps.id, slug: apps.slug }).from(apps).where(and(
      inArray(apps.orgId, [...new Set(rows.map((r) => r.org))]), or(isNull(apps.deletedAt), gt(apps.deletedAt, new Date(Date.now() - DAY_MS))))) : [],
    ourAddresses(),
  ]);
  return { read: readAt(all[0]!.snapshot), targets: rows.map(({ updatedAt, ...r }) => ({ ...r, off: off({ ...r, updatedAt }) })), names: Object.fromEntries(named.map((a) => [a.id, a.slug])), ours: ips };
}
/** Which targets were found to be off, and when. Whether that is of one as it is now says `isOff`: so read this after the targets, never before. */
const offs = async (of?: SQL): Promise<(t: Pick<TargetRow, 'id' | 'rev' | 'updatedAt'>) => string | null> => {
  const found = new Map((await db.select({ id: appLogTargetState.targetId, rev: appLogTargetState.rev, since: appLogTargetState.since }).from(appLogTargetState).where(and(eq(appLogTargetState.box, NO_BOX), of))).map((o) => [o.id, o]));
  return (t) => { const o = found.get(t.id); return o && isOff(t, o) ? o.since.toISOString() : null; };
};
/** For whoever looks (telemetry/exportOrder.ts): as each is now, with whether it is off. */
export async function secretsOf(ids: string[]): Promise<TargetSecrets['targets']> {
  const rows = await dbGlobal.select({ id: appLogTargets.id, orgId: appLogTargets.orgId, rev: appLogTargets.rev, updatedAt: appLogTargets.updatedAt, version, change, secretEnc: appLogTargets.secretEnc }).from(appLogTargets).where(inArray(appLogTargets.id, ids));
  const off = await offs(inArray(appLogTargetState.targetId, ids));
  return Object.fromEntries(rows.map((r) => [r.id, { version: r.version, change: r.change, off: off(r), to: openTo(r) }]));
}
/** Targets whose addresses and headers go at once: each is under 30 KB, and the route takes 1 MiB. */
const SECRETS = 30;

export type Say = <T>(route: string, what: object, timeoutMs?: number) => Promise<T>;
const say: Say = (route, what, timeoutMs = FEED_EVERY_MS) => toProcess(route, what, timeoutMs);

/**
 * One round. Answers what was told, and what the process said of it. An address is read after the answer whose ticket goes
 * with it, never before: the process sends to it on the word of that (telemetry/exportOrder.ts). That of `also` is told
 * whether it was asked for or not.
 */
export async function feedTargets(to: Say = say, also: string[] = []): Promise<{ list: TargetList; answer: TargetAnswer }> {
  const list = await targetList(), answer = await to<TargetAnswer>(LOG_TARGETS, list), need = [...new Set([...also, ...answer.need])];
  for (let i = 0; i < need.length; i += SECRETS) await to(LOG_TARGET_SECRETS, { ticket: answer.ticket, targets: await secretsOf(need.slice(i, i + SECRETS)) } satisfies TargetSecrets);
  return { list, answer };
}
/**
 * Sends one line to a target now, from this box. Throws where that cannot be. The process sends it as it sends any other,
 * so only where its list says: it is told anew first, as the target may have been made or changed a second ago.
 */
export async function tryTarget(t: Pick<TargetRow, 'id' | 'rev'>, to: Say = say): Promise<Tried> {
  const now = (await feedTargets(to, [t.id])).list.targets.find((x) => x.id === t.id && x.rev === t.rev);
  if (!now) throw new Error('the target was changed');
  // A request with lines of it may be under way, and ends first.
  return to<Tried>(LOG_TARGET_TEST, { id: t.id, version: now.version }, 2 * EXPORT_REQUEST_MS + 2_000);
}
/**
 * The `rev` after a change: one more, or the seconds since the year began in which this was built, whichever is more. So a
 * database that was put back to an earlier day seldom counts to a number again that was there before with something else
 * under it, which a box may still speak of. Seldom and not never, as many changes in a row get ahead of the clock: nothing
 * that matters goes by it alone (`version`, `change`, isOff). An integer holds the seconds until 2094.
 */
export const nextRev = sql<number>`greatest(${appLogTargets.rev} + 1, extract(epoch from now() - '2026-01-01T00:00:00Z'::timestamptz)::int)`;

// ── how each does ──────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * The row of a target and box is written once in WRITE_MS at most, and in ALIVE_MS at least; one that was not for GONE_MS is
 * of a target or box that is no more. After a change it is written at once, so that its owner sees what came of it. Who
 * changes a target in a loop causes one write in FEED_EVERY_MS for each control plane beside a box that has lines for it,
 * however many changes there were, as the process hears of the last one only, and always of the same row.
 */
const WRITE_MS = 60_000, ALIVE_MS = 10 * 60_000, GONE_MS = 2 * DAY_MS;
/** That a target is off is said once for the region, in the row of no box: the boxes that found it out may be gone by now. */
export const NO_BOX = '';
/** What this process wrote, so as not to ask the database each time. Which rows may be written it says itself, as there can be several of us. */
const wrote = new Map<string, { at: number; rev: number; text: string }>();
export function __forgetWrittenForTests(): void { wrote.clear(); }

/** Answers how many rows of the box were written. */
export async function keepStates({ box, states }: TargetAnswer, now = Date.now()): Promise<number> {
  const texts = new Map(states.map((s) => [s.target, JSON.stringify(s)]));
  for (const id of wrote.keys()) if (!texts.has(id)) wrote.delete(id);
  const due = states.filter((s) => {
    // A box that had no line for it has nothing to say: that is every box but the one that reads.
    if (s.status === 'ok' && !s.sent_lines && !s.dropped_lines && !s.waiting_bytes) return false;
    const had = wrote.get(s.target);
    return !had || had.rev !== s.rev || now - had.at >= (had.text === texts.get(s.target) ? ALIVE_MS : WRITE_MS);
  });
  // What was before a change does not go over what is after it. A row that nobody spoke for since long goes, whatever it says: the database may have been put back.
  const date = (iso: string | null) => (iso ? new Date(iso) : null), off = due.filter((s) => s.status === 'off'), newer = sql`(excluded.rev > ${appLogTargetState.rev} or excluded.seen_at >= ${appLogTargetState.seenAt} + ${2 * ALIVE_MS}::int * interval '1 millisecond')`;
  for (let i = 0; i < off.length; i += 1_000) await db.insert(appLogTargetState).values(off.slice(i, i + 1_000).map((s) => ({
    targetId: s.target, box: NO_BOX, orgId: s.org, rev: s.rev, status: s.status, since: new Date(s.since), httpStatus: s.http_status, error: s.error, seenAt: new Date(now),
  }))).onConflictDoUpdate({ target: [appLogTargetState.targetId, appLogTargetState.box], set: excluded('rev', 'since', 'http_status', 'error', 'seen_at'), setWhere: newer });
  let written = 0;
  for (let i = 0; i < due.length; i += 1_000) {
    const part = due.slice(i, i + 1_000);
    const done = await db.insert(appLogTargetState).values(part.map((s: TargetState) => ({
      targetId: s.target, box, orgId: s.org, rev: s.rev, status: s.status, since: new Date(s.since), httpStatus: s.http_status, error: s.error, sentAt: date(s.sent_at),
      sentLines: s.sent_lines, sentBytes: s.sent_bytes, droppedLines: s.dropped_lines, waitingBytes: s.waiting_bytes, oldestAt: date(s.oldest_at), seenAt: new Date(now),
    }))).onConflictDoUpdate({
      target: [appLogTargetState.targetId, appLogTargetState.box],
      set: excluded('rev', 'status', 'since', 'http_status', 'error', 'sent_at', 'sent_lines', 'sent_bytes', 'dropped_lines', 'waiting_bytes', 'oldest_at', 'seen_at'),
      // Another control plane beside the same process may have been here a moment ago, or knows of a change that this one does not.
      setWhere: sql`${newer} or (excluded.rev = ${appLogTargetState.rev} and excluded.seen_at >= ${appLogTargetState.seenAt} + ${WRITE_MS}::int * interval '1 millisecond')`,
    }).returning({ id: appLogTargetState.targetId });
    const revs = new Map(part.map((s) => [s.target, s.rev]));
    for (const { id } of done) wrote.set(id, { at: now, rev: revs.get(id)!, text: texts.get(id)! });
    written += done.length;
  }
  return written;
}
/** These columns as the row has them that would have been inserted. */
const excluded = (...columns: string[]) => Object.fromEntries(columns.map((c) => [c.replace(/_(.)/g, (_, x: string) => x.toUpperCase()), sql.raw(`excluded.${c}`)]));

/** Deletes the rows nobody writes any more. Not the one of no box that says that a living target is off, as it is now: without it the target would be tried anew. */
export async function forgetStates(list: TargetList, now = Date.now()): Promise<number> {
  const off = list.targets.filter((t) => t.off).map((t) => `${t.id}:${t.rev}`);
  const keep = off.length ? not(and(eq(appLogTargetState.box, NO_BOX), inArray(sql`${appLogTargetState.targetId} || ':' || ${appLogTargetState.rev}`, off))!) : undefined;
  return (await db.delete(appLogTargetState).where(and(lt(appLogTargetState.seenAt, new Date(now - GONE_MS)), keep)).returning({ id: appLogTargetState.targetId })).length;
}

export type Standing = {
  status: 'ok' | 'failing' | 'off' | 'no_data'; since: Date | null; http_status: number | null; error: string | null;
  last_sent_at: Date | null; sent_lines: number; sent_bytes: number; dropped_lines: number; waiting_bytes: number; oldest_waiting_at: Date | null;
};
type StateRow = typeof appLogTargetState.$inferSelect;

/** How a target does, of what the boxes of this region said of it. */
export function standing(t: Pick<TargetRow, 'rev' | 'updatedAt'>, said: StateRow[], now = Date.now()): Standing {
  const latest = (of: StateRow[]) => of.reduce<StateRow | undefined>((a, b) => (a && a.seenAt >= b.seenAt ? a : b), undefined);
  // What a box says of the target as it was before a change is no news of how it does now. What it counted stays true.
  const current = said.filter((s) => (s.status === 'off' ? isOff(t, s) : s.rev === t.rev));
  const failing = latest(current.filter((s) => s.status === 'failing' && now - s.seenAt.getTime() < 2 * ALIVE_MS
    // Another box has taken over the reading since, and gets through.
    && !current.some((o) => o.status === 'ok' && o.sentAt && o.sentAt > s.since)));
  const s = latest(current.filter((x) => x.status === 'off')) ?? failing ?? latest(current.filter((x) => x.status === 'ok'));
  const sum = (of: 'sentLines' | 'sentBytes' | 'droppedLines' | 'waitingBytes') => said.reduce((n, x) => n + x[of], 0);
  const time = (of: 'sentAt' | 'oldestAt', pick: (...ms: number[]) => number) => { const all = said.flatMap((x) => x[of]?.getTime() ?? []); return all.length ? new Date(pick(...all)) : null; };
  return {
    status: s?.status ?? 'no_data', since: s?.since ?? null, http_status: s?.httpStatus ?? null, error: s?.error ?? null,
    last_sent_at: time('sentAt', Math.max), sent_lines: sum('sentLines'), sent_bytes: sum('sentBytes'), dropped_lines: sum('droppedLines'),
    waiting_bytes: sum('waitingBytes'), oldest_waiting_at: time('oldestAt', Math.min),
  };
}
export async function standings(targets: TargetRow[]): Promise<Map<string, Standing>> {
  const said = targets.length ? await db.select().from(appLogTargetState).where(inArray(appLogTargetState.targetId, targets.map((t) => t.id))) : [];
  return new Map(targets.map((t) => [t.id, standing(t, said.filter((s) => s.targetId === t.id))]));
}

const FORGET_EVERY_MS = 3600_000;
/** Is there a telemetry process here that reads the logs of apps, and could send them on? */
export const logTargetsOn = (): boolean => !!process.env.PT_TELEMETRY_WRITE_URL;
export function startLogTargets(isLeader: () => boolean): void {
  if (!logTargetsOn()) return;
  let feeding = false, said = '', forgotAt = 0;
  const round = async () => {
    const { list, answer } = await feedTargets();
    await keepStates(answer);
    if (!isLeader() || Date.now() - forgotAt < FORGET_EVERY_MS) return;
    await forgetStates(list);
    forgotAt = Date.now();
  };
  setInterval(() => {
    if (feeding) return;
    feeding = true;
    void round().then(() => { said = ''; }, (e) => {
      // The process restarts, or a database is away: lines wait in their queues. Once for each fault.
      const why = `${e?.message ?? e}`.slice(0, 200);
      if (why !== said) console.warn(`[apps] log targets: ${said = why}`);
    }).finally(() => { feeding = false; });
  }, FEED_EVERY_MS).unref();
}
