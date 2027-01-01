import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Books } from './books';
import { BEHIND, BEHIND_KEEP, DAY, FIRST, LAST, LINE_COST, READS_ALL, TRICKLE_APP, TRICKLE_MS } from './limits';
import { BOOT_FILE, type Deps, FEED_MS, type FeedVm, LOG_FILE, LogReader, type Note } from './logReader';
import { doneTo, joined, type Range } from './ranges';
import type { LogRow, ProgressRow } from './rows';
import { Refused } from './spool';

const T0 = 20_000 * 86_400_000 + 3_600_000, KiB = 1024, MiB = 1024 * KiB;
const enc = new TextEncoder();
let bootNo = 0;
const newBoot = () => `00000000-0000-4000-8000-${String(++bootNo).padStart(12, '0')}`;

/** A clock that stands still between steps, and the store, the disk and the guests around a reader. */
class World {
  now = T0;
  private timers: [number, () => void][] = [];
  guests = new Map<string, Guest>();
  shipped: { rows: LogRow[]; note?: Note; at: number; since?: number }[] = [];
  /** What was not handed on, by `app reason`. */
  leftOut = new Map<string, { rows: number; bytes: number }>();
  progress: ProgressRow[] = [];
  /** Up to where the store says a boot is done, by `sandbox boot`. */
  stored = new Map<string, number>();
  /** And how far the file before it was read, where that is still needed. */
  emptied = new Map<string, number>();
  /** What an app has left of its day, where it is not all of it. */
  left = new Map<string, number>();
  /** So many calls find that others took the memory meanwhile. */
  crowded = 0;
  storeUp = true; diskUp = true; memory = 64 * MiB; confirm = true;
  /** How long the store takes to say how far a log is, and a batch until it is on the disk. */
  storeMs = 0; lingerMs = 0;
  private soon: (() => void)[] = [];
  readers: LogReader[] = [];

  sleep(ms: number): Promise<void> { return new Promise((r) => this.timers.push([this.now + ms, r])); }
  /** What `p` says, unless it is given up before. */
  private until<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((ok, no) => { const stop = () => no(new Error('given up')); if (signal.aborted) stop(); signal.addEventListener('abort', stop); p.then(ok, no); });
  }
  reader(saved?: string | null, other: Partial<Deps> = {}): LogReader {
    const d: Deps = {
      piece: async (vm, path, offset, limit, signal) => { expect(path).toBe(LOG_FILE); return this.until(this.guests.get(vm.sandbox)!.piece(offset, limit), signal!); },
      small: async (vm, path) => { expect(path).toBe(BOOT_FILE); return this.guests.get(vm.sandbox)!.bootId(); },
      ship: async (rows, note, since) => {
        if (!this.diskUp) throw new Refused('spool_full');
        if (this.crowded) { this.crowded--; throw new Refused('memory'); }
        if (this.lingerMs && note) await Promise.race([this.sleep(this.lingerMs), new Promise<void>((r) => this.soon.push(r))]);
        // As process.ts does it: what the day has no room for is counted there, and then the note does not come back.
        const taken = rows.filter((x) => {
          const size = JSON.stringify(x).length + 1, left = this.left.get(x.app_id);
          if (left === undefined) return true;
          if (size > left) { this.count(x.app_id, 'app_day', 1, size); return false; }
          this.left.set(x.app_id, left - size);
          return true;
        });
        if (taken.length) this.shipped.push({ rows: taken, note, at: this.now, since });
        if (note && taken.length === rows.length && rows.length && this.confirm) queueMicrotask(() => r.confirmed(note));
        return taken.length;
      },
      tell: async (rows) => { this.progress.push(...rows); for (const p of rows) { const k = `${p.sandbox_id} ${p.boot}`; this.stored.set(k, p.done_to); this.emptied.set(k, p.emptied_from); } },
      leftOut: (_, app, reason, rows, bytes) => this.count(app, reason, rows, bytes),
      reserve: (n) => { if (n > this.memory) return null; this.memory -= n; return () => { this.memory += n; }; },
      left: (_, app) => ({ bytes: this.left.get(app) ?? DAY.logs.app.bytes, by: 'app_day' }),
      hurry: () => { for (const f of this.soon.splice(0)) f(); },
      progress: async (vm, boot, signal) => {
        if (!this.storeUp) throw new Error('down');
        if (this.storeMs) await this.until(this.sleep(this.storeMs), signal);
        const [k, to] = [...this.stored].filter(([k]) => k.startsWith(`${vm.sandbox} ${boot}`)).sort(([a], [b]) => b.length - a.length || (a < b ? 1 : -1))[0] ?? [];
        return { boot: k?.split(' ')[1] ?? boot, to: to ?? 0, was: to ? 0 : this.emptied.get(k!) ?? 0 };
      },
      now: () => this.now, sleep: (ms) => this.sleep(ms), ...other,
    };
    const r = new LogReader(d, saved);
    this.readers.push(r);
    return r;
  }
  /** Let `ms` pass, with `each` called every quarter second. */
  async pass(r: LogReader, ms: number, each: () => void = () => {}): Promise<void> {
    for (const end = this.now + ms; this.now < end;) {
      this.now += 250;
      each();
      for (const t of this.timers.filter(([at]) => at <= this.now)) { this.timers.splice(this.timers.indexOf(t), 1); t[1](); }
      if ((this.now - T0) % 5000 === 0) { r.feed(this.feed(), this.secrets); await r.settle(); }
      r.tick();
      for (let i = 0; i < 60; i++) await Promise.resolve();
    }
  }
  secrets: Record<string, string[] | null> = {};
  feed(): FeedVm[] { return [...this.guests.values()].filter((g) => g.runs).map((g) => g.vm); }
  /** The lines of a VM as a page shows them: each position once. */
  lines(sandbox: string, source = 'app'): string[] {
    const by = new Map<string, LogRow>();
    for (const { rows } of this.shipped) for (const r of rows) if (r.sandbox_id === sandbox && r.source === source) by.set(`${r.boot} ${r.pos} ${r.event_key}`, r);
    return [...by.values()].sort((a, b) => (a.boot! < b.boot! ? -1 : a.boot! > b.boot! ? 1 : a.pos! - b.pos!)).map((r) => r.line);
  }
  private count(app: string, reason: string, rows: number, bytes: number): void { const u = this.used(app, reason); this.leftOut.set(`${app} ${reason}`, { rows: u.rows + rows, bytes: u.bytes + bytes }); }
  used(app: string, reason: string): { rows: number; bytes: number } { return this.leftOut.get(`${app} ${reason}`) ?? { rows: 0, bytes: 0 }; }
}

class Guest {
  boot = newBoot();
  private room = new Uint8Array(64 * KiB);
  private length = 0;
  runs = true;
  vm: FeedVm;
  /** Before a piece is answered. */
  before: () => Promise<void> | void = () => {};
  lie: Partial<{ size: number; boot: () => string }> = {};
  reads = 0;
  constructor(w: World, sandbox: string, org: string, app: string, secrets: string[] | null = []) {
    this.vm = { sandbox, host: null, org, app, release: 1, deployment: `d-${sandbox}`, started: '1' };
    w.guests.set(sandbox, this);
    w.secrets[this.vm.deployment] = secrets;
  }
  get file(): Uint8Array { return this.room.subarray(0, this.length); }
  set file(b: Uint8Array) { this.room = b.slice(); this.length = b.length; }
  print(text: string | Uint8Array): void {
    const b = typeof text === 'string' ? enc.encode(text) : text, need = this.length + b.length;
    if (need > this.room.length) { const more = new Uint8Array(Math.max(need, 2 * this.room.length)); more.set(this.file); this.room = more; }
    this.room.set(b, this.length);
    this.length = need;
  }
  async piece(offset: number, limit: number) {
    this.reads++;
    const bytes = this.file.slice(offset, offset + limit), size = this.lie.size ?? this.file.length;
    await this.before();
    return { size, bytes };
  }
  async bootId() { return (this.lie.boot?.() ?? this.boot) + '\n'; }
  restart(): void { this.boot = newBoot(); this.file = new Uint8Array(0); this.vm = { ...this.vm, started: `${this.vm.started}+` }; }
}
const numbered = (from: number, n: number, pad = 0) => Array.from({ length: n }, (_, i) => `line ${from + i}${'.'.repeat(pad)}`);
const text = (lines: string[]) => lines.map((l) => `${l}\n`).join('');

