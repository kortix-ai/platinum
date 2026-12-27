// What each app and org has used of today's allowance (limits.ts DAY), and what the usage table is still to be told.
//
// `mine` is what this box took today. `others` is what the usage table says every other writer stored today, so a box
// that takes over from another goes on from there; it is asked again every few minutes. Both are saved beside the spool
// every few seconds and survive a restart; batches written after the last save are counted again from their files. So a
// crash gives back at most what was both taken and stored since that save, 5 s of it. A box whose file is gone or cut
// asks the store before it takes a row, for what it stored itself too: work nobody accounts for is not taken. What it
// stored in the last few minutes is not told there yet, and that much it may give twice.
//
// A control plane whose answer was lost sends its message again. So what it was told is kept here too, and in the file of
// the batch: it is told the same, and nothing is taken twice.
import { readFileSync } from 'node:fs';
import { APPS_A_DAY, DAY } from './limits';
import { statement } from './http';
import { type Kind, NOT_MISSING, type UsageRow } from './rows';
import { type Answer, type Count, type Head, type Segment, writeWhole } from './spool';

export type LeftOut = 'app_day' | 'org_day';
type Sum = { rows: number; bytes: number };
type Sums = Map<string, Sum>;
/** A row for the usage table with its identity: told twice, it counts once. */
type Told = UsageRow & { writer: string; flush: number; row: number };
/** `ended`: the process that wrote it stopped in order after that, so nothing it had to tell is missing. */
type Saved = { v: 1; ended: boolean; day: string; upto: string; mine: [string, Sum][]; others: [string, Sum][]; untold: [string, Sum][]; telling: Told[]; answers: Answer[] };

