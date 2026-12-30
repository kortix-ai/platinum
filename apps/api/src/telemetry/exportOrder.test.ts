// The rule by itself, against a plain model of what may be sent, and what may be deleted or given up. Run: bun test src/telemetry/exportOrder.test.ts
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Listed, type Order, type ReadAt, lacks, lost, maySend, nothing, older, takeAddresses, takeList } from './exportOrder';
import { LogExport } from './logExport';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SINCE = '2026-12-01T00:00:00.000Z';
const t = (id: string, version = 'v1', change = version, off = false): Listed => ({ id, rev: 1, version, change, off: off ? SINCE : null });
const list = (at: number, ...targets: Listed[]) => ({ read: [at, 0] as ReadAt, targets });
/** The rule with a clock, and an address given at once for whatever is asked for. */
function rule() {
  const r = { o: nothing(1_000), now: 1_000, gone: [] as string[], feed: (l: ReturnType<typeof list>): boolean => { const by = takeList(r.o, l, r.now); r.o = by.order; r.gone.push(...by.deeds.gone); return by.went; },
    tell: (ticket: number, ...of: Listed[]): string[] => { const a = takeAddresses(r.o, ticket, looked(of)); r.o = a.order; return a.took; },
    sends: (id: string): boolean => maySend(r.o, id, 'v1', r.now), paused: (id: string): boolean => !!r.o.targets.get(id)?.paused };
  return r;
}

test('two late lists after a silence: the second, which has a deleted target again, does not make it one to send to', () => {
  const r = rule(), a = t('a');
  r.feed(list(1641, a)); r.tell(r.o.ticket, a);
  expect(r.sends('a')).toBe(true);
  // Deleted, and no list for a minute.
  r.now += 61_000;
  const before = r.o.ticket;
  expect(r.feed(list(1639))).toBe(true);
  expect([r.sends('a'), r.paused('a'), r.o.targets.get('a')!.seen]).toEqual([false, true, [1641, 0]]);
  expect(r.feed(list(1640, a))).toBe(true);
  expect([r.sends('a'), r.paused('a'), lacks(r.o), r.o.targets.get('a')!.seen]).toEqual([false, true, ['a'], [1641, 0]]);
  // Not with an address that was asked for before, and with one that was read now.
  expect([r.tell(before, a), r.sends('a')]).toEqual([[], false]);
  expect([r.tell(r.o.ticket, a), r.sends('a'), r.paused('a')]).toEqual([['a'], true, false]);
  // The next one that lacks it is older than the one that had it: that deletes nothing. A newer one does.
  expect([r.feed(list(1640, t('b'))), r.paused('a'), r.gone]).toEqual([true, true, []]);
  expect([r.feed(list(1642, t('b'))), r.gone]).toEqual([true, ['a']]);
});

test('an address that was asked for before a list that lacked its target is not taken after it, whatever comes in between', () => {
  const r = rule(), a = t('a');
  r.feed(list(10, a)); const asked = r.o.ticket;
  r.now += 61_000; r.feed(list(8)); r.feed(list(9, a));
  expect([r.tell(asked, a), r.sends('a')]).toEqual([[], false]);
  // Nor one while no list has it.
  r.feed(list(9)); expect(r.tell(r.o.ticket, a)).toEqual([]);
});

test('missing for a day: what waits is given up. For two: it goes. A list that has it again brings it back', () => {
  const r = rule(), a = t('a');
  r.feed(list(10, a)); r.now += 2 * MIN; r.feed(list(9));
  const at = r.now, up = () => lost(r.o.targets.get('a')!, r.now);
  r.now = at + DAY; r.feed(list(9)); expect(up()).toBe(false);
  // By the clock, also when no list comes.
  r.now += 1; expect(up()).toBe(true); r.feed(list(9)); expect(up()).toBe(true);
  r.feed(list(9, a)); expect(up()).toBe(true);
  r.tell(r.o.ticket, a); expect([up(), r.sends('a')]).toEqual([false, true]);
  r.feed(list(9)); r.now += 2 * DAY; r.feed(list(9)); expect(r.gone).toEqual([]);
  r.now += 1; r.feed(list(9)); expect(r.gone).toEqual(['a']);
});