test('lines are stored once, under the app and release the control plane named, and a quiet VM is asked less often', async () => {
  const w = new World(), r = w.reader(), a = new Guest(w, 'sbx_a', 'org_a', 'app_a'), b = new Guest(w, 'sbx_b', 'org_b', 'app_b');
  a.print(text(numbered(0, 50)));
  b.print('{"level":"error","message":"no","trace_id":"0123456789abcdef0123456789abcdef"}\n');
  await w.pass(r, 10_000);
  a.print(text(numbered(50, 50)));
  await w.pass(r, 40_000);
  expect(w.lines('sbx_a')).toEqual(numbered(0, 100));
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.app_id === 'app_a')).toHaveLength(100);
  expect(w.shipped.every((s) => s.since === Date.parse(s.rows[0]!.ts))).toBe(true);
  expect(w.shipped.flatMap((s) => s.rows).find((x) => x.app_id === 'app_b')).toMatchObject({ org_id: 'org_b', sandbox_id: 'sbx_b', boot: b.boot, pos: 0, release: 1, source: 'app', level: 'error', trace_id: '0123456789abcdef0123456789abcdef' });
  const reads = a.reads;
  await w.pass(r, 60_000);
  expect(a.reads - reads).toBeLessThanOrEqual(7);
  // A new line is there within ten seconds.
  a.print('late\n');
  await w.pass(r, 10_250);
  expect(w.lines('sbx_a').at(-1)).toBe('late');
  await w.pass(r, 60_000);
  expect(w.progress.filter((p) => p.sandbox_id === 'sbx_a').at(-1)).toMatchObject({ org_id: 'org_a', boot: a.boot, done_to: a.file.length });
});

test('a secret that is printed in two halves is masked, and is never on this machine\'s disk', async () => {
  const secret = 'swordfish-swordfish', w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a', [secret]);
  g.print(`before\npassword=${secret.slice(0, 9)}`);
  await w.pass(r, 4_000);
  g.print(`${secret.slice(9)} after\nlast\n`);
  await w.pass(r, 10_000);
  const all = JSON.stringify(w.shipped) + r.state();
  expect(w.lines('s')).toHaveLength(3);
  for (const part of [secret, secret.slice(0, 9), secret.slice(9)]) expect(all).not.toContain(part);
});

test('lines that this machine does not take stay in the VM, are not counted, and come later', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 20)));
  await w.pass(r, 5_000);
  w.diskUp = false;
  g.print(text(numbered(20, 20)));
  await w.pass(r, 60_000);
  expect(w.lines('s')).toEqual(numbered(0, 20));
  expect(doneTo(JSON.parse(r.state()!).vms[0][3])).toBe(text(numbered(0, 20)).length);
  w.diskUp = true;
  await w.pass(r, 130_000);
  expect(w.lines('s')).toEqual(numbered(0, 40));
  expect(w.shipped.flatMap((s) => s.rows)).toHaveLength(40);
  // No room in memory is the same.
  w.memory = 0;
  g.print('one more\n');
  await w.pass(r, 30_000);
  expect(w.lines('s')).toHaveLength(40);
  w.memory = 64 * MiB;
  await w.pass(r, 1_000);
  expect(w.lines('s').at(-1)).toBe('one more');
  // Memory that others took while this was read is back in a moment: it goes again then, not after five seconds as for the disk.
  w.crowded = 1;
  g.print('and another\n');
  await w.pass(r, 3_500);
  expect(w.crowded).toBe(0);
  expect(w.lines('s').at(-1)).toBe('and another');
});

test('an org whose apps flood, or do not answer, does not hold up the lines of another', async () => {
  const w = new World(), r = w.reader(), calm = new Guest(w, 'calm', 'org_calm', 'app_calm');
  const mib = enc.encode(text(numbered(0, 1, 1000)).repeat(256));
  for (let o = 0; o < 2; o++) for (let i = 0; i < 12; i++) {
    const g = new Guest(w, `loud_${o}_${i}`, `org_loud_${o}`, `app_loud_${o}_${i}`);
    // Always 200 KiB more, wherever it is read.
    g.piece = async (offset, limit) => { g.reads++; return { size: offset + mib.length, bytes: mib.slice(0, limit) }; };
  }
  for (let o = 0; o < 6; o++) for (let i = 0; i < 12; i++) new Guest(w, `slow_${o}_${i}`, `org_slow_${o}`, `app_slow_${o}_${i}`).before = async () => { await w.sleep(5_000); throw new Error('no answer within 5 s'); };
  await w.pass(r, 40_000);
  const late: number[] = [];
  for (let n = 0; n < 12; n++) {
    calm.print(`calm ${n}\n`);
    const at = w.now;
    await w.pass(r, 12_000);
    late.push(w.shipped.find((s) => s.rows.some((x) => x.line === `calm ${n}`))!.at - at);
  }
  // Ten seconds between two looks at a quiet VM, and one of the slow ones to wait for.
  expect(Math.max(...late)).toBeLessThanOrEqual(15_000);
  expect(late.sort((a, b) => a - b)[6]!).toBeLessThanOrEqual(10_000);
  expect(w.lines('loud_0_0').length).toBeGreaterThan(0);
}, 30_000);

test('an org whose VMs all print faster than is read has what is read stored, not read for nothing', async () => {
  const w = new World(), r = w.reader(), line = `${'word '.repeat(51)}\n`, some = enc.encode(line.repeat(MiB / 256 + 1));
  let read = 0;
  for (let i = 0; i < 10; i++) {
    // 4 MiB a second each, made up as it is asked for.
    new Guest(w, `sbx_${i}`, 'org_a', `app_${i}`).piece = async (offset, limit) => {
      const size = Math.floor(((w.now - T0) / 1000) * 4 * MiB / 256) * 256, bytes = some.slice(offset % 256, (offset % 256) + Math.max(0, Math.min(limit, size - offset)));
      read += bytes.length;
      return { size, bytes };
    };
  }
  await w.pass(r, 60_000);
  const stored = w.shipped.reduce((n, x) => n + x.rows.reduce((m, l) => m + l.line.length, 0), 0);
  // An org's 1 MiB a second, of which these lines are less than half: the rest is what their rows cost. A read brings as
  // many bytes as its lines may cost, so more than twice what is taken, and no more than that.
  expect(stored).toBeGreaterThan(22 * MiB);
  expect(read).toBeLessThan(2.5 * stored);
  for (let i = 0; i < 10; i++) expect(w.lines(`sbx_${i}`).length).toBeGreaterThan(0);
});

