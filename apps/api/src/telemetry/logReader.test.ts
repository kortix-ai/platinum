import { expect, test } from 'bun:test';
import { BEHIND, BEHIND_KEEP, DAY, FIRST, LAST, LINE_COST, TRICKLE_APP, TRICKLE_MS } from './limits';
import { BOOT_FILE, type Deps, FEED_MS, type FeedVm, LOG_FILE, LogReader, type Note } from './logReader';
import { doneTo, joined, type Range } from './ranges';
import type { LogRow, ProgressRow, UsageRow } from './rows';

const T0 = 20_000 * 86_400_000 + 3_600_000, KiB = 1024, MiB = 1024 * KiB;
const enc = new TextEncoder();
let bootNo = 0;
const newBoot = () => `00000000-0000-4000-8000-${String(++bootNo).padStart(12, '0')}`;

/** A clock that stands still between steps, and the store, the disk and the guests around a reader. */
class World {
  now = T0;
  private timers: [number, () => void][] = [];
  guests = new Map<string, Guest>();
  shipped: { rows: LogRow[]; note?: Note; at: number }[] = [];
  usage: UsageRow[] = [];
  progress: ProgressRow[] = [];
  /** Up to where the store says a boot is done, by `sandbox boot`. */
  stored = new Map<string, number>();
  /** What an app has left of its day, where it is not all of it. */
  left = new Map<string, number>();
  storeUp = true; diskUp = true; memory = 64 * MiB; confirm = true;
  readers: LogReader[] = [];

  sleep(ms: number): Promise<void> { return new Promise((r) => this.timers.push([this.now + ms, r])); }
  reader(saved?: string | null): LogReader {
    const d: Deps = {
      piece: async (vm, path, offset, limit) => { expect(path).toBe(LOG_FILE); return this.guests.get(vm.sandbox)!.piece(offset, limit); },
      small: async (vm, path) => { expect(path).toBe(BOOT_FILE); return this.guests.get(vm.sandbox)!.bootId(); },
      ship: async (rows, note) => {
        if (!this.diskUp) throw new Error('no room');
        for (const x of rows) if (x.source === 'app' && this.left.has(x.app_id)) this.left.set(x.app_id, this.left.get(x.app_id)! - JSON.stringify(x).length - 1);
        this.shipped.push({ rows, note, at: this.now });
        if (note && this.confirm) queueMicrotask(() => r.confirmed(note));
      },
      tell: async (rows) => { this.progress.push(...rows); for (const p of rows) this.stored.set(`${p.sandbox_id} ${p.boot}`, p.done_to); },
      usage: async (rows) => { this.usage.push(...rows); },
      reserve: (n) => { if (n > this.memory) return null; this.memory -= n; return () => { this.memory += n; }; },
      left: (_, app) => ({ bytes: this.left.get(app) ?? DAY.logs.app.bytes, by: 'app_day' }),
      progress: async (vm, boot) => { if (!this.storeUp) throw new Error('down'); return this.stored.get(`${vm.sandbox} ${boot}`) ?? 0; },
      now: () => this.now, sleep: (ms) => this.sleep(ms),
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
      for (let i = 0; i < 30; i++) await Promise.resolve();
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
  used(app: string, reason: string): { rows: number; bytes: number } {
    const u = this.usage.filter((x) => x.app_id === app && x.reason === reason);
    return { rows: u.reduce((n, x) => n + x.rows, 0), bytes: u.reduce((n, x) => n + x.bytes, 0) };
  }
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
  for (const bad of ['', 'not json', '{"v":2}', 'null']) expect(w.reader(bad).status().vms).toBe(0);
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
  expect(w.lines('s', 'platform')).toEqual(['platinum: this VM restarted; up to 10 s of lines before it may be missing']);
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

test('a VM that does not answer any more is given up after three seconds; what is missing is counted and said once', async () => {
  const w = new World(), r = w.reader(), g = new Guest(w, 's', 'o', 'a');
  g.print('one\n');
  await w.pass(r, 40_000);
  g.before = () => w.sleep(60_000);
  const at = w.now, ends: number[] = [];
  for (let i = 0; i < 2; i++) void r.last(g.vm, []).then((x) => { expect(x).toBe(false); ends.push(w.now - at); });
  await w.pass(r, 4_000);
  expect(ends).toEqual([3_000, 3_000]);
  expect(w.lines('s', 'platform')).toEqual([expect.stringMatching(/^platinum: this VM ended before its last lines were read; up to 1?\d s of lines are missing$/)]);
  expect(w.shipped.flatMap((s) => s.rows).filter((x) => x.source === 'platform')).toHaveLength(1);
  expect(w.shipped.at(-1)!.rows[0]).toMatchObject({ event_key: `ended:s:${g.boot}`, level: 'warn' });

  // Asleep: nothing is said of one that was read to its end, and it is of one that was not.
  const z = new Guest(w, 'z', 'o', 'b');
  z.print('zzz\n');
  await w.pass(r, 5_000);
  z.runs = false;
  await w.pass(r, 10_000);
  expect(await r.last(z.vm, [], false)).toBe(true);
  expect(w.lines('z', 'platform')).toEqual([]);
  z.runs = true;
  w.diskUp = false;
  z.print('more\n');
  await w.pass(r, 20_000);
  z.runs = false;
  await w.pass(r, 10_000);
  w.diskUp = true;
  expect(await r.last(z.vm, [], false)).toBe(false);
  expect(w.lines('z', 'platform')).toEqual(['platinum: this VM was deleted while it slept, before its last lines were read']);
  await r.settle(true);
  expect(w.used('b', 'missed').bytes).toBe(5);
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
  for (const u of w.usage) expect(Number.isSafeInteger(u.bytes)).toBe(true);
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