/** Usage nobody has been told yet is held for at most this many apps, reasons and minutes. */
const UNTOLD_MAX = 50_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const minuteOf = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}:00Z`;
const add = (m: Sums, key: string, rows: number, bytes: number) => { const s = m.get(key); if (s) { s.rows += rows; s.bytes += bytes; } else m.set(key, { rows, bytes }); };
const both = (kind: Kind, org: string, app: string) => [`${kind}\t${org}\t${app}`, `${kind}\t${org}`];

export class Books {
  /** Whether what was used today is known well enough to go on from. */
  known = false;
  /** Whether the process before this one left its books in order. */
  whole = false;
  /** The last batch that is in them, and in them as they are on the disk: what the files up to that one say of their
   *  messages is not lost with the files. None once this ends: what would be told of a file that goes then is not kept. */
  upto = ''; saved = '';
  private today: string;
  private mine: Sums = new Map();
  /** Taken, and not on the disk yet: not saved, as a crash loses it. */
  private open: Sums = new Map();
  private others: Sums = new Map();
  /** By signal, org, app, reason and the minute it was left out in; where nothing is missing there is no minute until it is told. */
  private untold: Sums = new Map();
  /** On its way to the usage table, unchanged from the first save to the last try. */
  private telling: Told[] = [];
  /** The last message of each control plane and kind. It sends the next only once it has the answer, so no other can come again. */
  private answers = new Map<string, Answer>();
  private dirty = false;
  /** The last batch that was in them when they were read. */
  private read = '';

  constructor(private path: string, private box: string, private now: () => number = Date.now) {
    this.today = day(now());
    try {
      const s = JSON.parse(readFileSync(path, 'utf8')) as Saved;
      if (s.v !== 1) return;
      const mine = new Map(s.mine), others = new Map(s.others);
      this.untold = new Map(s.untold); this.telling = [...s.telling]; this.answers = new Map(s.answers.map((a) => [a.key, a]));
      this.upto = this.saved = this.read = s.upto; this.whole = s.ended; this.known = this.dirty = true;
      // Of a later day than today only when the clock went back.
      if (s.day >= this.today) { this.today = s.day; this.mine = mine; this.others = others; }
    } catch { /* no file, or one that cannot be read: the store is asked */ }
  }

  /** A batch that waits from before the start: one that was written after the last save is not in the books yet. */
  found(s: Segment, head: Head): void {
    if (s.id <= this.read) return;
    for (const a of head.answers) this.answers.set(a.key, a);
    if (s.id > this.upto) this.upto = s.id;
    this.dirty = true;
    if (day(s.at) === this.today) for (const c of head.counts) this.charge(head.kind, c.org, c.app, c.rows, c.bytes);
  }

  /** A new day begins with new allowances. A clock that goes back changes nothing. */
  private turn(): void {
    const d = day(this.now());
    if (d <= this.today) return;
    this.today = d; this.mine = new Map(); this.open = new Map(); this.others = new Map(); this.dirty = true;
  }

  private charge(kind: Kind, org: string, app: string, rows: number, bytes: number): void {
    for (const key of both(kind, org, app)) add(this.mine, key, rows, bytes);
    this.dirty = true;
  }

  private used(key: string): Sum {
    const all = { rows: 0, bytes: 0 };
    for (const m of [this.mine, this.open, this.others]) { const s = m.get(key); if (s) { all.rows += s.rows; all.bytes += s.bytes; } }
    return all;
  }

  /** What an app may still store today: the smaller of its own rest and its org's. */
  left(kind: Kind, org: string, app: string): Sum & { by: LeftOut } {
    this.turn();
    const a = this.used(`${kind}\t${org}\t${app}`), o = this.used(`${kind}\t${org}`), d = DAY[kind];
    const app_ = { rows: Math.max(0, d.app.rows - a.rows), bytes: Math.max(0, d.app.bytes - a.bytes) };
    const org_ = { rows: Math.max(0, d.org.rows - o.rows), bytes: Math.max(0, d.org.bytes - o.bytes) };
    return { rows: Math.min(app_.rows, org_.rows), bytes: Math.min(app_.bytes, org_.bytes), by: org_.rows < app_.rows || org_.bytes < app_.bytes ? 'org_day' : 'app_day' };
  }

  /** Takes `rows` rows out of today's allowance, all of them, until written() or giveBack(); or none, and says which one they are too much for. */
  take(kind: Kind, org: string, app: string, bytes: number, rows = 1): LeftOut | null {
    this.turn();
    const [appKey, orgKey] = both(kind, org, app) as [string, string];
    const a = this.used(appKey), o = this.used(orgKey), d = DAY[kind];
    if (a.rows + rows > d.app.rows || a.bytes + bytes > d.app.bytes) return 'app_day';
    if (o.rows + rows > d.org.rows || o.bytes + bytes > d.org.bytes) return 'org_day';
    if (!this.mine.has(appKey) && !this.open.has(appKey) && this.mine.size + this.open.size >= 2 * APPS_A_DAY) return 'org_day';
    add(this.open, appKey, rows, bytes); add(this.open, orgKey, rows, bytes);
    return null;
  }

  /** The batch these were taken for was not kept. */
  giveBack(kind: Kind, counts: readonly Count[]): void {
    for (const c of counts) for (const key of both(kind, c.org, c.app)) {
      const s = this.open.get(key);
      // None: the day is over.
      if (s && (s.rows -= c.rows) <= 0) this.open.delete(key); else if (s) s.bytes -= c.bytes;
    }
  }

  /** A batch is on the disk, with what was taken for it and what was told of it. */
  written(id: string, kind: Kind, counts: readonly Count[], answers: readonly Answer[]): void {
    this.giveBack(kind, counts);
    for (const c of counts) this.charge(kind, c.org, c.app, c.rows, c.bytes);
    for (const a of answers) this.answers.set(a.key, a);
    if (id > this.upto) this.upto = id;
    this.dirty = true;
  }

  /** How many rows of a message were taken, if that is known. */
  answer(key: string, n: number): number | undefined { const a = this.answers.get(key); return a?.n === n ? a.taken : undefined; }
  /** None of its rows were taken, so no file says it. */
  tookNone(key: string, n: number): void { this.answers.set(key, { key, n, taken: 0 }); this.dirty = true; }
  /** Those of control planes that are not there any more. */
  forget(gone: (client: string) => boolean): void { for (const key of this.answers.keys()) if (gone(key.split(' ')[0]!)) { this.answers.delete(key); this.dirty = true; } }
  get answered(): number { return this.answers.size; }

  /** For the usage table: what was stored of an app, or left out, why, and when (ms). Usage of the usage table is not
   *  kept. False: there is no room to say it. */
  tell(kind: Kind, org: string, app: string, reason: string, rows: number, bytes: number, at: number): boolean {
    if (kind === 'usage' || (!rows && !bytes)) return true;
    const key = `${kind}\t${org}\t${app}\t${reason}\t${NOT_MISSING.includes(reason) ? '' : minuteOf(Math.min(at || Infinity, this.now()))}`;
    if (this.untold.size + this.telling.length >= UNTOLD_MAX && !this.untold.has(key)) return false;
    add(this.untold, key, rows, bytes);
    return this.dirty = true;
  }

  /** Makes rows of what was not told yet, of what has no minute only when `all`, and returns every row on its way. Save the
   *  books before a row leaves, and say told() once it is safe: a crash in between sends it again as it was. */
  seal(all: boolean, writer: string, flush: number): readonly Told[] {
    let row = 0;
    for (const [k, s] of this.untold) {
      const [signal, org_id, app_id, reason, minute] = k.split('\t') as [UsageRow['signal'], string, string, string, string];
      if (!all && !minute) continue;
      this.telling.push({ org_id, app_id, minute: minute || minuteOf(this.now()), signal, reason, ...s, writer, flush, row: row++ });
      this.untold.delete(k); this.dirty = true;
    }
    return this.telling;
  }
  /** The first `n` rows on their way are safe. */
  told(n: number): void { this.telling.splice(0, n); this.dirty = true; }

  /** The start of the first minute something was left out in and is not told yet, in ms. */
  oldest(): number {
    let first = '~';
    for (const k of this.untold.keys()) { const m = k.slice(k.lastIndexOf('\t') + 1); if (m && m < first) first = m; }
    for (const r of this.telling) if (!NOT_MISSING.includes(r.reason) && r.minute < first) first = r.minute;
    return first === '~' ? Infinity : Date.parse(first);
  }

  /** What every other writer stored today; and this box itself, while its own books are missing. Throws StoreError. */
  async askOthers(writeUrl: string): Promise<void> {
    this.turn();
    const asked = this.today, since = new Date(`${asked}T00:00:00Z`), known = this.known;
    const text = await statement(writeUrl, `SELECT signal, org_id, app_id, sum(rows), sum(bytes), startsWith(writer, {me:String}) AS own FROM app_usage FINAL
