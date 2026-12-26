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

/** A place among the lines as they arrived. */
export type Arrival = [arrived: number, at: number, vm: string, boot: string, pos: string, event: string];
type Seen = [arrived: number, hash: number];
/** Every line after `from` that is not `seen` is still to come. */
export type Live = { from: Arrival; seen: Seen[] };
type Line = { id: string; at_ms: number; arrived_ms: number; vm: string; vm_boot: string; place: string; event: string };

const startOf = (ms: number): Arrival => [ms, 0, '', '', '0', ''];
/** As the store cuts it: the low half of the line's number (telemetry/queries/logs.ts). */
const hashOf = (id: string): number => Number(BigInt(id) & 0xffffffffn);
const seenOf = (l: Line): Seen => [l.arrived_ms, hashOf(l.id)];

/** The view from now on, after a search that showed `lines`. `older`: there are others before them, which a live view leaves out. */
export function begin(lines: Line[], older: boolean, now: number): Live {
  const from = older && lines.length ? lines.reduce((ms, l) => Math.min(ms, l.arrived_ms), Infinity) + 1 : 0;
  return next({ from: startOf(Math.max(from, now - OVERLAP_MS)), seen: lines.map(seenOf) }, [], false, now);
}
export const fromNow = (now: number): Live => ({ from: startOf(now - OVERLAP_MS), seen: [] });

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
    if (last && ms > last.arrived_ms) return { from: [last.arrived_ms, last.at_ms, last.vm, last.vm_boot, last.place, last.event], seen: v.seen.filter(([at]) => at >= last.arrived_ms) };
  }
  return { from: ms > v.from[0] ? startOf(ms) : v.from, seen };
}

const ENTRY = 6, AHEAD_MAX = 0xffff;
const Ms = z.number().int().min(0).max(8.64e15), Text = z.string().max(256);
const From = z.tuple([Ms, Ms, Text, Text, z.string().regex(/^\d{1,20}$/), Text]);

export function sealLive(v: Live): string {
  // One too far ahead of the rest is left out: it may come again, and has the same id.
  const seen = v.seen.filter(([at]) => at - v.from[0] <= AHEAD_MAX), b = Buffer.alloc(seen.length * ENTRY);
  seen.forEach(([at, hash], i) => { b.writeUInt16BE(at - v.from[0], i * ENTRY); b.writeUInt32BE(hash, i * ENTRY + 2); });
  return `${Buffer.from(JSON.stringify(v.from)).toString('base64url')}.${b.toString('base64url')}`;
}
/** Made here, and checked like any input. It gives no rights. */
export const LiveZ = z.string().max(8192).transform((s, x): Live => {
  const [head = '', tail = ''] = s.split('.'), b = Buffer.from(tail, 'base64url');
  let v: unknown;
  try { v = JSON.parse(Buffer.from(head, 'base64url').toString()); } catch { v = undefined; }
  const from = From.safeParse(v);
  if (!from.success || b.length % ENTRY || b.length > SEEN_MAX * ENTRY) { x.addIssue({ code: 'custom', message: 'not a cursor this API gave' }); return z.NEVER; }
  return { from: from.data, seen: Array.from({ length: b.length / ENTRY }, (_, i) => [from.data[0] + b.readUInt16BE(i * ENTRY), b.readUInt32BE(i * ENTRY + 2)]) };
});