test('one VM that prints a little less than an org may have a second loses no line', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'x'.repeat(1023)}\n`;
  await w.pass(r, 100_000, () => { if (w.now % 1_000 === 0) g.print(row.repeat(700)); });
  await w.pass(r, 10_000);
  await r.settle(true);
  expect(w.leftOut.size).toBe(0);
  expect(w.lines('s')).toHaveLength(70_000);
}, 30_000);

test('an app that prints many short lines is read as fast as it prints them', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), burst = new Guest(w, 't', 'p', 'b');
  let n = 0;
  await w.pass(r, 90_000, () => { g.print(text(numbered(n, 40))); n += 40; });
  // 160 a second. The last ones of a few seconds are on their way.
  expect(n - w.lines('s').length).toBeLessThan(5 * 160);
  expect(w.lines('s')).toEqual(numbered(0, w.lines('s').length));
  burst.print(text(numbered(0, 1000)));
  await w.pass(r, 11_000);
  expect(w.lines('t')).toEqual(numbered(0, 1000));
});

test('another box goes on from what the store has without a gap, while a batch still waits on the first', async () => {
  const w = new World(), one = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 100)));
  await w.pass(one, 35_000);
  const known = w.stored.get(`s ${g.boot}`)!;
  expect(known).toBe(g.file.length);
  // From here the first box's batches reach its disk and not the store.
  w.confirm = false;
  g.print(text(numbered(100, 100)));
  await w.pass(one, 40_000);
  expect(w.stored.get(`s ${g.boot}`)).toBe(known);
  const two = w.reader(), before = w.shipped.length;
  g.print(text(numbered(200, 100)));
  w.confirm = true;
  await w.pass(two, 40_000);
  // It read the waiting batch again: those lines are there twice at the same places, and the page shows each once.
  expect(w.shipped.slice(before).flatMap((s) => s.rows).map((x) => x.line)).toEqual(numbered(100, 200));
  expect(w.lines('s')).toEqual(numbered(0, 300));
  expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length);
  // The first box stopped with its feed.
  const reads = g.reads;
  w.now += FEED_MS + 250;
  one.tick();
  expect(g.reads).toBe(reads);
  // When it leads again, it goes on from what the other one did.
  g.print('again\n');
  const n = w.shipped.length;
  await w.pass(one, 10_000);
  expect(w.shipped.slice(n).flatMap((s) => s.rows).map((x) => x.line)).toEqual(['again']);
});

test('lines the store never confirms are read again by whoever takes over, and thousands of such gaps are not all remembered', async () => {
  const w = new World(), one = w.reader(), g = new Guest(w, 's', 'o', 'a');
  let k = 0;
  const print = (r: LogReader, confirm: boolean) => { w.confirm = confirm; g.print(text(numbered(k++, 1))); return w.pass(r, 10_250); };
  for (const confirm of [true, true, false, true, true]) await print(one, confirm);
  const lost = w.shipped[2]!.note!.range;
  await w.pass(one, 30_000);
  expect(w.stored.get(`s ${g.boot}`)).toBe(lost[0]);
  // This box has them behind it. The next one reads from there, and gives the same rows for what is there already.
  const at = w.shipped.length, two = w.reader();
  await print(two, true);
  expect(w.shipped.slice(at).flatMap((s) => s.rows.map((x) => x.line))).toEqual(numbered(2, 4));
  expect(w.lines('s')).toEqual(numbered(0, 6));
  await w.pass(two, 30_000);
  expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length);
  for (let i = 0; i < 200; i++) await print(two, i % 2 === 0);
  expect(JSON.parse(two.state()!).vms[0][3].length).toBeLessThanOrEqual(20);
});

test('after a restart of the process it goes on from its own disk, also when the store is down', async () => {
  const w = new World(), one = w.reader(), g = new Guest(w, 's', 'o', 'a');
  w.confirm = false;
  g.print(text(numbered(0, 100)));
  await w.pass(one, 10_000);
  const saved = one.state()!;
  expect(one.state()).toBeNull();
  w.storeUp = false;
  const two = w.reader(saved), n = w.shipped.length;
  g.print(text(numbered(100, 10)));
  await w.pass(two, 10_000);
  expect(w.shipped.slice(n).flatMap((s) => s.rows).map((x) => x.line)).toEqual(numbered(100, 10));
  // The batches from before the restart are confirmed to it as well.
  for (const s of w.shipped) if (s.note) two.confirmed(s.note);
  await two.settle(true);
  expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length);
  // A file that is no state is a first start.
  for (const bad of ['', 'not json', '{"v":1,"vms":[]}', 'null']) expect(w.reader(bad).status().vms).toBe(0);
});

test('a VM that wakes goes on where it was; one that boots anew begins at its first byte and says so once', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 10)));
  await w.pass(r, 10_000);
  g.runs = false;
  await w.pass(r, 60_000);
  g.runs = true;
  g.vm = { ...g.vm, started: 'woke' };
  g.print(text(numbered(10, 10)));
  await w.pass(r, 10_000);
  expect(w.lines('s')).toEqual(numbered(0, 20));
  expect(w.lines('s', 'platform')).toEqual([]);
  expect(w.shipped.flatMap((s) => s.rows)).toHaveLength(20);

  g.restart();
  g.print(text(numbered(20, 100)));
  await w.pass(r, 60_000);
  expect(w.lines('s')).toEqual(numbered(0, 120));
  expect(w.lines('s', 'platform')).toEqual([expect.stringMatching(/^platinum: this VM restarted; up to \d+ s of lines before that may be missing$/)]);
  // Nobody was told of this one, and its file is longer than the last one was.
  g.boot = newBoot();
  g.file = enc.encode(text(numbered(0, 500)));
  await w.pass(r, 70_000);
  expect(w.lines('s')).toHaveLength(620);
});

test('what a VM sent while it booted anew is not taken for the old boot\'s', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print('old\n');
  await w.pass(r, 5_000);
  const old = g.boot;
  let once = true;
  // The new boot's file is there for this read; the boot is asked for after it.
  g.piece = async (offset, limit) => {
    if (once && w.now > T0 + 5_000) { once = false; g.restart(); g.print('new boot line one\nnew boot line two\n'); }
    return { size: g.file.length, bytes: g.file.slice(offset, offset + limit) };
  };
  await w.pass(r, 30_000);
  const rows = w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'app');
  expect(rows.filter((x) => x.boot === old).map((x) => x.line)).toEqual(['old']);
  expect(rows.filter((x) => x.boot === g.boot).map((x) => x.line)).toEqual(['new boot line one', 'new boot line two']);
});

test('a line without an end is stored after ten seconds, and one longer than a read is cut', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  await w.pass(r, 35_000);
  g.print('listening on 3000');
  await w.pass(r, 9_000);
  expect(w.lines('s')).toEqual([]);
  await w.pass(r, 13_000);
  expect(w.lines('s')).toEqual(['listening on 3000']);
  g.print(`\n${'x'.repeat(3 * MiB)}\nafter\n`);
  await w.pass(r, 40_000);
  const lines = w.lines('s');
  expect(lines.at(-1)).toBe('after');
  expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(16 * KiB);
  expect(lines.length).toBeLessThan(12);
});

test('nothing is stored of a release whose secrets are not known; one that cannot be read says so once', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a', null), other = new Guest(w, 't', 'o', 'b');
  delete w.secrets[other.vm.deployment];
  g.print('a line with who knows what\n');
  other.print('waits\n');
  expect(r.feed(w.feed(), {})).toEqual(['d-s', 'd-t']);
  expect(r.feed(w.feed(), w.secrets)).toEqual(['d-t']);
  await w.pass(r, 70_000);
  expect(w.shipped.flatMap((s) => s.rows)).toHaveLength(1);
  expect(w.shipped[0]!.rows[0]).toMatchObject({ source: 'platform', event_key: `no_secrets:s:${g.boot}` });
  expect(w.used('a', 'no_secrets').bytes).toBe(g.file.length);
  // They are known later: from there on it is stored, and what waited is there.
  w.secrets[other.vm.deployment] = [];
  await w.pass(r, 10_000);
  expect(w.lines('t')).toEqual(['waits']);
});

test('far behind, it goes on near the end and counts what it passed over', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'y'.repeat(1023)}\n`;
  g.print('first\n');
  await w.pass(r, 5_000);
  g.print(row.repeat((BEHIND + MiB) / 1024));
  await w.pass(r, 30_000);
  const stored = w.lines('s').length - 1;
  expect(stored).toBeGreaterThanOrEqual(BEHIND_KEEP / 1024 - 1);
  expect(stored).toBeLessThanOrEqual(BEHIND_KEEP / 1024);
  await w.pass(r, 60_000);
  expect(w.used('a', 'behind').bytes + stored * 1024).toBe(BEHIND + MiB);
  expect(w.lines('s', 'platform')).toEqual([expect.stringMatching(/^platinum: 32\.\d MiB of lines are left out here: they came faster than they are read$/)]);
  // One nobody ever read keeps its last 4 MiB, once the store has said that nobody did.
  const h = new Guest(w, 'h', 'o', 'b');
  h.print(row.repeat((FIRST + MiB) / 1024));
  w.storeUp = false;
  const two = w.reader(null);
  await w.pass(two, 30_000);
  expect(w.lines('h')).toEqual([]);
  w.storeUp = true;
  await w.pass(two, 100_000);
  expect(w.lines('h').length).toBeGreaterThanOrEqual(FIRST / 1024 - 1);
  expect(w.used('b', 'start').bytes + w.lines('h').length * 1024).toBe(FIRST + MiB);
  expect(w.lines('h', 'platform')).toEqual(['platinum: 1.0 MiB of lines are left out here: they are from before this log was read for the first time']);
}, 30_000);

