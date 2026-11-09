// The chunk catalog's report queue (vol/chunks.ts): what hosts have stored and
// the catalog has not yet recorded, in this process.
//
// A report used to wait for its INSERTs: one cold PK page per chunk, on the
// catalog's six connections, in a burst of uploads. A large write spent its 20 s
// of report time within its first packs and every later report was answered with
// nothing recorded: prod 2026-11-08/09 lost 79% of the reported chunks that way,
// and later writers stored those chunks again.
//
// So a report is accepted here and recorded behind the host's back, by at most
// `writers` connections at once and in fixed batches. A burst waits here instead
// of on the database, and the catalog's connections stay free for claims, which
// are on the commit's path. What the queue cannot hold is dropped, counted: the
// chunk is stored all the same and only its dedup is lost, as it always was.
//
// The queue is memory, so a crash loses what is in it (a graceful stop drains it
// first; server.ts). That is a hint lost, never data.
//
// `add` is first-wins per chunk, like the table: a sha already queued for the org
// is not queued again. `ref` finds a queued chunk so a claim can answer `stored`
// with it before its row exists: the pack's PUT has already returned, so the
// location is as good as a row's.

export type ReportWrite<R> = (org: string, batch: Array<{ upload: string; ref: R }>) => Promise<boolean>;
type Entry<R> = { upload: string; ref: R; tries: number; taken: boolean };

export class ReportQueue<R extends { sha: string }> {
  // org -> sha -> entry, in arrival order; the org order is the writers' rotation.
  private orgs = new Map<string, Map<string, Entry<R>>>();
  private n = 0;
  private writing = 0;
  private waiters: Array<() => void> = [];

  constructor(private o: {
    /** Chunks held at most. */
    max: number;
    /** Writers at once: the catalog connections this queue may hold. */
    writers: number;
    /** Chunks per write. */
    batch: number;
    /** Failed writes of a chunk before it is dropped. */
    tries: number;
    /** Records a batch; false (or a throw) is a failure, retried. */
    write: ReportWrite<R>;
    /** Told how many chunks were given up on. */
    dropped: (n: number) => void;
    /** Wait after a failed write, so a database that fails at once is not spun on. */
    failPauseMs?: number;
  }) {}

  depth(): number { return this.n; }

  /** The queued location of a chunk, if there is one. */
  ref(org: string, sha: string): R | undefined { return this.orgs.get(org)?.get(sha)?.ref; }

  /** Queue what fits, in order. `duplicate`: already queued; `rejected`: past the bound. */
  add(org: string, upload: string, refs: R[]): { accepted: number; duplicate: number; rejected: number } {
    let m = this.orgs.get(org);
    if (!m) { m = new Map(); this.orgs.set(org, m); }
    let accepted = 0, duplicate = 0, rejected = 0;
    for (const ref of refs) {
      if (m.has(ref.sha)) { duplicate++; continue; }
      if (this.n >= this.o.max) { rejected++; continue; }
      m.set(ref.sha, { upload, ref, tries: 0, taken: false });
      this.n++;
      accepted++;
    }
    if (!m.size) this.orgs.delete(org);
    this.kick();
    return { accepted, duplicate, rejected };
  }

  /** Resolves true once the queue is empty, or false at the deadline. */
  async drained(timeoutMs = 60_000): Promise<boolean> {
    if (!this.n) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<boolean>((res) => { this.waiters.push(() => res(true)); });
    const late = new Promise<boolean>((res) => { timer = setTimeout(() => res(false), timeoutMs); });
    try { return await Promise.race([done, late]); } finally { clearTimeout(timer); }
  }

  private kick(): void {
    while (this.writing < this.o.writers && this.hasWork()) {
      this.writing++;
      void this.writer();
    }
  }

  private hasWork(): boolean {
    for (const m of this.orgs.values()) for (const e of m.values()) if (!e.taken) return true;
    return false;
  }

  /** The next batch: the next org in rotation, its oldest chunks not being written. */
  private take(): { org: string; batch: Array<Entry<R>> } | null {
    for (const [org, m] of [...this.orgs]) {
      const batch: Array<Entry<R>> = [];
      for (const e of m.values()) {
        if (e.taken) continue;
        e.taken = true;
        batch.push(e);
        if (batch.length >= this.o.batch) break;
      }
      if (!batch.length) continue;
      // To the back of the rotation, so one org's backlog cannot hold the others.
      this.orgs.delete(org);
      this.orgs.set(org, m);
      return { org, batch };
    }
    return null;
  }

  private async writer(): Promise<void> {
    try {
      for (let next = this.take(); next; next = this.take()) {
        const { org, batch } = next;
        let ok = false;
        try { ok = await this.o.write(org, batch.map((e) => ({ upload: e.upload, ref: e.ref }))); }
        catch (e: any) { console.warn(`[vol.chunks] a report batch failed: ${e?.code ?? e?.message ?? e}`); }
        if (!ok && this.o.failPauseMs) await Bun.sleep(this.o.failPauseMs);
        this.settle(org, batch, ok);
      }
    } finally {
      this.writing--;
      if (this.n) this.kick();
      if (!this.n) for (const w of this.waiters.splice(0)) w();
    }
  }

  private settle(org: string, batch: Array<Entry<R>>, ok: boolean): void {
    const m = this.orgs.get(org);
    let given = 0;
    for (const e of batch) {
      e.taken = false;
      if (!ok && ++e.tries < this.o.tries) continue;
      if (m?.get(e.ref.sha) === e) { m.delete(e.ref.sha); this.n--; if (!ok) given++; }
    }
    if (m && !m.size) this.orgs.delete(org);
    if (given) this.o.dropped(given);
  }
}
