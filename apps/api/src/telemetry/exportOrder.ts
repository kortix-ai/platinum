// Which targets there are, whether something may be sent to one, and when what waits for it is let go of: all that follows
// from the lists of targets that control planes send (logExport.ts), in whatever order those arrive. Nothing here does
// anything: it says what is to be done, and logExport.ts deletes, empties and switches off nothing on the word of a list
// but what is said here.
//
// A list says when the database was read, by the database's own count. One that is older than the last is late, or the
// database was put back to an earlier day, and nothing in it tells which. So what an older list says is never enough:
//
//   deleted   only by a list that is newer than each that had the target. An older one that lacks it pauses it: nothing is
//             sent, and its lines wait. After a day they are given up, and counted, also if no list comes by then (lost). After
//             another day the next list that lacks it deletes it, but not the one that finds its lines still there.
//   sent to   only where a control plane said the target is, and it read that after the last list that lacked the target,
//             or had it otherwise. Whoever reads it now sees a target that is deleted as deleted, however old the list was
//             that named it. So a late list can make the process ask, and no more.
//   off       only by a list that is not older than the newest that had the target, or once a control plane that looked says
//             so: then what waits is given up. While an older one says it nothing is sent, and its lines wait: it may be of
//             before a change that switched it on. The same of a target that nothing is known of here though its lines wait.
//   on again  by a change, and else only by a control plane that looked. No list says it, not even a newer one: that a target
//             is off is read apart from the list, a moment later, so of two lists the older can know it and the newer not.
//   changed   only by a list that is not older than the newest that had it, or once a control plane that looked says that it
//             is there as an older one has it. Till then a target that fails goes on failing since when it did.
//
// For the second there are tickets: each answer to a list carries the newest, an address comes back with the ticket of the
// answer that asked for it, and one that was asked for too early is not taken.
import { EXPORT_LIST_MS, EXPORT_TARGET } from './limits';

/** When the database was read, by its own count: of two, the one with the larger first number is newer, or of the same first the larger second. */
export type ReadAt = [number, number];
/** `version`: what goes where, as it is sealed. `change`: another one after each change its owner makes, and only then. */
export type Listed = { id: string; rev: number; version: string; change: string; off: string | null };
export type Known = {
  /** For people: nothing here goes by it. */
  rev: number;
  version: string; change: string;
  /** The change that how it does is of. Another one than `change` while only an older list has that. */
  begun: string;
  /** The newest list that had it. */
  seen: ReadAt;
  /** Whether the last one has it. */
  listed: boolean;
  /** A list said that it is off as it is now, and nobody who looked since says that it is not. */
  off: boolean;
  /** Since when it is paused. 0: it is not. */
  paused: number;
  /** Its address is known, and what came with a ticket below `from` is not it. */
  known: boolean; from: number;
};
/** `read`: of the list that is gone by. `heardAt`: when it came; before the first, `heard` is false and it is when the process began. */
export type Order = { read: ReadAt; heardAt: number; heard: boolean; ticket: number; targets: ReadonlyMap<string, Known> };
export type Deeds = {
  /** Deleted: what waits for these goes too. */
  gone: string[];
  /** Where these are is not known any more. */
  forget: string[];
  /** Changed: how they did before is of no matter, also that they were off. This lets go of nothing. */
  anew: string[];
  /** Switched off: what waits for these is given up, and nothing more is taken. */
  off: string[];
};

/** Paused for so long that what waits for it is given up, and nothing more is taken. By the clock: there may be no list for days. */
export const lost = (k: Known, now: number): boolean => !!k.paused && now - k.paused > EXPORT_TARGET.ms;
/** Changed, by an older list, and nobody who looked has said so yet. */
export const unsure = (k: Known): boolean => k.begun !== k.change;
export const older = (a: ReadAt, b: ReadAt): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
export const nothing = (now: number): Order => ({ read: [0, 0], heardAt: now, heard: false, ticket: 0, targets: new Map() });