test('sealed again it is the same target at a new version; changed it begins anew', () => {
  const r = rule();
  r.feed(list(1, t('a'))); r.tell(r.o.ticket, t('a'));
  const by = takeList(r.o, list(2, t('a', 'v2', 'v1')), 0);
  expect([by.deeds, maySend(by.order, 'a', 'v2', 0)]).toEqual([{ gone: [], forget: ['a'], anew: [], off: {} }, false]);
  expect(takeList(by.order, list(3, t('a', 'v2', 'v2')), 0).deeds).toEqual({ gone: [], forget: ['a'], anew: ['a'], off: {} });
});

test('a late list that has a target before a change begins nothing anew; once somebody looked and it is so, it does', () => {
  const r = rule(), was = t('a', 'v1'), now = t('a', 'v2'), anew = (l: ReturnType<typeof list>) => { const by = takeList(r.o, l, r.now); r.o = by.order; return by.deeds.anew; };
  r.feed(list(9, was));
  expect(anew(list(10, now))).toEqual(['a']);
  r.now += 61_000;
  expect([anew(list(9, was)), lacks(r.o), anew(list(10, now))]).toEqual([[], ['a'], []]);
  // The database was put back.
  r.now += 61_000;
  expect(anew(list(9, was))).toEqual([]);
  const by = takeAddresses(r.o, r.o.ticket, { a: was });
  expect([by.anew, takeAddresses(by.order, r.o.ticket, { a: was }).anew, takeList(by.order, list(9, was), r.now).deeds.anew]).toEqual([['a'], [], []]);
});

test('off as the first that is heard of a target: what waits for it is given up by the second list that says so', () => {
  const r = rule(), off = t('a', 'v1', 'v1', true), deeds = (waits: boolean) => { const by = takeList(r.o, list(5, off), r.now, () => waits); r.o = by.order; return [Object.keys(by.deeds.off), maySend(r.o, 'a', 'v1', r.now)]; };
  expect([deeds(true), deeds(true)]).toEqual([[[], false], [['a'], false]]);
  r.o = nothing(r.now);
  expect(deeds(false)).toEqual([['a'], false]);
});

test('off was said of a change: that is final, whoever says so and however late, and only another change of its owner ends it', () => {
  const on = t('a', 'v1'), off = t('a', 'v1', 'v1', true), next = t('a', 'v2');
  for (const how of ['a list too old to be gone by', 'one of the same moment', 'a newer one', 'an answer asked for too early'] as const) {
    const r = rule(), may = (test = false) => maySend(r.o, 'a', 'v1', r.now, test);
    r.feed(list(4, on)); const early = r.o.ticket;
    r.now += 61_000; r.feed(list(3, on)); r.tell(r.o.ticket, on); r.feed(list(5, on));
    expect([how, may()]).toEqual([how, true]);
    const by = how === 'an answer asked for too early' ? { ...takeAddresses(r.o, early, looked([off])), went: false } : null, l = by ? null : takeList(r.o, list(how === 'a newer one' ? 6 : how === 'one of the same moment' ? 5 : 4, off), r.now);
    r.o = (by ?? l)!.order;
    expect([how, by?.took ?? l!.went, by?.off ?? l!.deeds.off, may(), may(true)]).toEqual([how, by ? [] : how !== 'a list too old to be gone by', { a: SINCE }, false, true]);
    // Neither a newer list nor somebody who looked says otherwise.
    r.feed(list(7, on)); r.tell(r.o.ticket, on);
    expect(may()).toBe(false);
    r.feed(list(8, next)); r.tell(r.o.ticket, next);
    expect(maySend(r.o, 'a', 'v2', r.now)).toBe(true);
    // Of the change before, it is no news.
    r.feed(list(8, next)); expect(takeList(r.o, list(7, off), r.now).deeds.off).toEqual({});
    expect(maySend(r.o, 'a', 'v2', r.now)).toBe(true);
  }
});