WHERE minute >= {since:DateTime('UTC')} AND minute < {until:DateTime('UTC')} AND reason = 'stored' AND NOT (own AND {known:UInt8})
GROUP BY signal, org_id, app_id, own FORMAT TSVRaw`, {
      params: { since, until: new Date(since.getTime() + 86_400_000), me: `${this.box}.`, known: Number(known) }, timeoutMs: 10_000,
      settings: { max_execution_time: 8, max_memory_usage: 268_435_456, max_threads: 2, max_result_rows: 200_000, result_overflow_mode: 'throw' },
    });
    this.turn();
    if (asked !== this.today || known !== this.known) return;
    const next: Sums = new Map();
    for (const l of text.split('\n')) {
      const [kind, org, app, rows, bytes, own] = l.split('\t');
      if (own === undefined) continue;
      if (own === '1') { this.charge(kind as Kind, org!, app!, Number(rows), Number(bytes)); continue; }
      add(next, `${kind}\t${org}\t${app}`, Number(rows), Number(bytes)); add(next, `${kind}\t${org}`, Number(rows), Number(bytes));
    }
    this.others = next; this.known = this.dirty = true;
  }

  private saving: Promise<void> = Promise.resolve();
  /** One after the other: whoever asked for it finds what it changed on the disk. `ended`: nothing comes after this. */
  save(ended = false): Promise<void> { return this.saving = this.saving.catch(() => {}).then(() => this.write(ended)); }
  private async write(ended: boolean): Promise<void> {
    if (!this.known || !(this.dirty || ended)) return;
    this.dirty = false;
    if (ended) this.saved = '';
    const s: Saved = { v: 1, ended, day: this.today, upto: this.upto, mine: [...this.mine], others: [...this.others], untold: [...this.untold], telling: this.telling, answers: [...this.answers.values()] };
    try { await writeWhole(this.path, [Buffer.from(JSON.stringify(s))]); if (!ended) this.saved = s.upto; } catch (e) { this.dirty = true; throw e; }
  }
}
