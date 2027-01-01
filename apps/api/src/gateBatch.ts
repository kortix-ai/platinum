// One database round trip for the pre-transaction gates of creates that arrive
// together (flags.create_gate_batch, per org limits.org_overrides[org].createGateBatch).
//
// WHY. Before its spawn transaction a create runs two short gates beside each
// other: its org admission (spawnInflightGate.ts, one autocommit statement under
// the org's advisory lock) and its host reservation (scheduler.ts reserveHost: a
// burst create ranks the hosts, then reserves the one it picked in a transaction
// of its own). Each is a round trip on the request pool, and the reservation
// holds a pooled connection to itself for its whole round trip. A burst of 100
// creates is 100 admissions queued on one advisory lock and 100 reservation
// transactions queued for 16 connections, ahead of the spawn transactions that
// need the same connections. Prod us-east 2026-12-15 06:10Z, 100 creates at
// once ([create-timing], pool 16, ~9.5 ms to the database): reserve p50 365 /
// p95 499 ms (admit~ 156, resv~ 365), then slot_begin p50 248 ms.
//
// WHAT. Gates of one key (an org's admissions, one host's reservations) fly at
// most GATE_BATCHES_IN_FLIGHT at a time. A gate that arrives while fewer are in
// flight goes out at once, alone, with the very statement it sent before. One
// that arrives while that many are in flight waits for one of them to answer,
// then goes out with every other one queued meanwhile as ONE transaction: the
// same statements, in order, behind one BEGIN and before one COMMIT, in one
// round trip on one connection. Each create's result is what its own statement
// answers inside the batch, and the statements run exactly as if one had
// followed the other on the server: an admission counts the admissions batched
// ahead of it (the transaction's own writes), and a reservation sees the
// allocations ahead of it.
//
// A BATCH THAT FAILS. Only a proven rollback (provenRolledBack: the server
// refused a statement, so nothing committed, or the batch never got a
// connection) is retried statement by statement, each as it would have run
// alone. Any other failure may have followed a COMMIT that ran (a connection
// lost after it was sent): each gate then answers as a lone statement whose
// answer was lost does today (an admission fails open holding its id, a
// reservation throws), and nothing is run twice.

import { isDroppedConnectionError, isTransientDbConnectionError } from './dbErrors';

/** The most admissions one batch carries: 32 statements plus BEGIN and COMMIT. The org's
 *  admission lock is held for the server time of all of them, ~0.2 ms each locally. */
export const ADMIT_BATCH_MAX = 32;

/** The most reservations one batch carries: 16 picks and 16 applies plus BEGIN and COMMIT,
 *  34 statements, well under postgres.js's 100 in flight on a connection (max_pipeline), so a
 *  batch that lands behind other pipelined reads is not split across a round trip while it
 *  holds its host row. The pick is ~18 KB of SQL: on a connection that has not prepared it,
 *  every copy in the batch is parsed, so the batch stays small (with placement.reserve_pick_once
 *  a pick that repeats the one before it is not sent: scheduler.ts reservationBatchStatements). */
export const RESERVE_BATCH_MAX = 16;

/** Batches of one key in flight at once. Two, so a batch's round trip overlaps
 *  the next one's instead of the queue waiting for each answer in turn; the
 *  second waits on the server for the first's lock, not on the network. */
export const GATE_BATCHES_IN_FLIGHT = 2;

/** A batch still unanswered after this stops holding one of its key's in-flight slots
 *  (it still settles its own gates when it answers), so one stuck connection cannot hold
 *  up every later gate of an org or a host. Far above a healthy batch (one round trip). */
export const GATE_BATCH_STALL_MS = 3_000;

/** Batches of one key unanswered at once, stalled ones included: while a stall lasts no
 *  more than this many connections wait on one org's lock or one host's row. */
export const GATE_BATCHES_UNANSWERED_MAX = 4;

type Pending<I, O> = { item: I; resolve: (o: O) => void; reject: (e: unknown) => void };

/** A batch's results when every item succeeded. */
export const fulfilled = <O>(xs: O[]): Array<PromiseSettledResult<O>> => xs.map((value) => ({ status: 'fulfilled', value }));

/** Every item of a batch rejected with one error. */
export const rejected = (n: number, reason: unknown): Array<PromiseSettledResult<never>> => Array.from({ length: n }, () => ({ status: 'rejected', reason }));

/**
 * A batch transaction's failure that proves nothing in it committed, so its statements
 * may run again one by one: the server refused a statement (a SQLSTATE; the COMMIT behind
 * it then rolls back), the COMMIT answered something other than COMMIT, or the batch never
 * reached a connection (the pool's acquire deadline, 53300). Never a dropped connection or
 * session (CONNECTION_CLOSED, 57P01, ECONNRESET...): the COMMIT may have run before it.
 */