test('missing for two days, and its lines are still there: the list that finds them does not delete it, and the next does', () => {
  const r = rule(); let waits = true;
  r.feed(list(10, t('a'))); r.now += 2 * MIN; r.feed(list(9)); r.now += 2 * DAY + 1;
  const gone = () => { const by = takeList(r.o, list(9), r.now, () => waits); r.o = by.order; return by.deeds.gone; };
  expect(gone()).toEqual([]); waits = false; expect(gone()).toEqual(['a']);
});

test('off by a late list that has it as it was before a change: nothing is sent and nothing is given up. Once somebody looked and it is so, or by a list that has the change, it is off', () => {
  const r = rule(), off = t('a', 'v1', 'v1', true), a = t('a', 'v2');
  const deeds = (l: ReturnType<typeof list>) => { const by = takeList(r.o, l, r.now); r.o = by.order; return Object.keys(by.deeds.off); }, may = (version: string, test = false) => maySend(r.o, 'a', version, r.now, test);
  expect(deeds(list(1159, off))).toEqual(['a']);
  expect(deeds(list(1160, a))).toEqual([]);
  r.now += 61_000;
  expect(deeds(list(1159, off))).toEqual([]);
  // A database that was put back says so: a test line may go, and no other.
  r.tell(r.o.ticket, off);
  expect([may('v1'), may('v1', true)]).toEqual([false, true]);
  // The newest list says that it is on.
  expect(deeds(list(1160, a))).toEqual([]);
  r.tell(r.o.ticket, a);
  expect(may('v2')).toBe(true);
  expect(deeds(list(1161, t('a', 'v2', 'v2', true)))).toEqual(['a']);
  r.tell(r.o.ticket, t('a', 'v2', 'v2', true));
  expect([may('v2'), may('v2', true)]).toEqual([false, true]);
});

/** The same each time for the same seed. */
const dice = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32; };

/**
 * A database, the lists that were read from it and are on their way, and a plain judge. Nothing in it knows the rule but for
 * four sentences: nothing is sent to a target that the newest list there ever was lacks, or has as something else, unless
 * somebody looked where it is after that list came; nothing at all once no list was gone by for a minute; nothing at a change
 * that anything said to be off that came, however old it was; and what waits is given up only at such a change.
 */