test('far behind on short lines, it goes on near the end: a flood that goes on after a look does not keep its newest line away for minutes', async () => {
  // A line of 50 bytes counts as 370 (LINE_COST): an org reads ~2,800 of them a second, 140 KB. A look lands in the
  // middle of the flood, goes on near the end there, and the flood writes 20 MiB more: 20 MiB of such lines are 2.5
  // minutes of reading, though less than BEHIND of bytes. That is behind as well (the release gate's apps.log_limits).
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'z'.repeat(49)}\n`;
  g.print('first\n');
  await w.pass(r, 5_000);
  g.print(row.repeat(Math.ceil((BEHIND + MiB) / row.length)));
  await w.pass(r, 3_000);
  expect(w.used('a', 'behind').bytes).toBeGreaterThan(BEHIND);
  g.print(row.repeat(Math.ceil((20 * MiB) / row.length)));
  g.print('newest\n');
  await w.pass(r, 30_000);
  expect(w.lines('s').at(-1)).toBe('newest');
  // Each look that went on near the end said so, and every byte is either stored or counted as passed over.
  expect(w.lines('s', 'platform').length).toBeGreaterThanOrEqual(1);
  expect(w.lines('s', 'platform').every((l) => / MiB of lines are left out here: they came faster than they are read$/.test(l))).toBe(true);
  const stored = w.lines('s').reduce((n, l) => n + l.length + 1, 0);
  expect(stored + w.used('a', 'behind').bytes).toBe(g.file.length);
}, 30_000);

test('a flood of short lines that grows the file between every two reads has lines stored all along, and its newest soon after', async () => {
  // 4 MiB of 50-byte lines each time the guest is asked: more than such lines may be behind once it went on near the end.
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'z'.repeat(49)}\n`;
  const chunk = enc.encode(row.repeat(Math.ceil((4 * MiB) / row.length)));
  g.print('first\n');
  await w.pass(r, 5_000);
  const until = w.now + 6_000;
  g.before = () => { if (w.now < until) g.print(chunk); };
  await w.pass(r, 6_000);
  const during = w.lines('s').length - 1;
  // An org's second is ~2,800 such lines; the store has them from each look, though each look finds the file further on.
  expect(during).toBeGreaterThan(5_000);
  g.print('newest\n');
  await w.pass(r, 30_000);
  expect(w.lines('s').at(-1)).toBe('newest');
  const stored = w.lines('s').reduce((n, l) => n + l.length + 1, 0);
  expect(stored + w.used('a', 'behind').bytes).toBe(g.file.length);
}, 30_000);

test('an app whose day is used up keeps the last lines of every ten minutes, never goes over, and says what is missing', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'z'.repeat(1023)}\n`;
  // Little more is left than the trickle of the rest of the day.
  const windows = Math.ceil((86_400_000 - (T0 % 86_400_000)) / TRICKLE_MS);
  w.left.set('a', windows * TRICKLE_APP + 20 * MiB);
  await w.pass(r, 30 * 60_000, () => { if (w.now % 2_000 === 0) g.print(row.repeat(200)); });
  const kept = w.lines('s').length;
  // 20 MiB, and the trickle of up to four windows.
  expect(kept * (1023 + LINE_COST)).toBeGreaterThan(22 * MiB);
  expect(kept * (1023 + LINE_COST)).toBeLessThan(25 * MiB);
  expect(w.left.get('a')!).toBeGreaterThan(0);
  // Every byte is stored, or counted as left out, or not looked at yet.
  await r.settle(true);
  expect(w.used('a', 'app_day').bytes + kept * 1024).toBe(JSON.parse(r.state()!).vms[0][2]);
  // The log says it once that day, and at each gap how much is missing there: together all of it.
  const said = w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform'), gaps = said.filter((x) => x.event_key === 'left_out:app_day');
  expect(said.filter((x) => x.event_key!.startsWith('log_limit:')).map((x) => [x.sandbox_id, x.line])).toEqual([[undefined, 'platinum: today\'s 2 GiB of stored logs of this app are used up. Until 00:00 UTC the last lines of every 10 minutes are stored, at most 1 MiB. The live log shows all lines']]);
  expect(gaps.length).toBeGreaterThanOrEqual(2);
  expect(gaps.reduce((n, x) => n + Number(x.line.match(/^platinum: ([\d.]+) MiB of lines are left out here: /)![1]), 0) * MiB / w.used('a', 'app_day').bytes).toBeCloseTo(1, 2);
  // Each is between the line before the gap and the one after it.
  for (const x of gaps) {
    const all = w.shipped.flatMap((s) => s.rows).filter((y) => y.source === 'app').map((y) => y.pos!), next = Math.min(...all.filter((p) => p >= x.pos!));
    expect(Math.max(...all.filter((p) => p < x.pos!)) + 1024).toBe(x.pos!);
    expect(next).toBeGreaterThan(x.pos!);
  }
  // What is kept of a window is its end: the last line there was when it was looked at.
  const last = w.shipped.at(-1)!.rows.at(-1)!;
  g.print('the newest\n');
  await w.pass(r, 10 * 60_000 + 1_000);
  expect(w.lines('s').at(-1)).toBe('the newest');
  expect(last.pos! + 1024).toBeLessThan(g.file.length);
  // Nothing at all is left: it waits for the next day, and other apps do not.
  w.left.set('a', 0);
  const other = new Guest(w, 't', 'o', 'b'), n = w.lines('s').length;
  g.print('not today\n'); other.print('today\n');
  await w.pass(r, 15 * 60_000);
  expect([w.lines('s').length, w.lines('t')]).toEqual([n, ['today']]);
  // Midnight UTC.
  w.now = (Math.floor(w.now / 86_400_000) + 1) * 86_400_000;
  w.left.delete('a');
  await w.pass(r, 11 * 60_000);
  expect(w.lines('s').at(-1)).toBe('not today');
  // The next day has its own.
  expect(w.lines('t', 'platform')).toEqual([]);
}, 30_000);

test('why lines are missing is said although the process ended before that was safe, or only our own health check came after them', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'x'.repeat(1023)}\n`, check = 'GET / 200 "platinum-health-check"\n';
  const said = () => w.shipped.flatMap((s) => s.rows).filter((x) => x.event_key?.startsWith('left_out:')).map((x) => [x.pos, x.event_key, x.line]);
  g.print('first\n');
  await w.pass(r, 40_000);
  // It goes on near the end, this machine has no room for what it read there, and the process is killed.
  g.print(row.repeat((BEHIND + 2 * MiB) / 1024));
  w.diskUp = false;
  await w.pass(r, 40_000);
  expect(w.used('a', 'behind').bytes).toBeGreaterThan(BEHIND);
  const saved = r.state()!;
  w.diskUp = true;
  const two = w.reader(saved);
  await w.pass(two, 40_000);
  expect(said()).toEqual([[6, 'left_out:behind', expect.stringMatching(/^platinum: 33\.\d MiB of lines are left out here: they came faster than they are read$/)]]);
  // After the next gap there is nothing for the log but our own check.
  const at = g.file.length;
  g.print(row.repeat((BEHIND + 2 * MiB) / 1024) + check.repeat(2 * MiB / check.length));
  await w.pass(two, 40_000);
  expect(said().slice(1)).toEqual([[at, 'left_out:behind', expect.stringMatching(/^platinum: 3\d\.\d MiB of lines are left out here: they came faster than they are read$/)]]);
}, 30_000);

test('a gap at the end of a file that is read no more is said, also when the process ends before that is safe', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), old = g.boot;
  g.print('first\n');
  await w.pass(r, 40_000);
  g.print(`${'x'.repeat(1023)}\n`.repeat((BEHIND + 2 * MiB) / 1024));
  w.diskUp = false;
  await w.pass(r, 20_000);
  g.restart(); g.print('booted\n');
  await w.pass(r, 20_000);
  expect(w.lines('s', 'platform')).toEqual([]);
  const saved = r.state()!;
  w.diskUp = true;
  await w.pass(w.reader(saved), 20_000);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform').map((x) => [x.boot, x.pos, x.line])).toEqual([
    [old, 6, expect.stringMatching(/^platinum: 33\.0 MiB of lines are left out here: they came faster than they are read$/)],
    [undefined, undefined, expect.stringMatching(/^platinum: this VM restarted; up to \d+ s of lines before that may be missing$/)],
  ]);
  expect(w.lines('s').at(-1)).toBe('booted');
});