export function provenRolledBack(e: unknown): boolean {
  if (isDroppedConnectionError(e) || isTransientDbConnectionError(e)) return false;
  const x = e as { code?: unknown; name?: unknown; message?: unknown; severity?: unknown } | null | undefined;
  if (x?.message === 'the transaction did not commit') return true;
  if (typeof x?.code !== 'string' || !/^[0-9A-Z]{5}$/.test(x.code)) return false;
  // A connection, session, system or internal error says nothing about a COMMIT that ran
  // before it (the patched driver reports those as CONNECTION_CLOSED today; this does not
  // rely on it), nor does a FATAL or PANIC one.
  if (/^(08|57P|58|XX)/.test(x.code) || x.severity === 'FATAL' || x.severity === 'PANIC') return false;
  return x.name === 'PostgresError' || x.code === '53300';
}

/**
 * Items submitted under one key go out in batches: at most `inFlight` batches of
 * a key at once (a batch unanswered after `stallMs` stops counting, but no more than
 * `unansweredMax` are ever unanswered), each of at most `max` items, in submission order. `run` settles
 * one result per item, in order, and each item's promise settles with its own;
 * if `run` throws, every item of that batch rejects with the error.
 */
export class KeyedBatcher<I, O> {
  private readonly queues = new Map<string, Array<Pending<I, O>>>();
  private readonly flying = new Map<string, number>();
  private readonly unanswered = new Map<string, number>();
  private batches = 0;
  private items = 0;
  private largest = 0;
  private failures = 0;
  private stalls = 0;

  constructor(
    private readonly run: (key: string, items: I[]) => Promise<Array<PromiseSettledResult<O>>>,
    private readonly max: number,
    private readonly inFlight = GATE_BATCHES_IN_FLIGHT,
    private readonly stallMs = GATE_BATCH_STALL_MS,
    private readonly unansweredMax = GATE_BATCHES_UNANSWERED_MAX,
  ) {}

  submit(key: string, item: I): Promise<O> {
    return new Promise<O>((resolve, reject) => {
      let q = this.queues.get(key);
      if (!q) { q = []; this.queues.set(key, q); }
      q.push({ item, resolve, reject });
      this.pump(key);
    });
  }

  /** `run` calls this when a batch transaction failed (whatever it then answers). */
  noteFailure(): void { this.failures += 1; }

  /** Since the process started (for /metrics and tests): batches sent, gates they carried,
   *  the largest batch, batch transactions that failed, and batches that outlived stallMs. */
  counters(): { batches: number; items: number; largest: number; failures: number; stalls: number } {
    return { batches: this.batches, items: this.items, largest: this.largest, failures: this.failures, stalls: this.stalls };
  }

  private pump(key: string): void {
    const q = this.queues.get(key);
    while (q && q.length && (this.flying.get(key) ?? 0) < this.inFlight && (this.unanswered.get(key) ?? 0) < this.unansweredMax) {
      const batch = q.splice(0, this.max);
      if (!q.length) this.queues.delete(key);
      this.flying.set(key, (this.flying.get(key) ?? 0) + 1);
      this.unanswered.set(key, (this.unanswered.get(key) ?? 0) + 1);
      this.batches += 1;
      this.items += batch.length;
      if (batch.length > this.largest) this.largest = batch.length;
      void this.fly(key, batch);
    }
  }

  private async fly(key: string, batch: Array<Pending<I, O>>): Promise<void> {
    let holding = true;
    const free = () => {
      if (!holding) return;
      holding = false;
      const n = (this.flying.get(key) ?? 1) - 1;
      if (n > 0) this.flying.set(key, n); else this.flying.delete(key);
      this.pump(key);
    };
    const stall = setTimeout(() => { if (holding) { this.stalls += 1; free(); } }, this.stallMs);
    stall.unref?.();
    try {
      const out = await this.run(key, batch.map((b) => b.item));
      if (out.length !== batch.length) throw new Error(`gate batch answered ${out.length} results for ${batch.length} items`);
      batch.forEach((b, i) => {
        const r = out[i]!;
        if (r.status === 'fulfilled') b.resolve(r.value); else b.reject(r.reason);
      });
    } catch (e) {
      for (const b of batch) b.reject(e);
    } finally {
      clearTimeout(stall);
      const u = (this.unanswered.get(key) ?? 1) - 1;
      if (u > 0) this.unanswered.set(key, u); else this.unanswered.delete(key);
      if (holding) free(); else this.pump(key);
    }
  }
}

let lastFailLogAt = 0;
/** One line per gate batch failure, at most one every 10 s (the counters count them all). */
export function logBatchFailure(gate: string, size: number, e: any, rerun: boolean): void {
  if (Date.now() - lastFailLogAt < 10_000) return;
  lastFailLogAt = Date.now();
  console.error(`[gate-batch] ${gate} batch of ${size} failed (${rerun ? 'rolled back, each gate runs alone' : 'may have committed, each gate answers as a lost one'}): ${e?.code ?? ''} ${e?.message ?? e}`);
}