function world(seed: number) {
  const random = dice(seed), pick = <T>(of: T[]) => of[Math.floor(random() * of.length)]!, chance = (p: number) => random() < p;
  let db = new Map<string, Listed>(), at = 1, made = 0, backup = { db: new Map(db), at }, step = 0, lists = [list(1)], newest = { l: list(0), step: 0 };
  /** `read`: what somebody saw who looked for the addresses at `step`. */
  type Ask = { ticket: any; read: Map<string, Listed>; step: number };
  /** Changes that something that came says are off. It stays true of them, whatever comes later. */
  const heard = new Set<string>();
  const asks: Ask[] = [], given = new Map<string, number>();
  /** Changes that were found to be off. That is known beside the database, and stays when that is put back. */
  const off = new Set<string>();
  const w = {
    back: 0, chance, say: (what: string) => { throw new Error(`seed ${seed}, step ${step}: ${what}`); },
    /** What happens next: a list comes, or addresses do, or time goes by, or nothing that is seen here. */
    next(): { list?: ReturnType<typeof list>; ask?: Ask; ms?: number } {
      const p = random();
      step++;
      if (p < 0.12) { at++; const id = `t${++made}`; db.set(id, t(id, `v${++made}`)); }
      else if (p < 0.2 && db.size) { at++; const x = pick([...db.values()]); db.set(x.id, t(x.id, `v${++made}`)); }
      else if (p < 0.22 && db.size) { at++; const x = pick([...db.values()]); db.set(x.id, t(x.id, `v${++made}`, x.change)); }
      else if (p < 0.3 && db.size) { at++; db.delete(pick([...db.keys()])); }
      else if (p < 0.33 && db.size) off.add(pick([...db.values()]).change);
      else if (p < 0.34) backup = { db: new Map(db), at };
      else if (p < 0.37) { db = new Map(backup.db); at = backup.at; w.back++; }
      else if (p < 0.46) lists = [...lists.slice(-7), w.look()];
      else if (p < 0.56) return { ms: pick([5_000, 30_000, 61_000, 61_000, 13 * HOUR]) };
      // What is off is read apart from a list, and can be read long after it.
      else if (p < 0.8) { const l = chance(0.4) ? w.look() : pick(lists); return { list: w.comes(chance(0.3) ? w.marked(l) : l) }; }
      else if (asks.length) return { ask: chance(0.6) ? asks.pop()! : pick(asks) };
      return {};
    },
    marked: (l: ReturnType<typeof list>) => ({ ...l, targets: l.targets.map((x) => t(x.id, x.version, x.change, off.has(x.change))) }),
    look: () => w.marked(list(at, ...db.values())),
    /** What waits for it is given up, as it is off. */
    judgeOff(id: string, change: string): void { if (!heard.has(change)) w.say(`what waits for ${id} is given up as it is off at ${change}, which nothing said`); },
    isOff: (change: string) => heard.has(change),
    /** This list is delivered now. */
    comes(l: ReturnType<typeof list>) {
      if (!older(l.read, newest.l.read)) newest = { l, step };
      for (const x of l.targets) if (x.off) heard.add(x.change);
      return l;
    },
    /** Somebody looks now where the targets are, and says so now or later. */
    asked: (ticket: any) => { asks.push({ ticket, read: new Map(w.look().targets.map((x) => [x.id, x])), step }); },
    /** The process was told so of this target. */
    given: (id: string, a: Ask) => { const it = `${id} ${a.read.get(id)!.version}`; given.set(it, Math.max(a.step, given.get(it) ?? 0)); },
    /** This is what somebody saw who looked. */
    told: (a: Ask) => { for (const x of a.read.values()) if (x.off) heard.add(x.change); },
    judge(id: string, version: string, change?: string): void {
      if (change && heard.has(change)) w.say(`${id} at ${version} is sent to, which was heard to be off`);
      const looked = given.get(`${id} ${version}`), there = newest.l.targets.some((x) => x.id === id && x.version === version);
      if (looked === undefined) w.say(`${id} at ${version} is sent to, and nobody said where that is`);
      if (!there && looked! < newest.step) w.say(`${id} at ${version} is sent to, which the newest list lacks, and nobody has looked since`);
    },
  };
  return w;
}

