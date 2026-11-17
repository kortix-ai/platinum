import { randomUUID } from 'node:crypto';

/** key=value pairs on one line, for a gauge in the log. */
function kv(o: object): string {
  return Object.entries(o).map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : v}`).join(' ');
}

export type RequestPolicy = Readonly<{
  sandbox_id: string; org_id: string; user_id: string | null;
  ts: string; unit: number; rows_enabled: boolean; accumulators: boolean; enforced: boolean;
}>;
export type RequestBatch = Readonly<RequestPolicy & { id: string; from: number; quantity: number }>;
type Stream = { policy: RequestPolicy; id: string; acknowledged: number; active: number;
  reserved: number; batch?: RequestBatch; failures: number; retryAt: number; firstAt: number;
  journaled: number; journaledAt: number };
/** A stream's cumulative served count, as the crash journal records it. */
export type RequestJournalEntry = Readonly<RequestPolicy & { id: string; quantity: number }>;
export type RequestReservation = { served(): void; release(): void };
export type Settlement = { sandboxId: string; quantity: number };

/** Aggregated process memory only. Reservations bound admission BEFORE upstream work.
 * One immutable pending batch per hourly stream; active counts never change it. */
export class RequestBuffer {
  private streams = new Map<string, Stream>();
  private orgSizes = new Map<string, number>();
  private running?: Promise<Settlement[]>;
  private nextSweep = 0;
  private nextReclaim = 0;
  private reclaimed = 0;
  private lastOrg = '';
  private lastDiagnostic = -Infinity;
  private lastFailureDiagnostic = -Infinity;
  private rejected = 0;
  private attempts = 0;
  private accepting = true;
  constructor(private settle: (b: RequestBatch) => Promise<number>, private clock = Date.now,
    readonly limits = { streams: 10_000, perOrg: 1_000, page: 256, flushMs: 5_000, maxQuantity: 1_000_000_000 }) {}

  reserve(policy: RequestPolicy): RequestReservation {
    this.sweep();
    const key = JSON.stringify(policy);
    let s = this.streams.get(key);
    // A fully acknowledged stream can start a new receipt at the numeric cap.
    if (s && s.acknowledged >= this.limits.maxQuantity && this.idle(s)) {
      this.remove(key, s); s = undefined;
    }
    // A cap that binds reclaims NOW. The timed sweep alone cannot keep this map
    // open: its age test pins every stream of the CURRENT hour, so a buffer full
    // of fully settled, idle streams stays full until the next hour begins.
    if (!s && (this.streams.size >= this.limits.streams ||
        (this.orgSizes.get(policy.org_id) ?? 0) >= this.limits.perOrg)) this.reclaim();
    if (!this.accepting || (!s && (this.streams.size >= this.limits.streams ||
        (this.orgSizes.get(policy.org_id) ?? 0) >= this.limits.perOrg)) ||
        (s && s.acknowledged + s.active + s.reserved + (s.batch ? s.batch.quantity - s.batch.from : 0) >= this.limits.maxQuantity)) {
      this.rejected++;
      if (this.rejected === 1 || this.rejected % 1000 === 0) console.warn('[request-meter] admission refused', this.diagnostics());
      throw new Error('request meter backlog capacity reached');
    }
    if (!s) {
      s = { policy: Object.freeze({ ...policy }), id: `req_${randomUUID()}`, acknowledged: 0,
        active: 0, reserved: 0, failures: 0, retryAt: 0, firstAt: this.clock(), journaled: 0, journaledAt: 0 };
      this.streams.set(key, s);
      this.orgSizes.set(policy.org_id, (this.orgSizes.get(policy.org_id) ?? 0) + 1);
    }
    s.reserved++;
    let done = false;
    const finish = (served: boolean) => {
      if (done) return;
      done = true;
      s!.reserved--;
      if (served) {
        if (!s!.active && !s!.batch) s!.firstAt = this.clock();
        s!.active++;
      } else if (!s!.active && !s!.batch && !s!.reserved && !s!.acknowledged) this.remove(key, s!);
    };
    return { served: () => finish(true), release: () => finish(false) };
  }
  private remove(key: string, s: Stream) {
    this.streams.delete(key);
    const n = this.orgSizes.get(s.policy.org_id)! - 1;
    if (n) this.orgSizes.set(s.policy.org_id, n); else this.orgSizes.delete(s.policy.org_id);
  }
  /** A stream holds nothing: no reservation in flight, no captured request
   *  awaiting capture into a batch, no batch awaiting settlement. Everything it
   *  ever captured is already committed to billing_request_watermarks under its
   *  own receipt id, so dropping it loses no usage — the next request on the
   *  same policy simply opens a fresh receipt. That is the move reserve() already
   *  makes for a stream that has reached the numeric quantity cap. */
  private idle(s: Stream) { return !s.active && !s.batch && !s.reserved; }
  /** Reclaim under admission pressure.
   *
   *  The age test in sweep() is a CHURN heuristic — it keeps a hot key's receipt
   *  open so a busy sandbox does not open a new watermark row every minute. It is
   *  not a safety property, and applying it here would be the defect: `policy.ts`
   *  is the start of the request's UTC hour, so `ts + 1h <= now` is false for
   *  every stream of the current hour and only turns true at the next boundary.
   *  A buffer that fills inside one hour therefore refuses every new policy key
   *  until that hour ends, with a map of 10,000 idle, fully settled streams it
   *  will not touch. Pressure reclaims on idleness alone.
   *
   *  A scan that frees nothing means every stream really does hold unsettled
   *  work; that is genuine backpressure, so do not pay for the walk again until
   *  the settler has had a tick to make progress. */
  private reclaim(): number {
    if (this.clock() < this.nextReclaim) return 0;
    let freed = 0;
    for (const [key, s] of this.streams) if (this.idle(s)) { this.remove(key, s); freed++; }
    this.nextReclaim = freed ? 0 : this.clock() + 1_000;
    this.reclaimed += freed;
    return freed;
  }
  private sweep() {
    if (this.clock() < this.nextSweep) return;
    this.nextSweep = this.clock() + 60_000;
    for (const [key, s] of this.streams) {
      if (this.idle(s) && Date.parse(s.policy.ts) + 3_600_000 <= this.clock()) this.remove(key, s);
    }
  }
  counts(): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const s of this.streams.values()) {
      const n = s.active + (s.batch ? s.batch.quantity - s.batch.from : 0);
      if (n) counts.set(s.policy.sandbox_id, (counts.get(s.policy.sandbox_id) ?? 0) + n);
    }
    return counts;
  }
  diagnostics() {
    let active = 0, pending = 0, batches = 0, reserved = 0, oldest = this.clock(), failures = 0, idle = 0;
    for (const s of this.streams.values()) {
      active += s.active; reserved += s.reserved;
      if (s.batch) { pending += s.batch.quantity - s.batch.from; batches++; }
      if (s.active || s.batch) oldest = Math.min(oldest, s.firstAt);
      if (s.failures) failures++;
      if (this.idle(s)) idle++;
    }
    // `idle` next to `streams` is what separates real backpressure (the map is
    // full of unsettled work) from a reclaim that is not running (the map is
    // full of streams holding nothing). Refusing with idle > 0 is a bug.
    return { streams: this.streams.size, idle, active, pending, batches, reserved,
      oldestMs: this.clock() - oldest, failingStreams: failures, attempts: this.attempts,
      rejected: this.rejected, reclaimed: this.reclaimed };
  }
  /** Hand every unsettled stream whose served count moved, or whose last write is
   *  older than `refreshMs`, to `write` as its cumulative count. A crash then
   *  loses only what was served after the last write that succeeded; the
   *  journal, not this memory, is what another control plane recovers from. */
  async journal(write: (rows: RequestJournalEntry[]) => Promise<void>, refreshMs: number): Promise<number> {
    const now = this.clock();
    const due: Array<[Stream, number]> = [];
    for (const s of this.streams.values()) {
      if (!s.active && !s.batch) continue;
      const quantity = (s.batch ? s.batch.quantity : s.acknowledged) + s.active;
      if (quantity > s.journaled || now - s.journaledAt >= refreshMs) due.push([s, quantity]);
    }
    if (!due.length) return 0;
    await write(due.map(([s, quantity]) => ({ ...s.policy, id: s.id, quantity })));
    for (const [s, quantity] of due) { s.journaled = Math.max(s.journaled, quantity); s.journaledAt = now; }
    return due.length;
  }
  ids(): ReadonlySet<string> { return new Set([...this.streams.values()].map(s => s.id)); }
  flush(captureActive = true): Promise<Settlement[]> {
    if (this.running) return this.running;
    this.running = this.run(captureActive).finally(() => { this.running = undefined; });
    return this.running;
  }
  private async run(captureActive: boolean): Promise<Settlement[]> {
    const written: Settlement[] = [];
    const deadline = this.clock() + this.limits.flushMs;
    let failure: unknown;
    const failures: Array<{ orgId: string; sandboxId: string; streamId: string; reason: string; retryAt: number }> = [];
    let attempted = 0;
    // Round-robin organizations, then streams. One tenant's poison backlog
    // cannot consume the entire page ahead of another tenant's first attempt.
    const groups = new Map<string, Array<[string, Stream]>>();
    for (const entry of this.streams) {
      const s = entry[1];
      if ((!s.active && !s.batch) || s.retryAt > this.clock() ||
          (!s.batch && !captureActive && this.clock() - s.firstAt < 60_000)) continue;
      const group = groups.get(s.policy.org_id) ?? [];
      group.push(entry); groups.set(s.policy.org_id, group);
    }
    const orgs = [...groups.keys()];
    const split = orgs.indexOf(this.lastOrg) + 1;
    const order = [...orgs.slice(split), ...orgs.slice(0, split)];
    const candidates: Array<[string, Stream]> = [];
    for (let i = 0; candidates.length < this.limits.page; i++) {
      let any = false;
      for (const org of order) {
        const entry = groups.get(org)![i];
        if (entry) { candidates.push(entry); any = true; }
        if (candidates.length >= this.limits.page) break;
      }
      if (!any) break;
    }
    for (const [key, s] of candidates) {
      if (attempted >= this.limits.page || this.clock() >= deadline) break;
      if ((!s.active && !s.batch) || s.retryAt > this.clock()) continue;
      this.streams.delete(key); this.streams.set(key, s);
      if (!s.batch) {
        s.batch = Object.freeze({ ...s.policy, id: s.id, from: s.acknowledged, quantity: s.acknowledged + s.active });
        s.active = 0;
      }
      attempted++; this.attempts++; this.lastOrg = s.policy.org_id;
      try {
        const quantity = await this.settle(s.batch);
        s.acknowledged = s.batch.quantity;
        s.batch = undefined; s.failures = 0; s.retryAt = 0;
        if (quantity) written.push({ sandboxId: s.policy.sandbox_id, quantity });
      } catch (error) {
        failure ??= error;
        s.failures++;
        s.retryAt = this.clock() + Math.min(60_000, 1000 * 2 ** Math.min(s.failures - 1, 6));
        if (failures.length < 5) {
          const e = error as { code?: string; message?: string };
          const known = ['request settlement organization missing', 'request receipt identity mismatch',
            'request receipt sequence mismatch', 'request transaction deadline'];
          failures.push({ orgId: s.policy.org_id, sandboxId: s.policy.sandbox_id, streamId: s.id,
            reason: known.includes(e?.message ?? '') ? e.message! : /^[A-Z0-9_]{3,40}$/.test(e?.code ?? '') ? e.code! : 'settlement_failed',
            retryAt: s.retryAt });
        }
      }
    }
    this.sweep();
    const d = this.diagnostics();
    // A gauge, once a minute. The periodic flush runs every 5 s and, under any
    // steady traffic, both settles something AND leaves the sub-minute streams
    // held, so a line per attempt is a line per flush: prod printed this 12
    // times a minute, all of them healthy (pending 0, failing 0, rejected 0).
    // Failures have their own sampled line below; refusals log in reserve().
    if ((d.active || d.pending) && this.clock() - this.lastDiagnostic >= 60_000) {
      // One line: an object argument prints one key per line, twelve log events a minute.
      console.warn(`[request-meter] backlog ${kv(d)}`); this.lastDiagnostic = this.clock();
    }
    if (failures.length && this.clock() - this.lastFailureDiagnostic >= 60_000) {
      console.warn(`[request-meter] failed streams (sample) ${JSON.stringify(failures)}`); this.lastFailureDiagnostic = this.clock();
    }
    if (failure) throw Object.assign(new Error('request settlement failed', { cause: failure }), { settled: written });
    return written;
  }
  async drain(timeoutMs = 5_000) {
    this.accepting = false;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const d = this.diagnostics();
      if (!d.active && !d.pending && !d.reserved) return d;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.flush().catch(() => {}), new Promise<void>(r => { timer = setTimeout(r, Math.max(0, deadline - Date.now())); })]);
      clearTimeout(timer);
      if (Date.now() < deadline) await new Promise(r => setTimeout(r, Math.min(50, deadline - Date.now())));
    }
    const remaining = this.diagnostics();
    console.warn(`[request-meter] drain deadline; unpersisted usage can be lost ${kv(remaining)}`);
    return remaining;
  }
}
