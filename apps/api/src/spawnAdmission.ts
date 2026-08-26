// Same-org sandbox creates are serialized by a PostgreSQL advisory lock for
// correctness. That lock is intentionally cross-process, but waiting for it
// *inside* db.transaction() reserves one postgres.js connection per waiter.
// With the production request pool at max=8, eight concurrent creates for one
// org can therefore consume the whole pool while seven do no useful work.
//
// This keyed, in-process gate moves the common wait in front of the transaction:
// only one create per org/region checks out a connection on each CP process.
// The PostgreSQL advisory lock remains the authoritative cross-process fence.
//
// The queue is deliberately bounded in both size and time. A runaway client
// should receive a retryable 503 and back off, not leave hundreds of HTTP
// requests resident until the database's statement_timeout kills them.

const MAX_WAITERS_PER_KEY = 16;
const MAX_WAITERS_GLOBAL = 128;
const WAIT_GRACE_MS = 2_000;

type Waiter = {
  done: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
};

type Lane = { inFlight: boolean; waiters: Waiter[] };

const lanes = new Map<string, Lane>();
let waiting = 0;
let active = 0;
let shed = 0;

export class SpawnAdmissionBusyError extends Error {
  readonly code = 'spawn_admission_busy';

  constructor() {
    super('sandbox create queue is busy for this organization — retry shortly');
    this.name = 'SpawnAdmissionBusyError';
  }
}

function finishWaiter(waiter: Waiter): void {
  clearTimeout(waiter.timer);
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
  }
}

function liveWaiters(lane: Lane): number {
  let n = 0;
  for (const waiter of lane.waiters) if (!waiter.done) n++;
  return n;
}

function cleanupLane(key: string, lane: Lane): void {
  if (!lane.inFlight && liveWaiters(lane) === 0) lanes.delete(key);
}

function acquire(key: string, signal?: AbortSignal): Promise<void> | null {
  let lane = lanes.get(key);
  if (!lane) {
    lane = { inFlight: false, waiters: [] };
    lanes.set(key, lane);
  }
  if (!lane.inFlight) {
    lane.inFlight = true;
    active++;
    return null;
  }

  if (signal?.aborted || liveWaiters(lane) >= MAX_WAITERS_PER_KEY || waiting >= MAX_WAITERS_GLOBAL) {
    shed++;
    cleanupLane(key, lane);
    throw new SpawnAdmissionBusyError();
  }

  return new Promise<void>((resolve, reject) => {
    const fail = () => {
      if (waiter.done) return;
      waiter.done = true;
      waiting--;
      shed++;
      finishWaiter(waiter);
      cleanupLane(key, lane!);
      reject(new SpawnAdmissionBusyError());
    };
    const waiter: Waiter = {
      done: false,
      resolve,
      reject,
      timer: setTimeout(fail, WAIT_GRACE_MS),
      signal,
    };
    if (signal) {
      waiter.onAbort = fail;
      signal.addEventListener('abort', fail, { once: true });
    }
    lane!.waiters.push(waiter);
    waiting++;
  });
}

function release(key: string): void {
  const lane = lanes.get(key);
  if (!lane?.inFlight) return;

  while (lane.waiters.length) {
    const waiter = lane.waiters.shift()!;
    if (waiter.done) continue;
    waiter.done = true;
    waiting--;
    finishWaiter(waiter);
    waiter.resolve();
    return; // hand off the already-counted active slot
  }

  lane.inFlight = false;
  active = Math.max(0, active - 1);
  cleanupLane(key, lane);
}

export async function withSpawnAdmission<T>(
  key: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const wait = acquire(key, signal);
  if (wait) await wait;
  try {
    return await fn();
  } finally {
    release(key);
  }
}

export function spawnAdmissionCounters(): { active: number; waiting: number; shed: number } {
  return { active, waiting, shed };
}

export function __resetSpawnAdmissionForTest(): void {
  for (const lane of lanes.values()) {
    for (const waiter of lane.waiters) {
      if (!waiter.done) {
        waiter.done = true;
        finishWaiter(waiter);
        waiter.reject(new SpawnAdmissionBusyError());
      }
    }
  }
  lanes.clear();
  waiting = 0;
  active = 0;
  shed = 0;
}