test('lists and addresses in any order, late, twice, of a database that is put back: never to a target that the newest list lacks, but where somebody looked since, and nothing is given up that need not be', () => {
  let sent = 0, offs = 0, late = 0, held = 0, back = 0, deleted = 0, looks = 0, restarts = 0;
  for (let seed = 1; seed <= 10_000; seed++) {
    const w = world(seed);
    let now = 1_000, o: Order = nothing(now), silence = now, last = list(0);
    /** The newest list of those gone by that had it, and since when it is missing. */
    const had = new Map<string, ReadAt>(), missing = new Map<string, number>();
    /** The change that how it does is of: as the newest list that had it says, or whoever looked since. */
    const begun = new Map<string, string>();
    const begins = (id: string, change: string, anew: string[]) => { if (anew.includes(id) !== (begun.has(id) && begun.get(id) !== change)) w.say(`${id} ${anew.includes(id) ? 'begins' : 'does not begin'} anew at ${change}, after ${begun.get(id)}`); if (anew.includes(id)) restarts++; begun.set(id, change); };
    /** What was said to be off is off, and no other. It can have been said before the change was known here: then somebody has to look first. */
    const settled = () => { for (const [id, k] of o.targets) if (w.isOff(k.begun) ? k.known && !k.off[k.begun] : k.off[k.begun]) w.say(`${id} at ${k.begun} is ${k.off[k.begun] ? '' : 'not '}off`); };
    for (let i = 0; i < 60; i++) {
      const { list: l, ask, ms = 0 } = w.next();
      now += ms;
      if (l) {
        const by = takeList(o, l, now), was = o;
        // The newest is always gone by, and an older one only after a silence.
        if (by.went !== (!older(l.read, was.read) || now - silence > MIN)) w.say(`${l.read} is ${by.went ? '' : 'not '}gone by after ${was.read}`);
        o = by.order;
        for (const id of Object.keys(by.deeds.off)) { offs++; w.judgeOff(id, o.targets.get(id)!.begun); }
        if (!by.went) { for (const id of Object.keys(by.deeds.off)) late++; settled(); continue; }
        silence = now; last = l;
        for (const x of l.targets) if (!had.has(x.id) || !older(l.read, had.get(x.id)!)) { had.set(x.id, l.read); missing.delete(x.id); begins(x.id, x.change, by.deeds.anew); } else if (by.deeds.anew.includes(x.id)) w.say(`${x.id} begins anew by an older list`);
        for (const x of l.targets) if (!o.targets.has(x.id)) w.say(`${x.id} is not there`);
        for (const x of l.targets) if (x.off && begun.get(x.id) !== x.change) held++;
        for (const id of was.targets.keys()) if (!l.targets.some((x) => x.id === id)) {
          const goes = older(had.get(id)!, l.read) || now - (missing.get(id) ?? now) > 2 * DAY;
          if (by.deeds.gone.includes(id) !== goes || o.targets.has(id) === goes) w.say(`${id} is ${o.targets.has(id) ? 'kept' : 'deleted'}`);
          if (goes) { deleted++; had.delete(id); missing.delete(id); begun.delete(id); } else missing.set(id, missing.get(id) ?? now);
        }
        if (lacks(o).length) w.asked(o.ticket);
      } else if (ask) {
        const all = takeAddresses(o, ask.ticket, looked([...ask.read.values()]));
        w.told(ask);
        o = all.order; looks += all.took.length;
        for (const id of all.took) { const x = ask.read.get(id)!; w.given(id, ask); missing.delete(id); begins(id, x.change, all.anew); }
        for (const id of Object.keys(all.off)) { offs++; w.judgeOff(id, o.targets.get(id)!.begun); }
      }
      settled();
      for (const [id, k] of o.targets) {
        if (!!k.paused !== missing.has(id)) w.say(`${id} is ${k.paused ? '' : 'not '}paused`);
        if (!maySend(o, id, k.version, now)) continue;
        sent++;
        w.judge(id, k.version, k.change);
        if (last.targets.some((x) => x.id === id && x.off)) w.say(`${id} is sent to, which the last list says is off`);
        if (now - silence > MIN) w.say(`${id} is sent to, and no list came for ${now - silence} ms`);
      }
    }
    // Then all goes well: each target that there is has an address, and nothing else is sent to.
    now += 61_000;
    const l = w.comes(w.look());
    for (let i = 0; i < 2; i++) { const by = takeList(o, l, now); o = takeAddresses(by.order, by.order.ticket, looked(l.targets)).order; }
    expect([...o.targets].filter(([id, k]) => maySend(o, id, k.version, now)).map(([id, k]) => `${id} ${k.version}`).sort()).toEqual(l.targets.filter((x) => !x.off).map((x) => `${x.id} ${x.version}`).sort());
    back += w.back;
  }
  // So that it is no test of nothing.
  expect([sent > 10_000, back > 1_000, deleted > 1_000, looks > 3_000, offs > 1_000, late > 30, held > 100, restarts > 1_000]).toEqual([true, true, true, true, true, true, true, true]);
});
/** What somebody says who looked. */
function looked(of: readonly Listed[]) { return Object.fromEntries(of.map((x) => [x.id, { version: x.version, change: x.change, off: x.off }])); }

