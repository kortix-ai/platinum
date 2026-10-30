// Per-volume cap on concurrent file writes in this process.
//
// Every write to a volume ends in a transaction that locks the volume row, so
// writes to one volume run one at a time in the database whatever we do. What
// the cap changes is WHERE the rest wait: without it each queued writer held
// one of the pool's connections while it waited on the row lock. Prod
// 2026-10-30 20:00-20:45: one Kortix volume took 150-200 file calls a minute,
// ~11 sessions sat in a lock convoy at any moment, and the 24-connection pool
// starved every create, start and host call in the process. Past the cap a
// writer waits here, in memory, holding nothing.
//
// Only the outermost route layer takes a slot (api/volumes.ts), never code a
// slot holder calls, so a holder can never wait on its own volume's slot.

const PER_VOLUME = 4;

type Slots = { held: number; queue: Array<() => void> };
const slots = new Map<string, Slots>();

/** Run `fn` holding one of `volumeId`'s write slots. */
export async function withVolumeWriteSlot<T>(volumeId: string, fn: () => Promise<T>): Promise<T> {
  let s = slots.get(volumeId);
  if (!s) {
    s = { held: 0, queue: [] };
    slots.set(volumeId, s);
  }
  if (s.held >= PER_VOLUME) await new Promise<void>((wake) => s!.queue.push(wake));
  else s.held++;
  try {
    return await fn();
  } finally {
    const next = s.queue.shift();
    if (next) next(); // the slot passes straight to the next writer
    else if (--s.held === 0) slots.delete(volumeId);
  }
}

/** For tests: how many writers hold or wait for `volumeId`'s slots. */
export function volumeWriteSlotState(volumeId: string): { held: number; waiting: number } {
  const s = slots.get(volumeId);
  return { held: s?.held ?? 0, waiting: s?.queue.length ?? 0 };
}
