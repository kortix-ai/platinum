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
import { and, eq, gt, inArray, isNull, lt, ne, not, or, sql } from 'drizzle-orm';
import { appsDomain } from '../appDomain';
import { capabilityLost } from '../capabilityLoss';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { hosts } from '../db/schema';
import { decryptWithAad, encryptWithAad, sealedUnder } from '../secrets';
import { LOG_TARGETS, LOG_TARGET_SECRETS, LOG_TARGET_TEST, type TargetAnswer, type TargetList, type TargetSecrets, type TargetState, type To, type Tried } from '../telemetry/logExport';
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
/** Every target of every organization, whatever region its apps are in: a box has lines only of those that run in its own. */
export async function targetList(): Promise<TargetList> {
  const rows = await dbGlobal.select({ id: appLogTargets.id, org: appLogTargets.orgId, app: appLogTargets.appId, format: appLogTargets.format, rev: appLogTargets.rev })
    .from(appLogTargets).orderBy(appLogTargets.id);
  const [off, named, ips] = await Promise.all([
    db.select({ id: appLogTargetState.targetId, rev: appLogTargetState.rev }).from(appLogTargetState).where(eq(appLogTargetState.status, 'off')),
    // One that was just deleted still has lines that wait.
    rows.length ? dbGlobal.select({ id: apps.id, slug: apps.slug }).from(apps).where(and(
      inArray(apps.orgId, [...new Set(rows.map((r) => r.org))]), or(isNull(apps.deletedAt), gt(apps.deletedAt, new Date(Date.now() - DAY_MS))))) : [],
    ourAddresses(),
  ]);
  const isOff = new Set(off.map((o) => `${o.id}:${o.rev}`));
  return { targets: rows.map((r) => ({ ...r, off: isOff.has(`${r.id}:${r.rev}`) })), names: Object.fromEntries(named.map((a) => [a.id, a.slug])), ours: ips };
}
async function secretsOf(ids: string[]): Promise<TargetSecrets> {
  const rows = await dbGlobal.select({ id: appLogTargets.id, orgId: appLogTargets.orgId, rev: appLogTargets.rev, secretEnc: appLogTargets.secretEnc }).from(appLogTargets).where(inArray(appLogTargets.id, ids));
  return Object.fromEntries(rows.map((r) => [r.id, { rev: r.rev, to: openTo(r) }]));
}
/** Targets whose addresses and headers go at once: each is under 30 KB, and the route takes 1 MiB. */
const SECRETS = 30;

/** Sends one line to a target now, from this box. Throws where the process does not answer, or has not heard which addresses are ours. */
export const tryTarget = (t: TargetRow, to = openTo(t)): Promise<Tried> =>
  toProcess<Tried>(LOG_TARGET_TEST, { id: t.id, org: t.orgId, app: t.appId, format: t.format, rev: t.rev, off: false, to }, EXPORT_REQUEST_MS + 2_000);

export type Say = <T>(route: string, what: object) => Promise<T>;
const say: Say = (route, what) => toProcess(route, what, FEED_EVERY_MS);

/** One round. Answers what was told, and what the process said of it. */
export async function feedTargets(to: Say = say): Promise<{ list: TargetList; answer: TargetAnswer }> {
  const list = await targetList(), answer = await to<TargetAnswer>(LOG_TARGETS, list);
  for (let i = 0; i < answer.need.length; i += SECRETS) await to(LOG_TARGET_SECRETS, await secretsOf(answer.need.slice(i, i + SECRETS)));
  return { list, answer };
}

// ── how each does ──────────────────────────────────────────────────────────────────────────────────────────────────
/** The row of a target and box is written once in WRITE_MS at most, and in ALIVE_MS at least; one that was not for GONE_MS is of a target or box that is no more. */
const WRITE_MS = 60_000, ALIVE_MS = 10 * 60_000, GONE_MS = 2 * DAY_MS;
const wrote = new Map<string, { at: number; text: string }>();
export function __forgetWrittenForTests(): void { wrote.clear(); }

export async function keepStates({ box, states }: TargetAnswer, now = Date.now()): Promise<number> {
  const texts = new Map(states.map((s) => [s.target, JSON.stringify(s)]));
  for (const id of wrote.keys()) if (!texts.has(id)) wrote.delete(id);
  const due = states.filter((s) => {
    // A box that had no line for it has nothing to say: that is every box but the one that reads.
    if (s.status === 'ok' && !s.sent_lines && !s.dropped_lines && !s.waiting_bytes) return false;
    const had = wrote.get(s.target);
    return !had || now - had.at >= (had.text === texts.get(s.target) ? ALIVE_MS : WRITE_MS);
  });
  const date = (iso: string | null) => (iso ? new Date(iso) : null);
  for (let i = 0; i < due.length; i += 1_000) {
    const part = due.slice(i, i + 1_000);
    await db.insert(appLogTargetState).values(part.map((s: TargetState) => ({
      targetId: s.target, box, orgId: s.org, rev: s.rev, status: s.status, since: new Date(s.since), httpStatus: s.http_status, error: s.error, sentAt: date(s.sent_at),
      sentLines: s.sent_lines, sentBytes: s.sent_bytes, droppedLines: s.dropped_lines, waitingBytes: s.waiting_bytes, oldestAt: date(s.oldest_at), seenAt: new Date(now),
    }))).onConflictDoUpdate({
      target: [appLogTargetState.targetId, appLogTargetState.box],
      set: Object.fromEntries(['rev', 'status', 'since', 'http_status', 'error', 'sent_at', 'sent_lines', 'sent_bytes', 'dropped_lines', 'waiting_bytes', 'oldest_at', 'seen_at'].map((c) => [camel(c), sql.raw(`excluded.${c}`)])),
    });
    for (const s of part) wrote.set(s.target, { at: now, text: texts.get(s.target)! });
  }
  return due.length;
}
const camel = (c: string) => c.replace(/_(.)/g, (_, x: string) => x.toUpperCase());

/**
 * Deletes the rows nobody writes any more. Not the one that says that a living target is off, as it is now: no box
 * tries it, so none may write of it again, and without the row it would be tried anew.
 */
export async function forgetStates(list: TargetList, now = Date.now()): Promise<number> {
  const off = list.targets.filter((t) => t.off).map((t) => `${t.id}:${t.rev}`);
  const keep = off.length ? not(and(eq(appLogTargetState.status, 'off'), inArray(sql`${appLogTargetState.targetId} || ':' || ${appLogTargetState.rev}`, off))!) : undefined;
  return (await db.delete(appLogTargetState).where(and(lt(appLogTargetState.seenAt, new Date(now - GONE_MS)), keep)).returning({ id: appLogTargetState.targetId })).length;
}

export type Standing = {
  status: 'ok' | 'failing' | 'off' | 'no_data'; since: Date | null; http_status: number | null; error: string | null;
  last_sent_at: Date | null; sent_lines: number; sent_bytes: number; dropped_lines: number; waiting_bytes: number; oldest_waiting_at: Date | null;
};
type StateRow = typeof appLogTargetState.$inferSelect;

/** How a target does, of what the boxes of this region said of it. */
export function standing(t: Pick<TargetRow, 'rev'>, said: StateRow[], now = Date.now()): Standing {
  const latest = (of: StateRow[]) => of.reduce<StateRow | undefined>((a, b) => (a && a.seenAt >= b.seenAt ? a : b), undefined);
  // What a box says of the target as it was before a change is no news of how it does now. What it counted stays true.
  const current = said.filter((s) => s.rev === t.rev);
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