test('why lines are missing is kept until the day has room for it, and is not counted as left out each time it is tried', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), old = g.boot, flood = `${'x'.repeat(1023)}\n`.repeat((BEHIND + 2 * MiB) / 1024);
  const said = () => w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform').map((x) => [x.boot, x.pos, x.line.replace(/\d+\.\d MiB|\d+ s/, 'N')]);
  const behind = 'platinum: N of lines are left out here: they came faster than they are read';
  g.print('first\n');
  await w.pass(r, 40_000);
  // It goes on near the end. Before what was read there is handed on, others of the app use up its day.
  g.print(flood);
  g.before = () => { if (w.used('a', 'behind').bytes) w.left.set('a', 0); };
  await w.pass(r, 20_000);
  expect(said()).toEqual([]);
  // Then its VM boots anew. The next process finds that out: with nothing left today nobody asks the VM.
  g.restart(); g.print('booted\n');
  await w.pass(r, 30_000);
  expect(said()).toEqual([]);
  const tried = w.used('a', 'app_day').rows;
  await w.pass(r, 60_000);
  expect(w.used('a', 'app_day').rows).toBe(tried);
  // The process is killed, and the next day begins.
  (r as any).dirty = true;
  const saved = r.state()!;
  g.before = () => {};
  w.now = (Math.floor(w.now / 86_400_000) + 1) * 86_400_000;
  w.left.delete('a');
  await w.pass(w.reader(saved), 30_000);
  expect(said().sort((a, b) => (a[1] as number ?? 1e12) - (b[1] as number ?? 1e12))).toEqual([
    [old, 6, behind],
    [old, expect.any(Number), 'platinum: N of lines are left out here: today\'s stored logs of this app are used up'],
    [undefined, undefined, 'platinum: this VM restarted; earlier lines may be missing'],
  ]);
  expect(w.lines('s').at(-1)).toBe('booted');
}, 20_000);

test('lines over an allowance that another box used up meanwhile are said to be missing', async () => {
  const w = new World();
  let room = 5;
  const r = w.reader(null, { ship: async (rows, note) => { const some = rows.slice(0, room); w.shipped.push({ rows: some, note, at: w.now }); return some.length; } }), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 20)));
  await w.pass(r, 5_000);
  room = Infinity;
  await w.pass(r, 5_000);
  g.print('the next day\n');
  await w.pass(r, 15_000);
  expect(w.lines('s')).toEqual([...numbered(0, 5), 'the next day']);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform').map((x) => [x.pos, x.line])).toEqual([[text(numbered(0, 5)).length, 'platinum: 1 KiB of lines are left out here: today\'s stored logs of this app are used up']]);
});

test('two boxes that take turns go over a day by no more than they have not heard of each other, and each is charged once for a line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'two-')), w = new World(), row = `${'x'.repeat(1023)}\n`, some = enc.encode(row.repeat(MiB / 1024 + 1));
  w.now = T0 + 21 * 3_600_000;
  // The usage table, as each box asks it (books.ts askOthers): what the others stored. An earlier box left 300 MiB of the day.
  const REST = 300 * MiB, table = [{ writer: 'earlier.', rows: 1, bytes: DAY.logs.app.bytes - REST }];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
    const q = new URL(req.url).searchParams, told = Object.groupBy(table, (x) => Number(x.writer.startsWith(q.get('param_me')!)));
    if (q.get('param_known') === '1') delete told[1];
    return new Response(Object.entries(told).map(([own, x]) => `logs\to\ta\t${x!.reduce((n, y) => n + y.rows, 0)}\t${x!.reduce((n, y) => n + y.bytes, 0)}\t${own}\n`).join(''));
  } }), url = `http://w:p@127.0.0.1:${server.port}/t`;
  // It prints half a MiB a second, which is less than is read of an org, from an hour ago.
  const began = w.now, g = new Guest(w, 's', 'o', 'a');
  g.piece = async (offset, limit) => { const size = Math.floor((w.now - began) / 2_000) * MiB; return { size, bytes: some.slice(offset % 1024, offset % 1024 + Math.max(0, Math.min(limit, size - offset))) }; };
  const box = (name: string) => {
    const books = new Books(join(dir, name), name, () => w.now), charged = new Map<number, number>();
    const b = { books, charged, taken: 0, reader: w.reader(null, {
      left: (org, app) => books.left('logs', org, app),
      // As process.ts take(): each row is charged, or left out.
      ship: async (rows, note) => {
        let n = 0, bytes = 0;
        for (const x of rows) {
          const size = JSON.stringify(x).length + 1;
          if (books.take('logs', x.org_id, x.app_id, size)) continue;
          n++; bytes += size;
          if (x.source === 'app') charged.set(x.pos!, (charged.get(x.pos!) ?? 0) + 1);
        }
        b.taken += bytes;
        if (w.confirm) { books.tell('logs', 'o', 'a', 'stored', n, bytes, w.now); if (note) queueMicrotask(() => b.reader.confirmed(note)); }
        return n;
      },
    }) };
    return b;
  };
  const a = box('a'), b = box('b'), taken = () => a.taken + b.taken;
  // Every five minutes a box tells the table what it stored, and asks what the others did.
  const hear = async () => {
    for (const x of [a, b]) { const rows = x.books.seal(true, `${x === a ? 'a' : 'b'}.1`, table.length); table.push(...rows.filter((u) => u.reason === 'stored')); x.books.told(rows.length); }
    for (const x of [a, b]) await x.books.askOthers(url);
  };
  try {
    await hear();
    // The lead changes every half minute, for fifteen.
    let unheard = 0, since = 0;
    for (let turn = 0; turn < 30; turn++) {
      await w.pass((turn % 2 ? b : a).reader, 30_000);
      unheard = Math.max(unheard, taken() - since);
      if (turn % 10 === 9) { await hear(); since = taken(); }
    }
    const over = taken() - REST;
    console.log(`two boxes in turns, 15 min: ${(taken() / MiB).toFixed(0)} MiB of ${REST / MiB} taken, ${(over / MiB).toFixed(0)} over; at most ${(unheard / MiB).toFixed(0)} MiB in five minutes`);
    expect(over).toBeGreaterThan(0);
    expect(over).toBeLessThan(unheard);
    // It is over for both now, however often they take turns.
    const end = taken();
    for (let turn = 0; turn < 10; turn++) await w.pass((turn % 2 ? b : a).reader, 30_000);
    expect(taken()).toBe(end);
    expect(Math.max(...a.charged.values(), ...b.charged.values())).toBe(1);

    // The next day the store goes away once both have read, so nobody hears of the other: each has what was left then.
    const LEFT = 60 * MiB;
    w.now = (Math.floor(w.now / 86_400_000) + 1) * 86_400_000 + 21 * 3_600_000;
    table.splice(0, table.length, { writer: 'earlier.', rows: 1, bytes: DAY.logs.app.bytes - LEFT });
    for (const x of [a, b]) { x.taken = 0; x.charged.clear(); await x.books.askOthers(url); }
    for (const x of [a, b]) await w.pass(x.reader, 15_000);
    w.confirm = w.storeUp = false;
    for (let turn = 0; turn < 30; turn++) await w.pass((turn % 2 ? b : a).reader, 30_000);
    const [ca, cb] = [a.charged, b.charged], twice = [...ca.keys()].filter((p) => cb.has(p)).length;
    console.log(`the store away for 15 min: ${(a.taken / MiB).toFixed(0)} and ${(b.taken / MiB).toFixed(0)} MiB taken of ${LEFT / MiB}; ${twice} of ${ca.size + cb.size - twice} lines by both boxes, none twice by one`);
    expect(taken()).toBeGreaterThan(LEFT);
    for (const x of [a, b]) expect(x.taken).toBeLessThanOrEqual(LEFT);
    // Each read again what the other had read, and was charged for it once.
    expect(twice).toBeGreaterThan(1000);
    expect(Math.max(...ca.values(), ...cb.values())).toBe(1);
  } finally { server.stop(true); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test('lines the day has no room for once they are handed on are left out, and hold up neither the later ones nor the place of the next reader', async () => {
  for (const room of [3, 0]) {
    const w = new World(), one = w.reader(), g = new Guest(w, 's', 'o', 'a');
    g.print(text(numbered(0, 10)));
    await w.pass(one, 40_000);
    // Another VM of the app was faster: this one had room when it was asked, and not any more when its lines came.
    g.before = () => { w.left.set('a', room * JSON.stringify(w.shipped[0]!.rows[0]).length + room * 8); g.before = () => {}; };
    g.print(text(numbered(10, 10)));
    await w.pass(one, 20_000);
    expect(w.lines('s')).toEqual(numbered(0, 10 + room));
    expect(w.used('a', 'app_day').rows).toBe(10 - room);
    // All of it was left out, and that is written down: there is nothing to wait for.
    if (!room) { await one.settle(true); expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length); }
    w.left.delete('a');
    // Nothing new to store. What says why lines are missing goes there, after all that was taken before it.
    g.print('GET / platinum-health-check\n');
    await w.pass(one, 60_000);
    expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length);
    g.print(text(numbered(20, 10)));
    // For the rest of its day it is looked at every ten minutes.
    await w.pass(one, TRICKLE_MS + 60_000);
    expect(w.lines('s')).toEqual([...numbered(0, 10 + room), ...numbered(20, 10)]);
    expect(w.stored.get(`s ${g.boot}`)).toBe(g.file.length);
    const n = w.shipped.length;
    g.print('for the other\n');
    await w.pass(w.reader(), 20_000);
    expect(w.shipped.slice(n).flatMap((s) => s.rows).map((x) => x.line)).toEqual(['for the other']);
  }
});

