// What each app and org has used of today's allowance (limits.ts DAY), and what the usage table is still to be told.
//
// `mine` is what this box took today. `others` is what the usage table says every other writer stored today, so a box
// that takes over from another goes on from there; it is asked again every few minutes. Both are saved beside the spool
// every few seconds and survive a restart; batches written after the last save are counted again from their files. A
// box that lost its file asks the store before it takes a row: work nobody accounts for is not taken.
import { readFileSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { APPS_A_DAY, DAY } from './limits';
import { statement } from './http';
import type { Kind, UsageRow } from './rows';
import type { Count, Head, Segment } from './spool';

export type LeftOut = 'app_day' | 'org_day';
type Sum = { rows: number; bytes: number };
type Sums = Map<string, Sum>;
type Saved = { v: 1; day: string; upto: string; mine: [string, Sum][]; others: [string, Sum][]; untold: [string, Sum][] };

/** Usage nobody has been told yet is held for at most this many apps and reasons. */
const UNTOLD_MAX = 50_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const add = (m: Sums, key: string, rows: number, bytes: number) => { const s = m.get(key); if (s) { s.rows += rows; s.bytes += bytes; } else m.set(key, { rows, bytes }); };

export class Books {
  /** Whether what was used today is known well enough to go on from. */
  known = false;
  private today: string;
  private mine: Sums = new Map();
  private others: Sums = new Map();
  private untold: Sums = new Map();
  private upto = '';
  private dirty = false;

  constructor(private path: string, private box: string, waiting: readonly { segment: Segment; head: Head }[], private now: () => number = Date.now) {
    this.today = day(now());
    try {
      const s = JSON.parse(readFileSync(path, 'utf8')) as Saved;
      if (s.v === 1 && Array.isArray(s.mine)) {
        this.known = true;
        this.upto = s.upto;
        this.untold = new Map(s.untold);
        if (s.day === this.today) { this.mine = new Map(s.mine); this.others = new Map(s.others); }
      }
    } catch { /* no file, or one cut by a disk: the store is asked */ }
    for (const { segment, head } of waiting) {
      if (segment.id > this.upto && day(segment.at) === this.today) for (const c of head.counts) this.charge(head.kind, c.org, c.app, c.rows, c.bytes);
    }
  }

  private turn(): void {
    const d = day(this.now());
    if (d === this.today) return;
    this.today = d; this.mine = new Map(); this.others = new Map(); this.dirty = true;
  }

  private charge(kind: Kind, org: string, app: string, rows: number, bytes: number): void {
    add(this.mine, `${kind}\t${org}\t${app}`, rows, bytes);
    add(this.mine, `${kind}\t${org}`, rows, bytes);
    this.dirty = true;
  }

  private used(key: string): Sum {
    const a = this.mine.get(key), b = this.others.get(key);
    return { rows: (a?.rows ?? 0) + (b?.rows ?? 0), bytes: (a?.bytes ?? 0) + (b?.bytes ?? 0) };
  }

  /** What an app may still store today: the smaller of its own rest and its org's. */
  left(kind: Kind, org: string, app: string): Sum & { by: LeftOut } {
    this.turn();
    const a = this.used(`${kind}\t${org}\t${app}`), o = this.used(`${kind}\t${org}`), d = DAY[kind];
    const app_ = { rows: Math.max(0, d.app.rows - a.rows), bytes: Math.max(0, d.app.bytes - a.bytes) };
    const org_ = { rows: Math.max(0, d.org.rows - o.rows), bytes: Math.max(0, d.org.bytes - o.bytes) };
    return { rows: Math.min(app_.rows, org_.rows), bytes: Math.min(app_.bytes, org_.bytes), by: org_.rows < app_.rows || org_.bytes < app_.bytes ? 'org_day' : 'app_day' };
  }

  /** Takes a row out of today's allowance, or says which one is used up. */
  take(kind: Kind, org: string, app: string, bytes: number): LeftOut | null {
    this.turn();
    const appKey = `${kind}\t${org}\t${app}`;
    const a = this.used(appKey), o = this.used(`${kind}\t${org}`), d = DAY[kind];
    if (a.rows + 1 > d.app.rows || a.bytes + bytes > d.app.bytes) return 'app_day';
    if (o.rows + 1 > d.org.rows || o.bytes + bytes > d.org.bytes) return 'org_day';
    if (!this.mine.has(appKey) && this.mine.size >= 2 * APPS_A_DAY) return 'org_day';
    this.charge(kind, org, app, 1, bytes);
    return null;
  }

  /** The batch these were taken for was not kept. */
  giveBack(kind: Kind, counts: readonly Count[]): void {
    for (const c of counts) for (const key of [`${kind}\t${c.org}\t${c.app}`, `${kind}\t${c.org}`]) {
      const s = this.mine.get(key);
      if (s) { s.rows = Math.max(0, s.rows - c.rows); s.bytes = Math.max(0, s.bytes - c.bytes); }
    }
    this.dirty = true;
  }

  /** A batch is on the disk. */
  written(id: string): void { if (id > this.upto) this.upto = id; this.dirty = true; }

  /** For the usage table: what was stored of an app, or left out and why. Usage of the usage table is not kept. False:
   *  there is no room to say it. */
  tell(kind: Kind, org: string, app: string, reason: string, rows: number, bytes: number): boolean {
    if (kind === 'usage' || (!rows && !bytes)) return true;
    const key = `${kind}\t${org}\t${app}\t${reason}`;
    if (this.untold.size >= UNTOLD_MAX && !this.untold.has(key)) return false;
    add(this.untold, key, rows, bytes);
    return this.dirty = true;
  }

  /** What was not told yet, as rows of this minute; without `all` only what was left out. */
  drain(all: boolean): UsageRow[] {
    const minute = `${new Date(this.now()).toISOString().slice(0, 16)}:00Z`, rows: UsageRow[] = [];
    for (const [k, s] of this.untold) {
      const [signal, org_id, app_id, reason] = k.split('\t') as [UsageRow['signal'], string, string, string];
      if (!all && reason === 'stored') continue;
      rows.push({ org_id, app_id, minute, signal, reason, ...s });
      this.untold.delete(k); this.dirty = true;
    }
    return rows;
  }

  /** What every other writer stored today. Throws StoreError. */
  async askOthers(writeUrl: string): Promise<void> {
    this.turn();
    const asked = this.today, since = new Date(`${asked}T00:00:00Z`);
    const text = await statement(writeUrl, `SELECT signal, org_id, app_id, sum(rows), sum(bytes) FROM app_usage FINAL
WHERE minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')} AND reason = 'stored' AND NOT startsWith(writer, {me:String})
GROUP BY signal, org_id, app_id FORMAT TSVRaw`, {
      params: { since, until: new Date(since.getTime() + 86_400_000), me: `${this.box}.` }, timeoutMs: 10_000,
      settings: { max_execution_time: 8, max_memory_usage: 268_435_456, max_threads: 2, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    });
    this.turn();
    if (asked !== this.today) return;
    const next: Sums = new Map();
    for (const l of text.split('\n')) {
      const [kind, org, app, rows, bytes] = l.split('\t');
      if (bytes === undefined) continue;
      add(next, `${kind}\t${org}\t${app}`, Number(rows), Number(bytes)); add(next, `${kind}\t${org}`, Number(rows), Number(bytes));
    }
    this.others = next; this.known = true; this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.dirty || !this.known) return;
    this.dirty = false;
    const s: Saved = { v: 1, day: this.today, upto: this.upto, mine: [...this.mine], others: [...this.others], untold: [...this.untold] };
    const tmp = `${this.path}.tmp`;
    try {
      const f = await open(tmp, 'w', 0o600);
      try { await f.writeFile(JSON.stringify(s)); await f.sync(); } finally { await f.close(); }
      await rename(tmp, this.path);
    } catch (e) { this.dirty = true; throw e; }
  }
}
