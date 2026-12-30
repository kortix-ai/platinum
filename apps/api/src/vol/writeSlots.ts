// Caps on concurrent volume writers in this process.
//
// Every write to a volume ends in a transaction that locks the volume row, so
// writes to one volume run one at a time in the database whatever we do. What
// the caps change is WHERE the rest wait: without them each queued writer held
// one of the pool's connections while it waited on the row lock. Prod
// 2026-10-30 20:00-20:45: one Kortix volume took 150-200 file calls a minute,
// ~11 sessions sat in a lock convoy at any moment, and the 24-connection pool
// starved every create, start and host call in the process. Past a cap a
// writer waits here, in memory, holding nothing.
//
// Two caps, taken in this order and released in the reverse:
//   1. per volume: 4 writers of one volume;
//   2. per class, process-wide: limits.vol_write_global_slots (read live) for
//      all /v1 writers together, and the same again for host commit submits
//      (`host:` keys). Without it, enough hot volumes at 4 each still fill the
//      pool. The classes never share a gate: a host submit must never queue
//      behind a /v1 writer.
//
// A class slot stands for a database connection, so a writer gives it up while
// it holds none: during its gateway call (which waits up to 20 s for the
// volume's lock there) and while it waits for its merge (up to 30 s). Held
// across those, eight writers of two busy volumes stopped every other
// volume's save (withoutClassSlot). The volume slot is kept throughout, so one
// volume still runs four writers at a time.
//
// Only the outermost layer takes slots (api/volumes.ts, hostSubmitCommit),
// never code a slot holder calls, so a holder never waits on its own slots.
import { AsyncLocalStorage } from 'node:async_hooks';
import { K, cfgNumber } from '../config';

const PER_VOLUME = 4;

/** A FIFO counting gate. `cap` is read on every acquire and release, so a
 *  lowered cap takes effect as running holders finish. */
class Gate {
  held = 0;
  readonly queue: Array<() => void> = [];
  constructor(private readonly cap: () => number) {}
  async acquire(): Promise<void> {
    if (this.held < this.cap() && this.queue.length === 0) { this.held++; return; }
    await new Promise<void>((wake) => this.queue.push(wake));
  }
  release(): void {
    this.held--;
    while (this.queue.length && this.held < this.cap()) { this.held++; this.queue.shift()!(); }
  }
  get idle(): boolean { return this.held === 0 && this.queue.length === 0; }
}

const perVolume = new Map<string, Gate>();
const globalCap = () => {
  const n = cfgNumber(K.VOL_WRITE_GLOBAL_SLOTS);
  return Number.isFinite(n) && n >= 1 ? n : 8;
};
const classes = { api: new Gate(globalCap), host: new Gate(globalCap) };
const classOf = (key: string) => (key.startsWith('host:') ? classes.host : classes.api);

type Slot = { cls: Gate; held: boolean; done: boolean; waitedMs: number };
const slotHere = new AsyncLocalStorage<Slot | undefined>();

async function takeClass(slot: Slot): Promise<void> {
  const t0 = Date.now();
  await slot.cls.acquire();
  if (slot.done) return slot.cls.release();   // its writer ended while this waited
  slot.held = true;
  slot.waitedMs += Date.now() - t0;
}

/** Run `fn` holding one of `volumeId`'s write slots and one of its class's. */
export async function withVolumeWriteSlot<T>(volumeId: string, fn: () => Promise<T>): Promise<T> {
  let gate = perVolume.get(volumeId);
  if (!gate) { gate = new Gate(() => PER_VOLUME); perVolume.set(volumeId, gate); }
  const t0 = Date.now();
  await gate.acquire();
  const slot: Slot = { cls: classOf(volumeId), held: false, done: false, waitedMs: Date.now() - t0 };
  try {
    await takeClass(slot);
    try {
      return await slotHere.run(slot, fn);
    } finally {
      slot.done = true;
      if (slot.held) slot.cls.release();
    }
  } finally {
    gate.release();
    if (gate.idle && perVolume.get(volumeId) === gate) perVolume.delete(volumeId);
  }
}

/**
 * Run `fn`, a wait that holds no database connection, without the caller's
 * class slot, and take one again before returning. Outside a slot, just `fn`.
 * One writer's calls may nest but not overlap: the one that returned first
 * would go on without a slot, past the cap.
 */
export async function withoutClassSlot<T>(fn: () => Promise<T>): Promise<T> {
  const slot = slotHere.getStore();
  if (!slot || slot.done) return fn();
  if (!slot.held) throw new Error('withoutClassSlot: calls of one writer overlap');
  slot.held = false;
  slot.cls.release();
  try {
    return await slotHere.run(undefined, fn);
  } finally {
    if (!slot.done) await takeClass(slot);
  }
}

/** How long the running writer has waited for its slots so far (its [perf] line). */
export const writeSlotWaitMs = (): number => slotHere.getStore()?.waitedMs ?? 0;

/** For tests: how many writers hold or wait for `volumeId`'s slots. */
export function volumeWriteSlotState(volumeId: string): { held: number; waiting: number } {
  const g = perVolume.get(volumeId);
  return { held: g?.held ?? 0, waiting: g?.queue.length ?? 0 };
}

/** For tests and logs: the process-wide gates. */
export function volumeWriteClassState(): Record<'api' | 'host', { held: number; waiting: number }> {
  return {
    api: { held: classes.api.held, waiting: classes.api.queue.length },
    host: { held: classes.host.held, waiting: classes.host.queue.length },
  };
}
