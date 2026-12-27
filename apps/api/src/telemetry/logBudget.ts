// When the log reader may read, and how much: asked before every read and
// settled after it. The numbers are in limits.ts.
//
//   at once    READS_ORG reads of an org, READS_ALL together
//   a second   RATE_ORG, RATE_ALL together. The org that had least of late goes
//              first, so one that floods waits, and the others do not
//   a day      what the process says is left (books.ts). That is the limit; here
//              an app is slowed down before it, to a trickle that lasts the day
import { LAST, RATE_ALL, RATE_ORG, READS_ALL, READS_ORG, READ_MAX, READ_MIN, TRICKLE_APP, TRICKLE_MS, TRICKLE_ORG } from './limits';

const DAY_MS = 86_400_000;

export type Over = 'app_day' | 'org_day';
/** What an app may still store today, and whose allowance ends first. */
export type Left = { bytes: number; by: Over };
export type Grant = {
  /** The most it may read, and the most its lines may count as. */
  bytes: number;
  /** The day's allowance is used up: these are the last bytes kept of these ten minutes. */
  over: Over | null;
  /** Once, when the read is over: the bytes that came, and what the lines taken from them count as. */
  done(read: number, cost: number, now: number): void;
};
class Bucket {
  private left: number;
  private at: number;
  constructor(private rate: number, private burst: number, now: number) { this.left = burst; this.at = now; }
  now(now: number): number { this.left = Math.min(this.burst, this.left + (Math.max(0, now - this.at) / 1000) * this.rate); this.at = now; return this.left; }
  take(n: number): void { this.left -= n; }
}
const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);

export class LogBudget {
  private rates = new Map<string, Bucket>();
  private all: Bucket;
  private reading = new Map<string, number>();
  private readingAll = 0;
  /** What each org had of late, halved every ten seconds. */
  private had = new Map<string, { n: number; at: number }>();
  /** The ten minutes it is, and what the trickle gave each app and org in them. */
  private window = -1;
  private apps = new Map<string, number>();
  private orgs = new Map<string, number>();
  /** The day it is, and whose allowance is used up in it. That stays so until the next, whatever is still left. */
  private day = -1;
  private overs = new Map<string, Over>();

  constructor(now: number) { this.all = new Bucket(RATE_ALL, RATE_ALL, now); }

  /** How soon an org's next read should be: the lowest goes first. */
  rank(org: string, now: number): number {
    const h = this.had.get(org);
    return h ? h.n * 2 ** ((h.at - now) / 10_000) : 0;
  }

  /** Whether anybody, or this org, may have a read now. What that costs does not depend on how many wait. */
  room(now: number, org?: string): boolean {
    if (org === undefined) return this.readingAll < READS_ALL && this.all.now(now) >= READ_MIN;
    return (this.reading.get(org) ?? 0) < READS_ORG && (this.rates.get(org)?.now(now) ?? READ_MIN) >= READ_MIN;
  }

  /**
   * Room for a read of `want` bytes, or null: not now. In a trickle it is all there is for these ten minutes, of which
   * the VM gets `share`. `last`: of a VM that is about to go, which cannot wait. It is given ahead of what its org may
   * read in a second, never of what all may, and its org waits for that afterwards.
   */
  ask(v: { org: string; app: string }, want: number, now: number, left: Left, share = 1, last = false): Grant | null {
    const { org, app } = v, window = Math.floor(now / TRICKLE_MS), day = Math.floor(now / DAY_MS);
    if (day !== this.day) { this.day = day; this.overs.clear(); }
    if (window !== this.window) {
      this.window = window;
      this.apps.clear(); this.orgs.clear();
      for (const m of [this.rates, this.had]) for (const k of m.keys()) if (!this.reading.has(k)) m.delete(k);
    }
    const reads = this.reading.get(org) ?? 0;
    if (this.readingAll >= READS_ALL || reads >= READS_ORG) return null;
    let rate = this.rates.get(org);
    if (!rate) this.rates.set(org, rate = new Bucket(RATE_ORG, 2 * RATE_ORG, now));
    // Kept back from the start, so there is something left in the last ten minutes too.
    const keep = (DAY_MS / TRICKLE_MS - window % (DAY_MS / TRICKLE_MS)) * (left.by === 'org_day' ? TRICKLE_ORG : TRICKLE_APP);
    const over = this.overs.get(app) ?? (left.bytes - keep < READ_MIN ? left.by : null);
    if (over) this.overs.set(app, over);
    const bytes = Math.floor(Math.min(rate.now(now) + (last ? LAST : 0), this.all.now(now), READ_MAX, over
      ? Math.min(left.bytes, Math.max(READ_MIN, TRICKLE_APP * share), ...(last ? [] : [TRICKLE_APP - (this.apps.get(app) ?? 0), TRICKLE_ORG - (this.orgs.get(org) ?? 0)]))
      : Math.min(want, left.bytes - keep)));
    if (bytes < READ_MIN) return null;

    this.reading.set(org, reads + 1); this.readingAll++;
    const take = (n: number) => { rate.take(n); this.all.take(n); };
    const trickled = (n: number) => { if (over && window === this.window) { add(this.apps, app, n); add(this.orgs, org, n); } };
    take(bytes);
    trickled(bytes);
    let open = true;
    return { bytes, over, done: (read, cost, end) => {
      if (!open) return;
      open = false;
      const n = this.reading.get(org)! - 1;
      if (n) this.reading.set(org, n); else this.reading.delete(org);
      this.readingAll--;
      const had = Math.max(read, cost);
      take(had - bytes);
      trickled(cost - bytes);
      // How long it took counts as well: a guest that answers slowly has a place that others wait for.
      this.had.set(org, { n: this.rank(org, end) + READ_MIN + had + ((end - now) / 1000) * RATE_ORG, at: end });
    } };
  }

  /** When an app in a trickle is looked at again: in ten minutes, or once the day is over. */
  again(now: number): number { return Math.min(now + TRICKLE_MS, (Math.floor(now / DAY_MS) + 1) * DAY_MS + 1000); }
}
