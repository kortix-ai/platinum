// Where a live view of an app's log is. Lines are followed in the order the store got them, not in that of their
// times: one that waited while the store was away comes late, and would be passed over for good.
//
// A line can also become readable after a newer one. So each look begins a while before the last one ended, and the
// cursor holds what was already seen of that while.
import { z } from 'zod';

/** How long after it got it the store may take to show a line. */
export const OVERLAP_MS = 10_000;
/** The most lines of the overlap a cursor holds. An app that prints more than that has a shorter one. */
export const SEEN_MAX = 500;
/** Further behind than this, with more to come, a view goes on from now. */
export const BEHIND_MS = 30_000;

/** A place in the log: everything before it is older. */
export type Place = [ms: number, vm: string, boot: string, pos: string, event: string];
/** A place among the lines as they arrived. */
export type Arrival = [arrived: number, ...Place];
type Seen = [arrived: number, id: bigint];
/** Every line after `from` that is not `seen` is still to come. `older`: of those that arrived up to `at`, the ones before place `p` are left to the search. */
export type Live = { from: Arrival; seen: Seen[]; older: { at: number; p: Place } | null };
type Line = { id: string; at_ms: number; arrived_ms: number; vm: string; vm_boot: string; place: string; event: string };

const startOf = (ms: number): Arrival => [ms, 0, '', '', '0', ''];
const seenOf = (l: Line): Seen => [l.arrived_ms, BigInt(l.id)];

/**
 * The view from now on, after a search that began at `now`, read `lines` and got to place `p`. What was stored by then
 * and is before `p` is no news: the search goes on from there with its own cursor, or was not asked for it.
 */
export const begin = (lines: Line[], p: Place, now: number): Live => next({ from: startOf(now - OVERLAP_MS), seen: lines.map(seenOf), older: { at: now, p } }, [], false, now);
export const fromNow = (now: number): Live => ({ from: startOf(now - OVERLAP_MS), seen: [], older: null });

const goingOn = (v: Live, from: Arrival, seen: Seen[]): Live => ({ from, seen, older: v.older && from[0] <= v.older.at ? v.older : null });
/** The view once everything up to this line is looked at, and nothing more of it is kept in mind. */
export const past = (v: Live, l: Line): Live => goingOn(v, [l.arrived_ms, l.at_ms, l.vm, l.vm_boot, l.place, l.event], v.seen.filter(([ms]) => ms >= l.arrived_ms));

/** The view once `lines`, the first of those still to come, are seen. `more`: there are others after them. */
export function next(v: Live, lines: Line[], more: boolean, now: number): Live {
  const last = lines.at(-1);
  let ms = Math.max(v.from[0], now - OVERLAP_MS);
  if (more && last) ms = Math.min(ms, Math.max(v.from[0], last.arrived_ms));
  let seen = [...v.seen, ...lines.map(seenOf)].filter(([at]) => at >= ms).sort((a, b) => a[0] - b[0]);
  if (seen.length > SEEN_MAX) {
    // Of one moment all or none: what is not in the cursor would come again.
    ms = seen[seen.length - SEEN_MAX - 1]![0] + 1;
    seen = seen.filter(([at]) => at >= ms);
    // So many at one moment that they do not fit: go on right after the last of them.
    if (last && ms > last.arrived_ms) return past(v, last);
  }
  return goingOn(v, ms > v.from[0] ? startOf(ms) : v.from, seen);
}

/** How far the clock of the server that made a cursor may be ahead of this one's. */
export const AHEAD_MS = 60_000;
const ENTRY = 10, AHEAD_MAX = 0xffff;
/** A full one of an app with names as they are has 7,000, and one with the longest a line can have fits too. */
export const LIVE_CHARS = 10_000;
const Ms = z.number().int().min(0).max(8.64e15), Text = z.string().max(256), Pos = z.string().regex(/^\d{1,20}$/);
const Head = z.tuple([z.tuple([Ms, Ms, Text, Text, Pos, Text]), z.strictObject({ at: Ms, p: z.tuple([Ms, Text, Text, Pos, Text]) }).nullable()])
  // A view has got to now at most, by the clock of the server that made it, and shows no line read after that (logs.ts arrived).
  .refine(([from, older]) => { const now = Date.now() + AHEAD_MS; return from[0] <= now && from[1] <= now && (!older || (older.at <= now && older.p[0] <= now)); });

export function sealLive(v: Live): string {
  // One too far ahead of the rest is left out: it may come again, and has the same id.
  const seen = v.seen.filter(([at]) => at - v.from[0] <= AHEAD_MAX), b = Buffer.alloc(seen.length * ENTRY);
  seen.forEach(([at, id], i) => { b.writeUInt16BE(at - v.from[0], i * ENTRY); b.writeBigUInt64BE(id, i * ENTRY + 2); });
  return `${Buffer.from(JSON.stringify([v.from, v.older])).toString('base64url')}.${b.toString('base64url')}`;
}
/** Made here, and checked like any input. It gives no rights. */
export const LiveZ = z.string().max(LIVE_CHARS).transform((s, x): Live => {
  const [head = '', tail = ''] = s.split('.'), b = Buffer.from(tail, 'base64url');
  let v: unknown;
  try { v = JSON.parse(Buffer.from(head, 'base64url').toString()); } catch { v = undefined; }
  const h = Head.safeParse(v);
  if (!h.success || b.length % ENTRY || b.length > SEEN_MAX * ENTRY) { x.addIssue({ code: 'custom', message: 'not a cursor this API gave' }); return z.NEVER; }
  const [from, older] = h.data;
  return { from, older, seen: Array.from({ length: b.length / ENTRY }, (_, i) => [from[0] + b.readUInt16BE(i * ENTRY), b.readBigUInt64BE(i * ENTRY + 2)]) };
});