test('short lines count with their rows: of a trickle the last of them are kept', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  w.left.set('a', Math.ceil((86_400_000 - (T0 % 86_400_000)) / TRICKLE_MS) * TRICKLE_APP);
  let n = 0;
  await w.pass(r, 11 * 60_000, () => { if (w.now % 2_000 === 0) { g.print(text(numbered(n, 2000))); n += 2000; } });
  const at = w.shipped.map((s) => ({ rows: s.rows.filter((x) => x.source === 'app') })).filter((s) => s.rows.length);
  expect(at.length).toBeLessThanOrEqual(3);
  for (const s of at) expect(s.rows.length * LINE_COST).toBeLessThanOrEqual(TRICKLE_APP);
  expect(at.at(-1)!.rows.length).toBeGreaterThan(2000);
  const seen = at.at(-1)!.rows.map((x) => Number(x.line.slice(5)));
  expect(seen.at(-1)! - seen[0]!).toBe(seen.length - 1);
  // Up to the last there was when it was looked at.
  expect(n - seen.at(-1)!).toBeLessThanOrEqual(2000 * 31);
});

test('a VM that is about to go is read to its end at once, also one that no feed has named, and one that floods', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a', ['swordfish']);
  g.print(text(numbered(0, 10)));
  await w.pass(r, 60_000);
  g.print('panic: swordfish\nno newline at its en');
  const read: boolean[] = [];
  void r.last(g.vm, ['swordfish']).then((x) => { read.push(x); });
  await w.pass(r, 500);
  expect(read).toEqual([true]);
  expect(w.lines('s').slice(10)).toEqual(['panic: [REDACTED]', 'no newline at its en']);
  g.runs = false;
  // Its release failed before the first feed named it.
  const h = new Guest(w, 'h', 'o', 'b');
  h.runs = false;
  h.print('Error: no DATABASE_URL\n');
  void r.last(h.vm, []).then((x) => { read.push(x); });
  await w.pass(r, 500);
  expect([read, w.lines('h')]).toEqual([[true, true], ['Error: no DATABASE_URL']]);
  // 20 MiB wait in one that floods, beside others of its org. The last 8 are kept, and another org does not wait for that.
  const f = new Guest(w, 'f', 'loud', 'c'), calm = new Guest(w, 'calm', 'quiet', 'd'), row = `${'x'.repeat(1023)}\n`;
  await w.pass(r, 40_000);
  f.print(row.repeat(20 * 1024));
  void r.last(f.vm, []).then((x) => { read.push(x); });
  calm.print('still here\n');
  await w.pass(r, 3_250);
  expect(read).toEqual([true, true, true]);
  expect(w.lines('f').length * 1024).toBeGreaterThan(LAST - 2048);
  await r.settle(true);
  expect(w.used('c', 'behind').bytes + w.lines('f').length * 1024).toBe(f.file.length);
  await w.pass(r, 7_000);
  expect(w.lines('calm')).toEqual(['still here']);
  expect(w.lines('s', 'platform').concat(w.lines('h', 'platform'))).toEqual([]);
  expect(w.lines('f', 'platform')).toEqual(['platinum: 12.0 MiB of lines are left out here: they came faster than they are read']);
}, 20_000);

test('an answer without a byte is the end of a log only if the log is said to end there', async () => {
  const w = new World(), r = w.reader(), read: boolean[] = [];
  const guest = (id: string, app: string) => {
    const g = new Guest(w, id, 'o', app), piece = g.piece.bind(g), it = { g, empty: false };
    g.print('one\n');
    g.piece = async (offset, limit) => { const p = await piece(offset, limit); return it.empty ? { ...p, bytes: new Uint8Array(0) } : p; };
    return it;
  };
  const a = guest('s', 'a'), b = guest('t', 'b');
  await w.pass(r, 40_000);
  a.empty = b.empty = true;
  a.g.print('the last of a\n'); b.g.print('the last of b\n');
  for (const { g } of [a, b]) void r.last(g.vm, []).then((x) => { read.push(x); });
  await w.pass(r, 500);
  expect(read).toEqual([]);
  // One comes to itself, and the other does not.
  b.empty = false;
  await w.pass(r, 3_000);
  expect(read).toEqual([true, false]);
  expect([w.lines('s'), w.lines('t')]).toEqual([['one'], ['one', 'the last of b']]);
  expect(w.used('a', 'missed').bytes).toBe('the last of a\n'.length);
  expect(w.lines('s', 'platform')).toEqual([expect.stringContaining('this VM ended before its last lines were read')]);
});

test('a VM that does not answer any more is given up after three seconds; what is missing is counted and said once', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print('one\n');
  await w.pass(r, 40_000);
  g.before = () => w.sleep(60_000);
  const at = w.now, ends: number[] = [];
  for (let i = 0; i < 2; i++) void r.last(g.vm, []).then((x) => { expect(x).toBe(false); ends.push(w.now - at); });
  await w.pass(r, 4_000);
  expect(ends).toEqual([3_000, 3_000]);
  // Its boot is asked for once a minute, and since then the end of its file was not proved.
  expect(w.lines('s', 'platform')).toEqual([expect.stringMatching(/^platinum: this VM ended before its last lines were read; up to [1-6]\d s of lines are missing$/)]);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform')).toHaveLength(1);
  expect(w.shipped.at(-1)!.rows[0]).toMatchObject({ event_key: `ended:s:${g.boot}`, level: 'warn' });

  // Asleep: nothing is said of one that was read to its end, and it is of one that was not.
  const z = new Guest(w, 'z', 'o', 'b');
  z.print('zzz\n');
  await w.pass(r, 5_000);
  z.runs = false;
  await w.pass(r, 10_000);
  await r.last(z.vm, [], false);
  expect(w.lines('z', 'platform')).toEqual([]);
  z.runs = true;
  w.diskUp = false;
  z.print('more\n');
  await w.pass(r, 20_000);
  z.runs = false;
  await w.pass(r, 10_000);
  w.diskUp = true;
  await r.last(z.vm, [], false);
  expect(w.lines('z', 'platform')).toEqual(['platinum: this VM was deleted while it slept, before its last lines were read']);
  await r.settle(true);
  expect(w.used('b', 'missed').bytes).toBe(5);

  // Of one that was in another boot when it fell asleep nobody saw how long its file is. Its log says so, once this machine has room for that.
  const n = new Guest(w, 'n', 'o', 'c');
  n.print('nnn\n');
  await w.pass(r, 5_000);
  n.restart(); n.print('booted\n');
  n.piece = async () => { throw new Error('no answer'); };
  await w.pass(r, 10_000);
  n.runs = false;
  await w.pass(r, 10_000);
  w.diskUp = false;
  await w.reader(r.state()).last(n.vm, [], false);
  expect(w.lines('n', 'platform').filter((l) => l.includes('deleted'))).toEqual([]);
});

test('what this machine had no room to say is said later, once', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print('one\n');
  await w.pass(r, 5_000);
  g.print('two\n');
  w.diskUp = false;
  void r.last(g.vm, []);
  await w.pass(r, 4_000);
  g.runs = false;
  await w.pass(r, 30_000);
  expect(w.lines('s', 'platform')).toEqual([]);
  w.diskUp = true;
  await w.pass(r, 30_000);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform').map((x) => x.line)).toEqual([expect.stringContaining('this VM ended before its last lines were read')]);
  await r.settle(true);
  expect(w.used('a', 'missed').bytes).toBe(4);
});

