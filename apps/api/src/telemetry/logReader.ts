// Reads what apps print out of their VMs, by byte position, and hands it on to
// be stored. Runs in the telemetry process of the control-plane box that leads
// its region, never in the control plane itself.
//
// The log file in the VM is the buffer: when something on our side is slow, full
// or down, reading waits and the file keeps the lines. Three things follow:
//
//   a position  is (VM, boot, byte). A boot is one cold start, with which the
//               file begins anew. A resume from sleep goes on in both. A file
//               that got shorter within its boot begins anew as well, and is
//               named after the boot and how often that happened (anew).
//   progress    moves over bytes only once their lines are on this machine's
//               disk, or it was decided to leave them out. So every byte before
//               it is dealt with. What the store has confirmed is written there
//               as well (app_log_progress), for a reader on another box.
//   a double    is harmless: the same line has the same position (logLines.ts).
//
// The guest writes the file and answers the reads. Whose lines they are comes
// from the control plane's own rows (apps/logFeed.ts). From the guest come only
// bytes, sizes and the boot's name, and those tell its own lines apart and
// nobody else's. How much is read is in logBudget.ts.
import type { GuestVm, readPiece, readSmall } from './guestFile';
import { BEHIND, BEHIND_KEEP, DAY, FIRST, GiB, LAST, LAST_MS, LINE_COST, MiB, READ_MAX, READ_MIN, TRICKLE_APP, TRICKLE_MS, TRICKLE_ORG } from './limits';
import { type Grant, type Left, LogBudget, type Over } from './logBudget';
import { readLine } from './logLevel';
import { CONTEXT, lastLines, takeLines } from './logLines';
import { doneTo, joined, type Range } from './ranges';
import type { LogRow, ProgressRow } from './rows';

export const LOG_FILE = '/var/log/pt-app.log';
export const BOOT_FILE = '/proc/sys/kernel/random/boot_id';

/** A VM to be read. All of it is the control plane's word. */
export type FeedVm = GuestVm & {
  org: string; app: string; release: number;
  /** Whose secrets its lines may hold. */
  deployment: string;
  /** Changes with every start, also one that resumes. */
  started: string;
  /** Its release was replaced or given up: it will be deleted soon. */
  leaving?: boolean;
};
/** The secrets of releases. null: they cannot be read, so nothing that release prints may be stored. */
export type Secrets = Record<string, string[] | null>;
/** Which VMs one feed names. `first` and `last`: of a whole round, which names all of them. */
export type Page = { first: boolean; last: boolean };
/** Goes with a batch, and comes back when the store has it: these bytes of that boot. */
export type Note = { sandbox: string; boot: string; range: Range };

export type Deps = {
  piece: typeof readPiece; small: typeof readSmall;
  /**
   * Resolves once the rows are on this machine's disk, with how many: the others are over the day's allowance, and counted.
   * Then the note does not come back. Rejects when it has no room for any: they are read again. `since`: when they were read.
   */
  ship(rows: LogRow[], note?: Note, since?: number): Promise<number>;
  /** Somebody waits for what was shipped: it is written at once, not when its batch is full. */
  hurry(): void;
  /** Counts what is not handed on, and why. */
  leftOut(org: string, app: string, reason: string, rows: number, bytes: number): void;
  /** Room in memory, or null: none now. */
  reserve(bytes: number): (() => void) | null;
  /** What is left of today's allowance. */
  left(org: string, app: string): Left;
  /** The newest file of a boot, up to where it is dealt with, and Cursor.was, as the store was told. Both throw when it does not answer. */
  progress(vm: FeedVm, boot: string, signal: AbortSignal): Promise<{ boot: string; to: number; was: number }>;
  tell(rows: ProgressRow[]): Promise<unknown>;
  now(): number;
  sleep(ms: number): Promise<unknown>;
};

/** A feed older than this says nothing any more: another box may be reading. */
export const FEED_MS = 30_000;
/** One look at a VM, with all it asks of the guest. */
const LOOK_MS = 6_000;
/** The next look: while more waits than was read, after lines came, and at most when none do; and in a VM's first half minute. */
const MORE_MS = 500, DATA_MS = 2_000, QUIET_MS = 10_000, SOON_MS = 1_000, NEW_MS = 30_000;
/** A VM that failed three times in a row. */
const FAILED_MS = 60_000;
/** An unfinished line is taken as it is after this. */
const LINE_MS = 10_000;
/** The boot is asked for this often even when nothing says it changed. */
const BOOT_MS = 60_000;
/** How long the store may take to say where to go on, and before a last read. Without an answer lines may be read twice, which harms nobody. */
const ASK_MS = 2_000, ASK_LAST_MS = 500;
/** After the store did not answer, and after this machine's disk had no room for lines. Room in memory is back sooner: MORE_MS. */
const STORE_MS = 10_000, REFUSED_MS = 5_000;
/** In a last read: between two looks that brought nothing, and after one that failed. */
const AGAIN_MS = 50, AGAIN_FAILED_MS = 250;
/** Progress is written for all VMs at once, of those where it moved, and once a day of the others: rows expire. */
const TELL_MS = 30_000, TELL_AGAIN_MS = 86_400_000;
/** How long a boot's name is, and how much of a file is looked at to see that nothing was written there. */
const BOOT_CHARS = 36, HOLE = 4096;
/** VMs whose place is remembered: those that run, and those asleep. */
const REMEMBERED = 20_000, REMEMBER_MS = 8 * 86_400_000;
/** Lines of our own that this machine had no room for: they are tried again, also after a restart. */
const UNSAID = 1_000;
/** What a read holds in memory for each of its bytes, until its lines are handed on: the bytes, the text, the rows and their JSON. Measured: at most 15. */
const HOLDS = 16;

