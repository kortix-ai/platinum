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
// WHAT. A gate that finds another of its kind already in flight waits for it and
// then goes out with every other one that queued meanwhile, as ONE transaction:
// the same statements, in order, behind one BEGIN and before one COMMIT, in one
// round trip on one connection. A create that arrives alone goes out at once,
// with the very statement it sent before: batching never delays a lone create,
// it only collects the ones that would have queued anyway. Each create's result
// is what its own statement answers inside the batch, and the statements run
// exactly as if one had followed the other on the server: an admission counts
// the admissions batched ahead of it (its transaction's own writes), and a
// reservation sees the allocations ahead of it.
//
// A batch that fails, as a whole, is retried statement by statement, each as it
// would have run alone (its own error semantics: an admission fails open, a
// reservation throws): nothing in it committed, or (a COMMIT whose answer was
// lost) what committed is what each retry finds, as for a lone statement today.

/** The most gates one batch carries. One transaction holds its locks (the org's
 *  admission lock, the reserved hosts' rows) for the server time of all of them:
 *  ~0.2 ms an admission and ~1 ms a reservation on a local Postgres 16. */
export const GATE_BATCH_MAX = 32;

/** Batches of one key in flight at once. Two, so a batch's round trip overlaps
 *  the next one's instead of the queue waiting for each answer in turn; the
 *  second waits on the server for the first's locks, not on the network. */
export const GATE_BATCHES_IN_FLIGHT = 2;

type Pending<I, O> = { item: I; resolve: (o: O) => void; reject: (e: unknown) => void };

/** A batch's results when every item succeeded. */
export const fulfilled = <O>(xs: O[]): Array<PromiseSettledResult<O>> => xs.map((value) => ({ status: 'fulfilled', value }));

/**
 * Items submitted under one key go out in batches: at most `inFlight` batches of
 * a key at once, each of at most `max` items, in submission order. `run` settles
 * one result per item, in order, and each item's promise settles with its own;
 * if `run` throws, every item of that batch rejects with the error.
 */
export class KeyedBatcher<I, O> {
  private readonly queues = new Map<string, Array<Pending<I, O>>>();
  private readonly flying = new Map<string, number>();
  private batches = 0;
  private items = 0;
  private largest = 0;

  constructor(
    private readonly run: (key: string, items: I[]) => Promise<Array<PromiseSettledResult<O>>>,
    private readonly max = GATE_BATCH_MAX,
    private readonly inFlight = GATE_BATCHES_IN_FLIGHT,
  ) {}

  submit(key: string, item: I): Promise<O> {
    return new Promise<O>((resolve, reject) => {
      let q = this.queues.get(key);
      if (!q) { q = []; this.queues.set(key, q); }
      q.push({ item, resolve, reject });
      this.pump(key);
    });
  }

  /** Batches sent, items they carried, and the largest batch, since the process started (for /metrics and tests). */
  counters(): { batches: number; items: number; largest: number } {
    return { batches: this.batches, items: this.items, largest: this.largest };
  }

  private pump(key: string): void {
    const q = this.queues.get(key);
    while (q && q.length && (this.flying.get(key) ?? 0) < this.inFlight) {
      const batch = q.splice(0, this.max);
      if (!q.length) this.queues.delete(key);
      this.flying.set(key, (this.flying.get(key) ?? 0) + 1);
      this.batches += 1;
      this.items += batch.length;
      if (batch.length > this.largest) this.largest = batch.length;
      void this.fly(key, batch);
    }
  }

  private async fly(key: string, batch: Array<Pending<I, O>>): Promise<void> {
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
      const n = (this.flying.get(key) ?? 1) - 1;
      if (n > 0) this.flying.set(key, n); else this.flying.delete(key);
      this.pump(key);
    }
  }
}