test('a last read is over only once it saw the end of the file of the boot the VM is in', async () => {
  const w = new World(), r = w.reader(), all = ['emptied', 'booted', 'as_long'].map((id) => new Guest(w, id, 'o', `a_${id}`)), [emptied, booted, asLong] = all as [Guest, Guest, Guest];
  for (const g of all) g.print(text(numbered(0, 50)));
  await w.pass(r, 40_000);
  // Shorter than what was read of it; begun anew by a boot nobody was told of, and as long by chance as the last one was.
  emptied.file = enc.encode('panic: after it was emptied\n');
  booted.restart(); booted.print('panic: in the new boot\n');
  asLong.boot = newBoot(); asLong.file = enc.encode(text(numbered(50, 50)).slice(0, asLong.file.length));
  const read = Promise.all(all.map((g) => r.last(g.vm, [])));
  await w.pass(r, 3_250);
  expect(await read).toEqual([true, true, true]);
  expect([w.lines('emptied').at(-1), w.lines('booted').at(-1), w.lines('as_long').filter((l) => l === 'line 97')]).toEqual(['panic: after it was emptied', 'panic: in the new boot', ['line 97']]);
  // One that is in another boot whenever it is asked is not read, and its log says that lines are missing.
  const g = new Guest(w, 'never', 'o', 'b');
  g.print('one\n');
  g.lie.boot = newBoot;
  const at = w.now;
  let ended = 0;
  const never = r.last(g.vm, []).finally(() => { ended = w.now - at; });
  await w.pass(r, 4_000);
  expect([await never, ended]).toEqual([false, 3_000]);
  expect(w.lines('never', 'platform')).toContainEqual(expect.stringMatching(/^platinum: this VM ended before its last lines were read; /));
});

test('a last read waits for nothing but the VM: no store, no batch that fills and no look from before', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  // The store takes six seconds to say anything, and while it takes no batches one lingers for five.
  w.storeMs = 6_000; w.lingerMs = 5_000;
  g.print('Error: no DATABASE_URL\n');
  const read: [boolean, number][] = [], last = (f: Guest) => { const at = w.now; void r.last(f.vm, []).then((x) => { read.push([x, w.now - at]); }); };
  // Before any feed; while a look asks the store; while one waits for its batch; and while one waits for a guest that hung then.
  last(g);
  await w.pass(r, 4_000);
  const asking = new Guest(w, 't', 'o', 'b'), filling = new Guest(w, 'u', 'o', 'c'), hung = new Guest(w, 'v', 'o', 'd');
  asking.print('one\n'); filling.print('two\n'); hung.print('three\n');
  await w.pass(r, 5_250);
  last(asking);
  await w.pass(r, 4_000);
  filling.print('more\n'); hung.before = () => w.sleep(5_000);
  await w.pass(r, 8_000);
  hung.before = () => {};
  last(filling); last(hung);
  await w.pass(r, 4_000);
  expect(read.map(([x]) => x)).toEqual([true, true, true, true]);
  expect(Math.max(...read.map(([, ms]) => ms))).toBeLessThan(2_000);
  expect(['s', 't', 'u', 'v'].map((id) => w.lines(id).at(-1))).toEqual(['Error: no DATABASE_URL', 'one', 'more', 'three']);
});

test('a VM whose release was replaced is looked at every second until it goes', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  await w.pass(r, 60_000);
  g.vm = { ...g.vm, leaving: true };
  await w.pass(r, 5_000);
  const reads = g.reads;
  await w.pass(r, 20_000);
  expect(g.reads - reads).toBeGreaterThanOrEqual(18);
});

test('a log that is emptied or replaced while its VM runs is read on from its first byte, as another file, and says so once', async () => {
  // The app opens its log for appending: what it prints next begins at 0.
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), old = text(numbered(0, 50));
  g.print(old);
  await w.pass(r, 40_000);
  g.file = enc.encode('after\n');
  await w.pass(r, 12_000);
  g.print('and more\n');
  await w.pass(r, 40_000);
  expect(w.lines('s')).toEqual([...numbered(0, 50), 'after', 'and more']);
  expect(w.lines('s', 'platform')).toEqual([expect.stringMatching(/^platinum: this app's log was emptied or replaced in its VM; up to \d+ s of lines before that may be missing$/)]);
  // Another box finds which file it is, and goes on in it without a gap.
  g.print('for the other\n');
  await w.pass(w.reader(), 40_000);
  expect(w.lines('s')).toEqual([...numbered(0, 50), 'after', 'and more', 'for the other']);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'app')).toHaveLength(53);
});

test('an app that writes on at its old place after its log was emptied loses no line, and none is said to be left out', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), row = `${'x'.repeat(1023)}\n`;
  for (let i = 0; i < 40; i++) { g.print(row.repeat(1024)); await w.pass(r, 3_000); }
  await w.pass(r, 20_000);
  const at = g.file.length, before = w.lines('s').length;
  expect(before).toBe(at / 1024);
  g.file = new Uint8Array(0);
  await w.pass(r, 12_000);
  // As a file that is open without O_APPEND: its length is back, and before the new line is nothing.
  g.file = new Uint8Array(at); g.print('after\n');
  await w.pass(r, 12_000);
  expect(w.lines('s').length).toBe(before + 1);
  expect(w.lines('s').at(-1)).toBe('after');
  await r.settle(true);
  expect([...w.leftOut.keys()].filter((k) => k.endsWith(' behind'))).toEqual([]);
}, 30_000);

test('nor does it when another box reads on before the app has printed again, wherever the app goes on', async () => {
  for (const goesOn of ['at its old place', 'at the first byte'] as const) for (const seen of ['empty', 'written to'] as const) {
    const w = new World(), one = w.reader(), g = new Guest(w, 's', 'o', 'a');
    g.print(text(numbered(0, 2000)));
    await w.pass(one, 40_000);
    const at = g.file.length;
    g.file = new Uint8Array(0);
    await w.pass(one, 12_000);
    const two = w.reader();
    if (seen === 'empty') await w.pass(two, 12_000);
    if (goesOn === 'at its old place') g.file = new Uint8Array(at);
    g.print('after one\nafter two\n');
    await w.pass(two, 40_000);
    expect(w.lines('s')).toEqual([...numbered(0, 2000), 'after one', 'after two']);
    expect([...w.leftOut].filter(([, n]) => n.bytes)).toEqual([]);
    // The place is known by now, and a third box has nothing to read again.
    const n = w.shipped.length;
    await w.pass(w.reader(), 12_000);
    g.print('after three\n');
    await w.pass(w.reader(), 12_000);
    expect(w.shipped.slice(n).flatMap((s) => s.rows).map((x) => x.line)).toEqual(['after three']);
  }
});

test('the first line after an emptied log is there as well when the app had printed much that was not read before', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 100)));
  await w.pass(r, 40_000);
  // Between two looks: 20 KB more, then it is emptied, and the app goes on where it was.
  const read = g.file.length;
  g.print(text(numbered(100, 2000)));
  const at = g.file.length;
  g.file = new Uint8Array(0);
  await w.pass(r, 12_000);
  g.file = new Uint8Array(at);
  g.print('after one\nafter two\n');
  await w.pass(r, 12_000);
  expect(w.lines('s')).toEqual([...numbered(0, 100), 'after one', 'after two']);
  // What nobody can read any more is counted, to the byte.
  expect([...w.leftOut].filter(([, n]) => n.bytes)).toEqual([['a trimmed', { rows: 0, bytes: at - read }]]);
});

test('what may be missing before a restart is the time since the log was last seen to its end, and is not guessed at', async () => {
  const said = /^platinum: this VM restarted; up to (\d+) (s|min) of lines before that may be missing$/;
  const ms = (line: string) => { const [, n, unit] = said.exec(line) ?? []; return Number(n) * (unit === 's' ? 1_000 : 60_000); };
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), restarts = () => w.shipped.flatMap((s) => s.rows).filter((x) => x.line.includes('this VM restarted'));
  g.print('one\n');
  await w.pass(r, 40_000);
  g.print('two\n');
  await w.pass(r, 12_000);
  g.restart();
  await w.pass(r, 12_000);
  const first = ms(restarts().at(-1)!.line);
  expect(first).toBeGreaterThanOrEqual(1_000);
  expect(first).toBeLessThan(75_000);
  // Its app is near the end of its day's allowance: it is looked at every ten minutes. What it prints in between is gone with a restart of its own.
  w.left.set('a', Math.ceil((86_400_000 - (w.now % 86_400_000)) / TRICKLE_MS) * TRICKLE_APP);
  g.print('three\n');
  await w.pass(r, 12_000);
  const printed = w.now;
  g.print('lost\n');
  await w.pass(r, 4 * 60_000);
  g.boot = newBoot(); g.file = new Uint8Array(0);
  await w.pass(r, 12 * 60_000);
  const late = restarts().at(-1)!;
  expect(ms(late.line)).toBeGreaterThanOrEqual(Date.parse(late.ts) - printed);
  expect(ms(late.line)).toBeGreaterThan(4 * 60_000);
  expect(ms(late.line)).toBeLessThanOrEqual(21 * 60_000);
  expect(restarts()).toHaveLength(2);
  // A reader that has only this one's notes does not know when that was.
  g.restart();
  await w.pass(w.reader(r.state()), 12_000);
  expect(restarts().map((x) => x.line).slice(2)).toEqual(['platinum: this VM restarted; earlier lines may be missing']);
});