test('the sender goes by it: the same with real queues, while lines come all the time, and at the end each target gets what is new', async () => {
  let posts = 0;
  const run = async (seed: number) => {
    const w = world(seed), dir = mkdtempSync(join(tmpdir(), 'exportorder-')), wrong: unknown[] = [], got = new Set<string>();
    let now = Date.now(), n = 0;
    const x = new LogExport({ dir: join(dir, 'export'), stateDir: dir, box: 'b', now: () => now, queue: { free: async () => 1e12 }, post: async (url, init) => {
      const [id, version] = new URL(url).pathname.slice(1).split('/') as [string, string];
      posts++;
      try { w.judge(id, version); } catch (e: any) { wrong.push(e.message); }
      for (const l of Buffer.from(Bun.gunzipSync(init.body as Uint8Array<ArrayBuffer>)).toString().trimEnd().split('\n')) got.add(`${id}/${version} ${JSON.parse(l).message}`);
      return new Response(null, { status: 200 });
    } });
    const print = async () => { x.take([{ org_id: 'org_a', app_id: 'app_1', ts: '2026-12-28T10:00:00.123Z', sandbox_id: 's', boot: 'b', pos: ++n, release: 1, source: 'app', level: 'info', line: `n${n}` }]); await x.tick(); await Bun.sleep(1); };
    const feed = (l: ReturnType<typeof list>) => x.feed({ ...l, targets: l.targets.map((y) => ({ ...y, org: 'org_a', app: null, format: 'jsonl' })), names: {}, ours: [] });
    /** As the process says how each does: from then on that it is off, what waited for it is lost. */
    const feeds = async (l: ReturnType<typeof list>) => {
      const was = x.states(), a = await feed(l);
      // At the moment it becomes so: while it is not changed it stays off, also if a list from before that comes once more.
      for (const s of a.states) if (s.status === 'off' && was.find((y) => y.target === s.target)?.status !== 'off') try { w.judgeOff(s.target, x['order'].targets.get(s.target)!.begun); } catch (e: any) { wrong.push(e.message); }
      return a;
    };
    const tell = (ticket: string, of: readonly Listed[]) => x.told({ ticket, targets: Object.fromEntries(of.map(({ id, version, change, off }) => [id, { version, change, off, to: { url: `https://x.test/${id}/${version}`, headers: {} } }])) });
    try {
      for (let i = 0; i < 40; i++) {
        const { list: l, ask, ms = 0 } = w.next();
        now += ms;
        if (l) { const a = await feeds(l); if (a.need.length) w.asked(a.ticket); }
        else if (ask) { for (const id of ask.read.keys()) w.given(id, ask); w.told(ask); tell(ask.ticket, [...ask.read.values()]); }
        await print();
      }
      now += 61_000;
      const l = w.comes(w.look());
      for (let i = 0; i < 2; i++) { const a = await feeds(l); for (const y of l.targets) w.given(y.id, { ticket: a.ticket, read: new Map([[y.id, y]]), step: 1e9 }); tell(a.ticket, l.targets); }
      await print();
      for (let i = 0; i < 100 && x.states().some((s) => s.waiting_bytes && l.targets.some((y) => y.id === s.target)); i++) await Bun.sleep(5);
      expect([seed, wrong, l.targets.filter((y) => !y.off && !got.has(`${y.id}/${y.version} n${n}`))]).toEqual([seed, [], []]);
    } finally { await x.stop(); rmSync(dir, { recursive: true, force: true }); }
  };
  for (let from = 1; from <= 400; from += 40) await Promise.all(Array.from({ length: 40 }, (_, i) => run(from + i)));
  expect(posts).toBeGreaterThan(1_000);
}, 60_000);