/** Why lines are left out, as the app's log says it where they are missing. */
const LEFT_OUT: Record<string, string> = {
  app_day: 'today\'s stored logs of this app are used up',
  org_day: 'today\'s stored logs of this organization are used up',
  behind: 'they came faster than they are read',
  start: 'they are from before this log was read for the first time',
};
const mib = (bytes: number) => (bytes < MiB / 10 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / MiB).toFixed(1)} MiB`);

type Cursor = {
  /** The boot, and after a dot how often its file began anew since. */
  boot: string;
  /** Every byte before this is dealt with: its line is on this machine's disk, or was left out. */
  next: number;
  /** Which bytes are in the store, or were left out before others that are. */
  stored: Range[];
  /** The next read has to begin before `next` (logLines.ts Taken.open). */
  open: boolean;
  /** `next` is in a line whose beginning was left out, for this reason. */
  seek: string | null;
  /** From here to `next` lines were left out, all or some, and it is not known that the store has the others: the note of the next batch says so for them too, since batches go there in turn. */
  gap: number | null;
  /** From here on lines were left out, and the line that says so and why is not on this machine's disk yet: it goes with the next batch. */
  missing: { from: number; why: string } | null;
  /** The log was emptied when it was read up to here, and nobody knows yet where its app writes on (writesOn). Nothing of the new file is read before. Else 0. */
  was: number;
  /** Nobody is known to have read this boot. */
  fresh: boolean;
  /** The store was asked about it since this reader began, or began again. */
  asked: boolean;
  told: number; toldAt: number; usedAt: number;
  /** The last thing said of it in the log, by its key. */
  said: string;
  /** What of the file was not read when it was last looked at, or null: nobody has seen how long it is. */
  unread: number | null;
};
type Vm = {
  f: FeedVm; c: Cursor | null;
  /** The look under way, until its lines are on the disk: whether it saw the file's end (Seen.end) and has all before it. */
  busy: Promise<boolean> | null;
  /** Its lines are on their way to the disk. */
  handing: boolean;
  /** Ends what that look asks for. What it has read is still handed on. */
  stop: AbortController | null;
  since: number; nextAt: number; every: number; fails: number; bootAt: number;
  /** The file's size, as the guest last said, or null: it did not since the VM's boot is known. */
  size: number | null;
  want: number;
  /** Since when a line has been unfinished, or 0. */
  waiting: number;
  /** What a byte of what waits to be read counts as (costPerByte), as the newest read of it found; 1 before one did. */
  ratio: number;
  /** How long the file was when a look last chose where to read on from, as it was too far behind (tooFar), or 0. */
  tailEnd: number;
  /** When it was last seen to be read to its end (Seen.end), or 0. */
  endAt: number;
  /** The read of its last lines, which is under way. */
  last: Promise<boolean> | null;
};
/** What a look found. */
type Seen = {
  /** Puts its lines on this machine's disk and moves over them, or says false: it had no room. null: there are none. */
  hand: (() => Promise<boolean>) | null;
  /** With them the file is dealt with to its end: the VM was asked for its boot after it said how long the file is, and is still in the one that was read. */
  end: boolean;
};
const NOTHING: Seen = { hand: null, end: false };
type State = { v: 3; vms: [sandbox: string, boot: string, next: number, stored: Range[], usedAt: number, seek: string | null, gap: number | null, was: number, unread: number | null, missing: Cursor['missing']][]; unsaid: LogRow[] };

export class LogReader {
  private vms = new Map<string, Vm>();
  /** Those named in this round so far. null: its beginning was not heard. */
  private named: Set<string> | null = null;
  /** How many VMs each app has. */
  private siblings = new Map<string, number>();
  private kept = new Map<string, Cursor>();
  private secrets = new Map<string, string[] | null>();
  private budget: LogBudget;
  private feedAt = -Infinity;
  /** The store is not asked before this. */
  private storeAt = -Infinity;
  /** The day it is, and the apps whose log says that its allowance is used up. */
  private day = '';
  private limited = new Set<string>();
  private dirty = false;
  private toldAt = -Infinity;
  /** Lines of our own that are not on this machine's disk yet, and which of them are on their way there. */
  private unsaid = new Map<string, LogRow>();
  private saying = new Set<string>();

  constructor(private d: Deps, saved?: string | null) {
    this.budget = new LogBudget(d.now());
    if (saved) this.restore(saved);
  }

  /**
   * The VMs that run now: all of them, or a part. One that a whole round did not name is read no more. Returns the
   * releases whose secrets are not known here: until they are, their VMs wait.
   */
  feed(vms: readonly FeedVm[], secrets: Secrets = {}, page: Page = { first: true, last: true }): string[] {
    const now = this.d.now();
    // Another reader may have had its turn since.
    if (now - this.feedAt > FEED_MS) for (const c of this.kept.values()) c.asked = false;
    this.feedAt = now;
    for (const [id, s] of Object.entries(secrets)) this.secrets.set(id, s);
    if (page.first) this.named = new Set();
    for (const f of vms) {
      this.named?.add(f.sandbox);
      const v = this.vms.get(f.sandbox);
      if (!v) this.vms.set(f.sandbox, this.met(f, now));
      else {
        if (v.f.started !== f.started) Object.assign(v, { since: now, nextAt: Math.min(v.nextAt, now), every: DATA_MS, fails: 0, bootAt: 0 });
        else if (f.leaving && !v.f.leaving) v.nextAt = Math.min(v.nextAt, now);
        v.f = f;
      }
    }
    if (page.last && this.named) {
      const releases = new Set<string>();
      for (const [id, v] of this.vms) if (this.named.has(id)) releases.add(v.f.deployment); else this.vms.delete(id);
      for (const id of this.secrets.keys()) if (!releases.has(id)) this.secrets.delete(id);
      this.named = null;
    }
    this.siblings.clear();
    for (const { f } of this.vms.values()) this.siblings.set(f.app, (this.siblings.get(f.app) ?? 0) + 1);
    return [...new Set(vms.map((f) => f.deployment))].filter((id) => !this.secrets.has(id));
  }

  private met(f: FeedVm, now: number): Vm {
    return { f, c: this.kept.get(f.sandbox) ?? null, busy: null, handing: false, stop: null, since: now, nextAt: now, every: DATA_MS, fails: 0, bootAt: 0, size: null, want: READ_MIN, ratio: 1, tailEnd: 0, waiting: 0, endAt: 0, last: null };
  }

  /**
   * This VM is about to go for good: read it to its end now. True once its end was seen and all before it is on this
   * machine's disk, or was left out and counted; false after LAST_MS without. Then what is known to be missing is
   * counted, and the log says so. `runs`: whether there is anybody to ask. It need not be in a feed: the VM can be as
   * new as that, or read by another box.
   */
  async last(f: FeedVm, secrets: string[] | null, runs = true): Promise<boolean> {
    const known = this.vms.get(f.sandbox);
    if (!runs) {
      // Asleep, so nobody can say where its file ends. It is only known what was still missing when it was last looked at.
      const c = this.kept.get(f.sandbox);
      if (c && c.unread !== 0) this.gone(known ?? this.met(f, this.d.now()), c, c.unread ?? 0, 'this VM was deleted while it slept, before its last lines were read');
      return false;
    }
    const v = known ?? this.met(f, this.d.now());
    this.secrets.set(f.deployment, secrets);
    const read = await (v.last ??= this.toTheEnd(v).finally(() => { v.last = null; }));
    if (!read) {
      this.gone(v, v.c, unreadOf(v) ?? 0, `this VM ended before its last lines were read; ${v.endAt ? `up to ${this.sinceEnd(v)} of lines are` : 'they are'} missing`);
    }
    return read;
  }
  private gone(v: Vm, c: Cursor | null, unread: number, text: string): void {
    if (c) this.sayMissing(v.f, c);
    this.count(v.f, 'missed', 0, unread);
    if (c) c.unread = 0;
    this.say(v, c, `ended:${v.f.sandbox}:${c?.boot ?? ''}`, text);
  }
  private async toTheEnd(v: Vm): Promise<boolean> {
    const until = this.d.now() + LAST_MS, left = () => until - this.d.now();
    /** Waits for the look under way, while there is time. True: it saw the end. */
    const over = async (): Promise<boolean> => {
      while (v.busy && left() > 0) {
        if (v.handing) this.d.hurry();
        const end = await Promise.race([v.busy, this.d.sleep(Math.min(AGAIN_MS, left())).then(() => null)]);
        if (end !== null) return end;
      }
      return false;
    };
    // A look from before may have been too early for the last line, and whatever it waits for is not worth it now.
    v.stop?.abort();
    await over();
    while (left() > 0) {
      const next = v.c?.next ?? 0;
      if (this.turn(v, this.d.now(), true)) {
        if (await over()) return true;
        if (left() <= 0) break;
        // It brought lines: go on at once.
        if (v.c && v.c.next > next) continue;
      }
      await this.d.sleep(Math.min(v.fails ? AGAIN_FAILED_MS : AGAIN_MS, left()));
    }
    v.stop?.abort();
    return false;
  }

  /** Start every look that is due and has room. Called several times a second; returns at once. */
  tick(): void {
    const now = this.d.now();
    if (now - this.feedAt > FEED_MS || !this.budget.room(now)) return;
    const due = [...this.vms.values()].filter((v) => v.nextAt <= now && !v.busy && !v.last);
    // Whose org had least of late goes first, so nobody waits for one that floods.
    const rank = new Map<string, number>();
    for (const v of due) if (!rank.has(v.f.org)) rank.set(v.f.org, this.budget.rank(v.f.org, now));
    due.sort((a, b) => rank.get(a.f.org)! - rank.get(b.f.org)! || a.nextAt - b.nextAt);
    for (const v of due) {
      if (!this.budget.room(now)) return;
      if (this.budget.room(now, v.f.org)) this.turn(v, now);
    }
  }

  /** One look at one VM, if there is room for it. False: there is none now. */
  private turn(v: Vm, now: number, last = false): boolean {
    // Not told yet. The next feed says.
    if (!this.secrets.has(v.f.deployment)) return false;
    const grant = this.budget.ask(v.f, v.want, now, this.d.left(v.f.org, v.f.app), 1 / (this.siblings.get(v.f.app) ?? 1), last);
    if (!grant) return false;
    const free = this.d.reserve(grant.bytes * HOLDS);
    if (!free) { grant.done(0, 0, now); return false; }
    const stop = v.stop = new AbortController();
    v.busy = (async () => {
      const did = { read: 0, cost: 0 };
      let seen = NOTHING;
      try { seen = await this.look(v, grant, did, AbortSignal.any([stop.signal, AbortSignal.timeout(LOOK_MS)]), last); v.fails = 0; }
      catch {
        // Unless it was given up here: that is no fault of the guest.
        if (!stop.signal.aborted) v.fails++;
        v.nextAt = this.d.now() + (v.fails >= 3 && now - v.since >= NEW_MS ? FAILED_MS : DATA_MS);
      }
      const at = this.d.now();
      grant.done(did.read, did.cost, at);
      // A guest that takes long to answer has its place for a fifth of the time at the most.
      v.nextAt = Math.max(v.nextAt, at + (at - now) * 4);
      // The lines have their own room from here on, and nobody waits for the disk but this VM.
      const handed = seen.hand?.();
      v.handing = !!handed;
      free();
      const end = await handed !== false && seen.end;
      v.handing = false;
      if (end) v.endAt = now;
      const unread = unreadOf(v);
      if (v.c && unread !== null && unread !== v.c.unread) { v.c.unread = unread; this.dirty = true; }
      v.busy = null;
      return end;
    })();
    return true;
  }

  /** Reads what is new and cuts it into lines. */
  private async look(v: Vm, grant: Grant, did: { read: number; cost: number }, signal: AbortSignal, last: boolean): Promise<Seen> {
    const began = this.d.now(), f = v.f, secrets = this.secrets.get(f.deployment) ?? null;
    if (!v.c) await this.sameBoot(v, signal);
    const c = v.c!;
    c.usedAt = began;
    await this.askStore(v, c, signal, last);
    /** `ends`: the file is said to be no longer than what was read of it. */
    const nothingNew = async (ends: boolean): Promise<Seen> => {
      v.waiting = 0; v.want = READ_MIN;
      this.later(v, grant, began, false);
      // Another boot's file can be as long by chance. That is not asked for every time.
      return { hand: null, end: ends && (last || began - v.bootAt >= BOOT_MS) && await this.sameBoot(v, signal) };
    };
    if (c.was && !await this.writesOn(f, c, signal)) { v.size = 0; return nothingNew(true); }

    // This look asked how long the file is, and chose where to read on from by that.
    let sized = false;
    if (!secrets || grant.over || v.want >= READ_MAX) {
      // Only how long the file is: a place past its end answers with nothing else. So nothing is read to be passed over.
      const { size } = await this.d.piece(f, LOG_FILE, Number.MAX_SAFE_INTEGER, 1, signal);
      if (!await this.sameBoot(v, signal)) return NOTHING;
      v.size = size;
      sized = true;
      if (!secrets) {
        this.leaveOut(v, c, size, 'no_secrets');
        this.say(v, c, `no_secrets:${f.sandbox}:${c.boot}`, 'what this VM prints is not stored, because the release\'s secrets could not be read to mask them');
        v.nextAt = began + QUIET_MS;
        return { hand: null, end: true };
      }
      if (grant.over) {
        this.leaveOut(v, c, size - grant.bytes, grant.over);
        this.sayLimit(v, grant.over, began);
      } else if (this.tooFar(v, c, size, last)) {
        // Somebody may have read most of it. The store says, once it answers.
        if (c.fresh && !c.asked && !last) { v.nextAt = began + STORE_MS; return NOTHING; }
        this.leaveOut(v, c, size - (last ? LAST : c.fresh ? FIRST : BEHIND_KEEP), c.fresh && !last ? 'start' : 'behind');
        v.tailEnd = size;
      }
    }

    let from = c.next;
    const at = c.open || c.seek !== null ? Math.max(0, from - CONTEXT) : from, had = from - at;
    const r = await this.d.piece(f, LOG_FILE, at, had + grant.bytes, signal);
    did.read = r.bytes.length;
    const got = r.bytes.length - had;
    // Shorter than what was read of it: another boot's file, or this boot's was emptied.
    if (r.size < from) {
      if (await this.sameBoot(v, signal)) { this.anew(v, c); this.later(v, grant, began, true); }
      return NOTHING;
    }
    v.size = r.size;
    if (got <= 0) return nothingNew(r.size === from);
    // These are this boot's bytes only if the VM is still in it now that they are here.
    if (!await this.sameBoot(v, signal)) return NOTHING;
    v.ratio = costPerByte(r.bytes.subarray(had));

    if (grant.over) {
      // Short lines count more than their bytes: of what came, the last that there is room for.
      this.leaveOut(v, c, from + lastLines(r.bytes.subarray(had), grant.bytes), grant.over);
      from = c.next;
    } else if (!sized && this.tooFar(v, c, r.size, last)) { v.want = READ_MAX; return NOTHING; }

    const full = got >= grant.bytes;
    const take = (whole: boolean) => takeLines(r.bytes, at, from, secrets, { whole, seek: c.seek !== null, room: grant.bytes });
    let t = take(false);
    if (t.next === from) {
      // Not one line is finished. Its end is further on than this read went, or not there yet.
      if (!full) v.waiting ||= began;
      if ((full && v.want >= READ_MAX) || (v.waiting && (last || began - v.waiting >= LINE_MS))) t = take(true);
    }
    const moved = t.next > from;
    if (moved) v.waiting = !full && at + r.bytes.length > t.next ? began : 0;
    // What is left, as its lines will count: like those of this read, of which a short one counts many times its bytes (LINE_COST).
    const rest = (r.size - t.next) * (moved ? Math.max(1, t.cost / (t.next - from)) : 1);
    v.want = full && !moved ? READ_MAX : Math.min(READ_MAX, Math.max(READ_MIN, rest));
    this.later(v, grant, began, moved, moved && rest >= READ_MIN);
    if (!moved) return NOTHING;

    did.cost = t.cost;
    const ts = new Date(began).toISOString(), range: Range = [c.gap ?? from, t.next];
    const rows = t.lines.map((l): LogRow => {
      const { level, trace } = readLine(l.text);
      return { org_id: f.org, app_id: f.app, ts, sandbox_id: f.sandbox, boot: c.boot, pos: l.pos, release: f.release, source: 'app', level, trace_id: trace, line: l.text, cut_bytes: l.cut };
    });
    const { skipped, health, next, open } = t;
    // First in the batch, so it is there if anything of it is.
    const why = this.whyMissing(f, c, from + t.skipped, ts);
    if (why) rows.unshift(why);
    return { end: next >= r.size, hand: async () => {
      let taken = 0;
      // Refused: nothing moved, so they are read again.
      if (rows.length) try { taken = await this.d.ship(rows, { sandbox: f.sandbox, boot: c.boot, range }, began); } catch (e: any) { v.nextAt = this.d.now() + (e?.reason === 'memory' ? MORE_MS : REFUSED_MS); return false; }
      // Either its note comes back, or nothing of it is on its way to the store, or it waits for the next batch.
      const all = taken > 0 && taken === rows.length, none = !taken && c.gap === null;
      if (none) c.stored = joined(c.stored, [range]);
      if (skipped) this.count(f, c.seek ?? 'trimmed', 0, skipped);
      if (health.rows) this.count(f, 'health_check', health.rows, health.bytes);
      c.next = next;
      c.open = open;
      c.seek = null;
      c.gap = all || none ? null : range[0];
      // It may be among those that were not taken. Said twice it is one line.
      if (why && !all) this.put(why);
      // Another box used up the day meanwhile: from the first that was not taken on they are missing.
      const first = all ? undefined : rows[taken || (why ? 1 : 0)];
      c.missing = first ? { from: first.pos!, why: this.d.left(f.org, f.app).by } : null;
      c.fresh = false;
      return this.dirty = true;
    } };
  }
  /** When this VM is looked at again. */
  private later(v: Vm, grant: Grant, began: number, moved: boolean, more = false): void {
    v.every = v.f.leaving || began - v.since < NEW_MS ? SOON_MS : moved ? DATA_MS : Math.min(QUIET_MS, v.every * 1.5);
    v.nextAt = grant.over ? this.budget.again(began) : began + (more ? MORE_MS : v.every);
    if (v.waiting && !grant.over) v.nextAt = Math.min(v.nextAt, Math.max(began + SOON_MS, v.waiting + LINE_MS));
  }

  /**
   * So far behind that it goes on near the end. Of a log this reader reads on, what came after the end it last chose
   * to keep (v.tailEnd) counts as its lines do (v.ratio, of the newest bytes read): an org reads RATE_ORG of that a second,
   * so BEHIND bounds how long a new line waits. In bytes, 32 MiB of 50-byte lines are 4 minutes of reading, and a flood
   * that went on past the look that left lines out kept its newest line away that long. The end it kept counts in bytes.
   */
  private tooFar(v: Vm, c: Cursor, size: number, last: boolean): boolean {
    if (last || c.fresh) return size - c.next > (last ? LAST : FIRST);
    const tail = Math.max(0, Math.min(size, v.tailEnd) - c.next);
    return tail + (size - c.next - tail) * v.ratio > BEHIND;
  }
  /** Go on at `to`, if that is further, and count what is passed over. */
  private leaveOut(v: Vm, c: Cursor, to: number, why: string): void {
    if (to <= c.next) return;
    this.count(v.f, why, 0, to - c.next);
    c.gap ??= c.next;
    c.missing = { from: c.missing?.from ?? c.next, why };
    c.next = to;
    c.open = true;
    c.seek = why;
    c.fresh = false;
    v.waiting = 0;
    this.dirty = true;
  }

  /** The store has these bytes. Said once or more, also of a VM that is long gone. */
  confirmed(n: Note): void {
    const c = this.kept.get(n.sandbox);
    if (!c || c.boot !== n.boot) return;
    c.stored = joined(c.stored, [n.range]);
    this.dirty = true;
  }

  /** A cursor at the first byte of a file. */
  private begin(v: Vm, boot: string, was = 0): Cursor {
    if (v.c) this.sayMissing(v.f, v.c);
    v.c = { boot, next: 0, stored: [], open: false, seek: null, gap: null, missing: null, was, fresh: true, asked: false, told: 0, toldAt: 0, usedAt: this.d.now(), said: '', unread: null };
    v.tailEnd = 0;
    this.kept.set(v.f.sandbox, v.c);
    this.dirty = true;
    return v.c;
  }
  /**
   * Somebody emptied the log, or put another in its place, while the VM ran. It is read from its first byte under a name
   * of its own, since its places are not the old one's. The store is told at once, so another reader finds which it is.
   */
  private anew(v: Vm, old: Cursor): void {
    this.count(v.f, 'missed', 0, unreadOf(v) ?? 0);
    const [boot, n = '0'] = old.boot.split('.'), c = this.begin(v, `${boot}.${Number(n) + 1}`, old.next);
    // This reader saw it begin.
    Object.assign(c, { fresh: false, asked: true, told: -1 });
    this.toldAt = -Infinity;
    v.size = null;
    v.waiting = 0;
    v.want = READ_MIN;
    this.say(v, c, `emptied:${v.f.sandbox}:${c.boot}`, `this app's log was emptied or replaced in its VM; ${this.before(v)}`);
  }

  /**
   * Where the app of an emptied log writes on. One that opened it without O_APPEND does so at the place where it was:
   * before that nothing is written, so that is where to go on. False: it has not printed since, so nobody can tell.
   */
  private async writesOn(f: FeedVm, c: Cursor, signal: AbortSignal): Promise<boolean> {
    const n = Math.min(c.was, HOLE), r = await this.d.piece(f, LOG_FILE, c.was - n, n + 1, signal);
    if (!r.size) return false;
    if (r.bytes.length > n && r.bytes.subarray(0, n).every((b) => b === 0)) { c.next = c.was; c.stored = [[0, c.was]]; }
    c.was = 0;
    return this.dirty = true;
  }

  /** Asks which boot the VM is in. False: another one than was read, whose file begins at its first byte. */
  private async sameBoot(v: Vm, signal: AbortSignal): Promise<boolean> {
    const boot = (await this.d.small(v.f, BOOT_FILE, 64, signal)).trim();
    if (!/^[0-9a-f-]{36}$/.test(boot)) throw new Error('the guest sent no boot id');
    v.bootAt = this.d.now();
    if (v.c?.boot.startsWith(boot)) return true;
    const old = v.c, unread = unreadOf(v) ?? 0;
    this.begin(v, boot);
    v.nextAt = v.bootAt;
    if (old) {
      this.count(v.f, 'missed', 0, unread);
      this.say(v, v.c!, `restarted:${v.f.sandbox}:${boot}`, `this VM restarted; ${this.before(v)}`);
    }
    v.size = null;
    v.waiting = v.endAt = 0;
    return false;
  }
  /** What may be missing before something nobody saw happen: what was printed since the end was last seen. That can be long ago (LogBudget.again, FAILED_MS). */
  private before(v: Vm): string { return v.endAt ? `up to ${this.sinceEnd(v)} of lines before that may be missing` : 'earlier lines may be missing'; }
  private sinceEnd(v: Vm): string {
    const s = Math.max(1, Math.ceil((this.d.now() - v.endAt) / 1000));
    return s <= 120 ? `${s} s` : `${Math.ceil(s / 60)} min`;
  }

  /** Once for each boot, and again after another reader had its turn: go on from where the store has everything. */
  private async askStore(v: Vm, c: Cursor, signal: AbortSignal, last: boolean): Promise<void> {
    const f = v.f;
    if (c.asked || this.d.now() < this.storeAt) return;
    const late = new AbortController();
    void this.d.sleep(last ? ASK_LAST_MS : ASK_MS).then(() => late.abort());
    let to: number, boot: string, was: number;
    try { ({ to, boot, was } = await this.d.progress(f, c.boot.slice(0, BOOT_CHARS), AbortSignal.any([signal, late.signal]))); }
    catch { if (!signal.aborted) this.storeAt = this.d.now() + STORE_MS; return; }
    c.asked = true;
    const nth = (name: string) => Number(name.slice(BOOT_CHARS + 1));
    // Begun anew since, as the other reader saw. Or as this one did, and the store was told of the file before.
    if (nth(boot) > nth(c.boot)) { Object.assign(c, { boot, next: 0, stored: [], open: false, seek: null, gap: null, missing: null, was, fresh: false }); v.tailEnd = 0; }
    if (!to || nth(boot) < nth(c.boot)) return;
    c.stored = joined(c.stored, [[0, to]]);
    c.fresh = false;
    c.was = 0;
    if (to > c.next) { c.next = to; c.open = true; c.seek = c.gap = c.missing = null; }
  }

  /** Says where lines are missing, how much up to `to`, and why. It has the place of the first of them. */
  private whyMissing(f: FeedVm, c: Cursor, to: number, ts: string): LogRow | null {
    const m = c.missing, why = m && LEFT_OUT[m.why];
    return why ? { org_id: f.org, app_id: f.app, ts, sandbox_id: f.sandbox, boot: c.boot, pos: m.from, event_key: `left_out:${m.why}`, release: f.release, source: 'platform', level: 'warn', line: `platinum: ${mib(to - m.from)} of lines are left out here: ${why}` } : null;
  }
  /** Of a file that is read no more: no batch comes after them. */
  private sayMissing(f: FeedVm, c: Cursor): void {
    const row = this.whyMissing(f, c, c.next, new Date(this.d.now()).toISOString());
    c.missing = null;
    if (row) this.put(row);
  }

  /** A line of our own. The same event has the same key, whoever says it and however often. */
  private say(v: Vm, c: Cursor | null, key: string, text: string): void {
    if (c?.said === key) return;
    if (c) c.said = key;
    const f = v.f;
    this.put({ org_id: f.org, app_id: f.app, ts: new Date(this.d.now()).toISOString(), sandbox_id: f.sandbox, event_key: key, release: f.release, source: 'platform', level: 'warn', line: `platinum: ${text}` });
  }
  /** Keeps a line of our own until it is on this machine's disk. Past UNSAID the oldest is let go. */
  private put(row: LogRow): void {
    const key = `${row.app_id} ${row.sandbox_id} ${row.boot} ${row.pos} ${row.event_key}`;
    this.unsaid.set(key, row);
    for (const old of this.unsaid.keys()) if (this.unsaid.size > UNSAID) this.unsaid.delete(old); else break;
    this.dirty = true;
    void this.putAll([key]);
  }
  /** One that is not taken waits for the next settle, and one that the day has no room for until there is some. Each goes by itself, so it is known which were taken. */
  private async putAll(keys: Iterable<string>): Promise<void> {
    await Promise.all([...keys].map(async (key) => {
      const row = this.unsaid.get(key);
      if (!row || this.saying.has(key) || this.d.left(row.org_id, row.app_id).bytes <= Buffer.byteLength(JSON.stringify(row))) return;
      this.saying.add(key);
      try { if (await this.d.ship([row])) { this.unsaid.delete(key); this.dirty = true; } } catch {}
      this.saying.delete(key);
    }));
  }
  /** Once a day for each app, as its allowance is used up. */
  private sayLimit(v: Vm, over: Over, now: number): void {
    const day = new Date(now).toISOString().slice(0, 10), { org, app } = v.f;
    if (day !== this.day) { this.day = day; this.limited.clear(); }
    if (this.limited.has(app)) return;
    this.limited.add(app);
    const [whose, most, trickle] = over === 'org_day' ? ['this organization', DAY.logs.org.bytes, `${TRICKLE_ORG / MiB} MiB of all its apps together`] : ['this app', DAY.logs.app.bytes, `${TRICKLE_APP / MiB} MiB`];
    this.put({ org_id: org, app_id: app, ts: new Date(now).toISOString(), event_key: `log_limit:${day}`, source: 'platform', level: 'warn', line: `platinum: today's ${most / GiB} GiB of stored logs of ${whose} are used up. Until 00:00 UTC the last lines of every ${TRICKLE_MS / 60_000} minutes are stored, at most ${trickle}. The live log shows all lines` });
  }
  private count(f: FeedVm, reason: string, rows: number, bytes: number): void { this.d.leftOut(f.org, f.app, reason, rows, bytes); }

  /** Every few seconds: write down how far the store has everything. `all`: at the end. */
  async settle(all = false): Promise<void> {
    const now = this.d.now(), saying = this.putAll(this.unsaid.keys());
    if (all) await saying;
    // Two feeds are missing: another reader may be about to ask where to go on.
    all ||= now - this.feedAt > FEED_MS / 3;
    if (!all && now - this.toldAt < TELL_MS) return;
    const rows: ProgressRow[] = [], told: [Cursor, number][] = [];
    for (const [sandbox, { c, f }] of this.vms) {
      const to = c ? doneTo(c.stored) : 0;
      if (!c || (to === c.told && (!(to || c.was) || now - c.toldAt < TELL_AGAIN_MS))) continue;
      rows.push({ org_id: f.org, app_id: f.app, sandbox_id: sandbox, boot: c.boot, done_to: to, emptied_from: c.was, ts: new Date(now).toISOString() });
      told.push([c, to]);
    }
    if (rows.length) await this.d.tell(rows).then(() => { this.toldAt = now; for (const [c, to] of told) { c.told = to; c.toldAt = now; } }, () => {});
  }

  /** What has to be found again after a restart, or null: nothing changed since it was last asked for. It holds no line of an app and no secret. */
  state(): string | null {
    if (!this.dirty) return null;
    this.dirty = false;
    const now = this.d.now();
    const asleep = [...this.kept].filter(([id]) => !this.vms.has(id)).sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [id, c] of asleep) if (this.kept.size > REMEMBERED || now - c.usedAt > REMEMBER_MS) this.kept.delete(id);
    return JSON.stringify({ v: 3, vms: [...this.kept].map(([id, c]) => [id, c.boot, c.next, c.stored, c.usedAt, c.seek, c.gap, c.was, c.unread, c.missing]), unsaid: [...this.unsaid.values()] } satisfies State);
  }
  private restore(saved: string): void {
    let s: State;
    try { s = JSON.parse(saved); } catch { return; }
    // Of an earlier release: the store says where to go on.
    if (s?.v !== 3) return;
    for (const [id, boot, next, stored, usedAt, seek, gap, was, unread, missing] of s.vms) this.kept.set(id, { boot, next, stored, open: true, seek, gap, missing, was, fresh: next === 0 && !boot.includes('.'), asked: false, told: 0, toldAt: 0, usedAt, said: '', unread });
    for (const row of s.unsaid) this.put(row);
  }

  /** Whether lines are on their way to this machine's disk, or a guest is being read. */
  get busy(): boolean { for (const v of this.vms.values()) if (v.busy) return true; return false; }

  /** For the operator: how many VMs, how many of them cannot be read, and how much waits in them. */
  status(): { vms: number; unreadable: number; unread_bytes: number; feed_age_ms: number | null } {
    let unreadable = 0, unread = 0;
    for (const v of this.vms.values()) { if (v.fails >= 3) unreadable++; unread += unreadOf(v) ?? 0; }
    return { vms: this.vms.size, unreadable, unread_bytes: unread, feed_age_ms: this.feedAt > 0 ? this.d.now() - this.feedAt : null };
  }
}

/** What a byte of these lines counts as: its own and LINE_COST a line (an unfinished one as one). */
function costPerByte(bytes: Uint8Array): number {
  let lines = 0;
  for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, i + 1)) lines++;
  return bytes.length ? 1 + (LINE_COST * Math.max(1, lines)) / bytes.length : 1;
}
/** What of a VM's file is not dealt with, as far as is known. */
const unreadOf = (v: Vm) => (v.c && v.size !== null ? Math.max(0, v.size - v.c.next) : null);