test('a log whose old part was given back to the disk keeps its places: nothing is read twice and nothing is new', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print(text(numbered(0, 2000)));
  await w.pass(r, 40_000);
  // apps/logTrim.ts: a hole where the old lines were, the same length.
  g.file.fill(0, 0, 8192);
  g.print(text(numbered(2000, 10)));
  await w.pass(r, 40_000);
  await w.pass(w.reader(), 40_000);
  expect(w.lines('s')).toEqual(numbered(0, 2010));
  expect(w.lines('s', 'platform')).toEqual([]);
  expect(w.shipped.flatMap((s) => s.rows)).toHaveLength(2010);
});

test('after a restart or on another box, a line whose beginning was left out is not taken for a whole one', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a'), lines = numbered(0, (BEHIND + 4 * MiB) / 1000, 990);
  g.print('first\n');
  await w.pass(r, 40_000);
  g.print(text(lines));
  // It goes on near the end, and before one line of that is safe the process ends.
  w.diskUp = false;
  await w.pass(r, 70_000);
  expect(w.used('a', 'behind').bytes).toBeGreaterThan(BEHIND);
  const saved = r.state(), told = [...w.stored], whole = new Set(['first', ...lines]);
  w.diskUp = true;
  for (const next of [w.reader(saved), w.reader()]) {
    w.stored = new Map(told);
    await w.pass(next, 40_000);
    expect(w.lines('s').filter((l) => !whole.has(l))).toEqual([]);
    expect(w.lines('s').at(-1)).toBe(lines.at(-1)!);
    w.shipped = [];
  }
}, 30_000);

test('VMs told in several parts are all read, and one is forgotten only after a whole round without it', async () => {
  const w = new World(), r = w.reader(), all = Array.from({ length: 6 }, (_, i) => new Guest(w, `s${i}`, 'o', `a${i}`)), part = (a: number, b: number) => all.slice(a, b).map((g) => g.vm);
  r.feed(part(0, 2), w.secrets, { first: true, last: false });
  r.feed(part(2, 4), {}, { first: false, last: false });
  expect(r.status().vms).toBe(4);
  r.feed(part(4, 6), {}, { first: false, last: true });
  expect(r.status().vms).toBe(6);
  // The next round breaks off: who was not reached stays.
  r.feed(part(0, 2), {}, { first: true, last: false });
  expect(r.status().vms).toBe(6);
  r.feed(part(0, 2), {}, { first: true, last: false });
  r.feed(part(3, 6), {}, { first: false, last: true });
  expect(r.status().vms).toBe(5);
  // A process that began in the middle of a round forgets nobody by its end.
  const two = w.reader();
  two.feed(part(0, 4), {}, { first: true, last: true });
  const three = w.reader();
  three.feed(part(0, 2), {}, { first: false, last: false });
  three.feed(part(4, 6), {}, { first: false, last: true });
  expect([two.status().vms, three.status().vms]).toEqual([4, 4]);
});

test('who has the most VMs costs no more for each of them: apps are counted once a feed, and nobody is asked for without a free place', async () => {
  const w = new World(), r = w.reader(), N = 5_000;
  let looked = 0, asked = 0;
  for (let i = 0; i < N; i++) {
    const g = new Guest(w, `s${i}`, `o${i % 100}`, `a${i}`), { app, ...vm } = g.vm;
    g.vm = Object.defineProperty(vm as FeedVm, 'app', { enumerable: true, get: () => { looked++; return app; } });
    g.before = () => w.sleep(60_000);
  }
  const d = (r as any).d as Deps, left = d.left;
  d.left = (o, a) => { asked++; return left(o, a); };
  r.feed(w.feed(), w.secrets);
  looked = asked = 0;
  // Every place is taken by the first call; in the others there is none.
  for (let i = 0; i < 20; i++) r.tick();
  expect(asked).toBeLessThanOrEqual(READS_ALL);
  expect(looked).toBeLessThanOrEqual(READS_ALL * 10);
});

test('how far logs are goes to the store for all VMs at once, twice a minute at most, and only of those that moved', async () => {
  const w = new World(), r = w.reader(), all = Array.from({ length: 12 }, (_, i) => new Guest(w, `s${i}`, 'o', `a${i}`));
  let calls = 0;
  const d = (r as any).d as Deps, tell = d.tell;
  d.tell = (rows) => { calls++; return tell(rows); };
  for (const g of all) g.runs = false;
  // One more each five seconds, and all but the last print on without end.
  await w.pass(r, 60_000, () => { const i = (w.now - T0) / 5_000; if (Number.isInteger(i) && all[i - 1]) all[i - 1]!.runs = true; for (const g of all) if (g.runs && (g !== all[11] || !g.file.length)) g.print(`${w.now}\n`); });
  calls = 0; w.progress = [];
  await w.pass(r, 5 * 60_000, () => { for (const g of all.slice(0, 11)) g.print(`${w.now}\n`); });
  expect(calls).toBeGreaterThanOrEqual(9);
  expect(calls).toBeLessThanOrEqual(10);
  expect(w.progress.filter((p) => p.sandbox_id === 's0').length).toBe(calls);
  expect(w.progress.filter((p) => p.sandbox_id === 's11').length).toBeLessThanOrEqual(1);
});

test('a guest that lies hurts nobody but itself', async () => {
  const w = new World(), r = w.reader(), good = new Guest(w, 'good', 'org_g', 'app_g');
  const boots = new Guest(w, 'boots', 'org_x', 'app_boots'), junk = new Guest(w, 'junk', 'org_x', 'app_junk'), shrinks = new Guest(w, 'shrinks', 'org_x', 'app_shrinks'), huge = new Guest(w, 'huge', 'org_x', 'app_huge');
  boots.lie.boot = newBoot;
  boots.print('again and again\n');
  junk.lie.boot = () => `${good.boot}' OR 1`;
  shrinks.print(text(numbered(0, 10)));
  huge.print('small\n');
  huge.lie.size = 2 ** 40;
  await w.pass(r, 30_000, () => { if (w.now === T0 + 10_000) shrinks.file = new Uint8Array(3); good.print(`${w.now}\n`); });
  await r.settle(true);
  expect(w.lines('good').length).toBeGreaterThan(100);
  expect(w.lines('junk')).toEqual([]);
  // Every row is under its own VM's app, whatever it said.
  for (const s of w.shipped) for (const x of s.rows) expect(x).toMatchObject({ org_id: w.guests.get(x.sandbox_id!)!.vm.org, app_id: w.guests.get(x.sandbox_id!)!.vm.app });
  for (const u of w.leftOut.values()) expect(Number.isSafeInteger(u.bytes)).toBe(true);
  expect(w.lines('boots', 'platform').length).toBeLessThanOrEqual(130);
  expect(r.status()).toMatchObject({ vms: 5, unreadable: 1 });
});

test('two readers give the same rows for the same file, however it came', async () => {
  const lines = Array.from({ length: 400 }, (_, i) => (i % 7 === 0 ? `é${'ü'.repeat(i)}` : i % 11 === 0 ? '' : `line ${i} token-abcdef123456`));
  const file = enc.encode(text(lines)), rows: LogRow[][] = [];
  for (const cut of [1000, 1777]) {
    const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a', ['token-abcdef123456']);
    g.boot = 'aaaaaaaa-0000-4000-8000-000000000000';
    let at = 0;
    await w.pass(r, 60_000, () => { if (at < file.length) { g.print(file.slice(at, at + cut)); at += cut; } });
    rows.push(w.shipped.flatMap((s) => s.rows).map((x) => ({ ...x, ts: '' })));
  }
  expect(rows[0]!.length).toBeGreaterThan(300);
  expect(rows[1]).toEqual(rows[0]!);
  const r: Range[] = [[0, file.length]];
  expect(doneTo(joined([], r))).toBe(file.length);
});