/**
 * Goes by a list. `waits`: whether lines wait for a target, or were given up just now and nobody was told how many yet.
 * null: it does not, as this one is older than the last, and that was heard not long ago.
 */
export function takeList(o: Order, list: { read: ReadAt; targets: readonly Listed[] }, now: number, waits: (id: string) => boolean = () => false): { order: Order; deeds: Deeds } | null {
  const back = older(list.read, o.read);
  // Several control planes send theirs, and the last word is the newest. Only when there is no other it is that or nothing.
  if (back && now - o.heardAt <= EXPORT_LIST_MS) return null;
  const targets = new Map<string, Known>(), ticket = o.ticket + 1, deeds: Deeds = { gone: [], forget: [], anew: [], off: [] };
  for (const { id, rev, version, change, off: since } of list.targets) {
    // Older than one that had it, this is no news of it. What it says is gone by where that lets go of nothing.
    const was = o.targets.get(id), news = !was || !older(list.read, was.seen), off = since !== null || (!!was?.off && was.change === change);
    if (since !== null && (was ? news : !waits(id))) deeds.off.push(id);
    if (!was) { targets.set(id, { rev, version, change, begun: change, seen: list.read, listed: true, off, paused: 0, known: false, from: ticket }); continue; }
    // That it is off is heard for the first time: somebody has to look.
    const forget = back || was.version !== version || was.change !== change || (off && !was.off);
    if (forget) deeds.forget.push(id);
    const anew = news && was.begun !== change;
    if (anew) deeds.anew.push(id);
    // It is there again if this is news, and else only once somebody has looked (takeAddresses). Either way nothing is sent
    // before that, as its address was forgotten when it was paused.
    targets.set(id, { rev, version, change, begun: anew ? change : was.begun, seen: news ? list.read : was.seen, listed: true, off, paused: news ? 0 : was.paused, known: was.known && !forget, from: forget ? ticket : was.from });
  }
  for (const [id, was] of o.targets) if (!targets.has(id)) {
    if (older(was.seen, list.read) || (was.paused && now - was.paused > 2 * EXPORT_TARGET.ms && !waits(id))) { deeds.gone.push(id); continue; }
    if (was.known) deeds.forget.push(id);
    targets.set(id, { ...was, listed: false, paused: was.paused || now, known: false, from: ticket });
  }
  return { order: { read: list.read, heardAt: now, heard: true, ticket, targets }, deeds };
}

/** Those whose address is to be asked for, with the ticket of this moment. */
export const lacks = (o: Order): string[] => [...o.targets].filter(([, k]) => k.listed && !k.known).map(([id]) => id);

/** Addresses came, that were asked for with `ticket`, and whether each target was off then. Answers those that are to be gone by, and of them which are changed, and then which are off (Deeds). */
export function takeAddresses(o: Order, ticket: number, looked: Record<string, Pick<Listed, 'version' | 'off'>>): { order: Order; took: string[] } & Pick<Deeds, 'anew' | 'off'> {
  const targets = new Map(o.targets), took: string[] = [], anew: string[] = [], off: string[] = [];
  for (const [id, now] of Object.entries(looked)) {
    const k = targets.get(id);
    if (!k?.listed || k.version !== now.version || ticket < k.from) continue;
    // Two that looked can come in any order too: what one of them saw to be off stays so, until it is changed.
    const ends = now.off !== null || (k.known && k.off);
    targets.set(id, { ...k, begun: k.change, known: true, paused: 0, off: ends });
    took.push(id);
    if (unsure(k)) anew.push(id);
    if (now.off !== null) off.push(id);
  }
  return { order: { ...o, targets }, took, anew, off };
}

/** Whether something may be sent now to a target, as it was at `version`. `test`: a test line, which also one that is off gets. */
export function maySend(o: Order, id: string, version: string, now: number, test = false): boolean {
  const k = o.targets.get(id);
  return o.heard && now - o.heardAt <= EXPORT_LIST_MS && !!k && k.listed && k.known && k.version === version && (test || !k.off);
}
