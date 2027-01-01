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
//   off       by whatever says so of the change that is known here, for good: also by a list that is too old to be gone by, as
//             that a target is off is read apart from the list and a moment later. Then what waits is given up. Nothing but
//             another change of its owner ends it. Of a change that only an older list has, or of a target that nothing is
//             known of here though its lines wait, it says that nothing is sent, and the lines wait: another list may have a
//             change after it.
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
  /** The change that how it does is of. Another one than `change` while only an older list has that, and none while nothing is sure. */
  begun: string;
  /** The newest list that had it. */
  seen: ReadAt;
  /** Whether the last one has it. */
  listed: boolean;
  /** Which changes were said to be off, of `change` and `begun`, and since when. */
  off: Readonly<Record<string, string>>;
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
  /** Switched off, and since when: what waits for these is given up, and nothing more is taken. */
  off: Record<string, string>;
};

/** Paused for so long that what waits for it is given up, and nothing more is taken. By the clock: there may be no list for days. */
export const lost = (k: Known, now: number): boolean => !!k.paused && now - k.paused > EXPORT_TARGET.ms;
/** Changed, by an older list, and nobody who looked has said so yet. */
export const unsure = (k: Known): boolean => k.begun !== k.change;
export const older = (a: ReadAt, b: ReadAt): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
export const nothing = (now: number): Order => ({ read: [0, 0], heardAt: now, heard: false, ticket: 0, targets: new Map() });

/** Remembers which of the changes that are known here are said to be off. */
function hear(o: Order, said: readonly Pick<Listed, 'id' | 'change' | 'off'>[]): Order {
  const targets = new Map(o.targets);
  for (const { id, change, off } of said) {
    const k = targets.get(id);
    if (off !== null && k && (change === k.change || change === k.begun)) targets.set(id, { ...k, off: { [change]: off, ...k.off } });
  }
  return { ...o, targets };
}
/** Those that are off now, and were not before. */
function ended(before: Order, o: Order): Deeds['off'] {
  const off: Deeds['off'] = {};
  for (const [id, k] of o.targets) { const since = k.off[k.begun], was = before.targets.get(id); if (since && !(was?.begun === k.begun && was.off[k.begun])) off[id] = since; }
  return off;
}

/**
 * Takes a list. `waits`: whether lines wait for a target, or were given up and nobody was told how many yet. `went`: whether
 * it is gone by. It is not when it is older than the last, and that was heard not long ago: then it says no more than what is off.
 */
export function takeList(o: Order, list: { read: ReadAt; targets: readonly Listed[] }, now: number, waits: (id: string) => boolean = () => false): { order: Order; went: boolean; deeds: Deeds } {
  const back = older(list.read, o.read);
  // Several control planes send theirs, and the last word is the newest. Only when there is no other it is that or nothing.
  const heard = hear(o, list.targets), targets = new Map<string, Known>(), ticket = o.ticket + 1, deeds: Deeds = { gone: [], forget: [], anew: [], off: {} };
  if (back && now - o.heardAt <= EXPORT_LIST_MS) return { order: heard, went: false, deeds: { ...deeds, off: ended(o, heard) } };
  for (const { id, rev, version, change, off: since } of list.targets) {
    // Older than one that had it, this is no news of it. What it says is gone by where that lets go of nothing.
    const was = heard.targets.get(id), news = !was || !older(list.read, was.seen), says: Known['off'] = since === null ? {} : { [change]: since };
    if (!was) { targets.set(id, { rev, version, change, begun: since !== null && waits(id) ? '' : change, seen: list.read, listed: true, off: says, paused: 0, known: false, from: ticket }); continue; }
    const forget = back || was.version !== version || was.change !== change;
    if (forget) deeds.forget.push(id);
    const anew = news && was.begun !== change, begun = anew ? change : was.begun;
    if (anew) deeds.anew.push(id);
    const off = Object.fromEntries(Object.entries({ ...says, ...was.off }).filter(([of]) => of === change || of === begun));
    // It is there again if this is news, and else only once somebody has looked (takeAddresses). Either way nothing is sent
    // before that, as its address was forgotten when it was paused.
    targets.set(id, { rev, version, change, begun, seen: news ? list.read : was.seen, listed: true, off, paused: news ? 0 : was.paused, known: was.known && !forget, from: forget ? ticket : was.from });
  }
  for (const [id, was] of heard.targets) if (!targets.has(id)) {
    if (older(was.seen, list.read) || (was.paused && now - was.paused > 2 * EXPORT_TARGET.ms && !waits(id))) { deeds.gone.push(id); continue; }
    if (was.known) deeds.forget.push(id);
    targets.set(id, { ...was, listed: false, paused: was.paused || now, known: false, from: ticket });
  }
  const order = { read: list.read, heardAt: now, heard: true, ticket, targets };
  return { order, went: true, deeds: { ...deeds, off: ended(o, order) } };
}

/** Those whose address is to be asked for, with the ticket of this moment. */
export const lacks = (o: Order): string[] => [...o.targets].filter(([, k]) => k.listed && !k.known).map(([id]) => id);

/** Addresses came, that were asked for with `ticket`, and whether each target was off then. Answers those that are to be gone by, which of them are changed, and which targets are off now (Deeds). */
export function takeAddresses(o: Order, ticket: number, looked: Record<string, Pick<Listed, 'version' | 'change' | 'off'>>): { order: Order; took: string[] } & Pick<Deeds, 'anew' | 'off'> {
  const heard = hear(o, Object.entries(looked).map(([id, x]) => ({ id, ...x }))), targets = new Map(heard.targets), took: string[] = [], anew: string[] = [];
  for (const [id, now] of Object.entries(looked)) {
    const k = targets.get(id);
    if (!k?.listed || k.version !== now.version || k.change !== now.change || ticket < k.from) continue;
    targets.set(id, { ...k, begun: k.change, known: true, paused: 0 });
    took.push(id);
    if (unsure(k)) anew.push(id);
  }
  const order = { ...o, targets };
  return { order, took, anew, off: ended(o, order) };
}

/** Whether something may be sent now to a target, as it was at `version`. `test`: a test line, which also one that is off gets. */
export function maySend(o: Order, id: string, version: string, now: number, test = false): boolean {
  const k = o.targets.get(id);
  return o.heard && now - o.heardAt <= EXPORT_LIST_MS && !!k && k.listed && k.known && k.version === version && (test || !k.off[k.change]);
}
