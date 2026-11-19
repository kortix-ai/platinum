// db/egressMeter.ts: statement keys, windows, top-N, the key cap, the budget.
// The driver side (bytes attributed under pipelining) is egressMeter.int.test.ts.
import { describe, expect, test } from 'bun:test';
import {
  CONNECTION_KEY, EgressBudget, EgressMeter, egressMetricsLines, egressOption, egressMeter, egressTick, formatWindow,
  MB, mergeTop, normalizeStatement, OTHER_KEY, poolLabel, statementKey, TEXT_CHARS, type EgressWindow,
} from './egressMeter';

describe('statement keys', () => {
  test('values, placeholder numbers and whitespace do not make a new statement', () => {
    const k = (s: string) => statementKey(s).key;
    expect(k('select * from "t" where "id" = $1')).toBe(k('select *\n  from "t"\n where "id" = $7'));
    expect(k(`select * from t where id = 'abc' limit 10`)).toBe(k(`select * from t where id = 'it''s' limit 250`));
    expect(k('select * from t where x > 1.5e3')).toBe(k('select * from t where x > 42'));
  });

  test('IN lists and VALUES rows of any length are one statement', () => {
    const k = (s: string) => statementKey(s).key;
    expect(k('select * from "t" where "id" in ($1)')).toBe(k('select * from "t" where "id" in ($1, $2, $3, $4)'));
    expect(k('insert into "t" ("a", "b") values ($1, $2)'))
      .toBe(k('insert into "t" ("a", "b") values ($1, $2), ($3, $4), ($5, default)'));
    expect(k(`select * from t where id in ('a', 'b')`)).toBe(k(`select * from t where id in ('c')`));
    expect(normalizeStatement('select * from "t" where "id" in ($1, $2::text, $3)')).toBe('select * from "t" where "id" in (…)');
  });

  test('different statements stay different, identifiers with digits intact', () => {
    const k = (s: string) => statementKey(s).key;
    expect(k('select "a" from "t" where "id" = $1')).not.toBe(k('select "b" from "t" where "id" = $1'));
    expect(normalizeStatement('select t1.c2 from "tab_3" t1 where "x9" = $12 and y = 3')).toBe('select t1.c2 from "tab_3" t1 where "x9" = $ and y = ?');
  });

  test('two long statements that share their first 160 characters keep separate keys', () => {
    const cols = Array.from({ length: 40 }, (_, i) => `"sandboxes"."col_${String.fromCharCode(97 + (i % 26))}${i}"`).join(', ');
    const a = statementKey(`select ${cols} from "sandboxes" where "id" = $1`);
    const b = statementKey(`select ${cols} from "sandboxes" where "org_id" = $1`);
    expect(a.key).not.toBe(b.key);
    expect(a.key).toMatch(/^[0-9a-f]{16}$/);
  });

  test('the shown text counts a long column list and stops at TEXT_CHARS', () => {
    const cols = Array.from({ length: 24 }, (_, i) => `"sandboxes"."c${String.fromCharCode(97 + i)}"`).join(', ');
    expect(statementKey(`select ${cols} from "sandboxes" where "id" = $1`).text).toBe('select [24 cols] from "sandboxes" where "id" = $');
    const long = statementKey(`select x from t where ${Array.from({ length: 60 }, (_, i) => `c${String.fromCharCode(97 + (i % 26))} = $${i + 1}`).join(' and ')}`).text;
    expect(long.length).toBe(TEXT_CHARS);
    expect(long.endsWith('…')).toBe(true);
  });
});

/** A meter on a manual clock. */
function meterAt(opts: { maxKeys?: number; cacheChars?: number } = {}) {
  let t = 1_000_000;
  const m = new EgressMeter({ ...opts, now: () => t });
  return { m, advance: (ms: number) => { t += ms; } };
}

describe('EgressMeter windows', () => {
  test('a window sums bytes per statement and per pool, top first, and the next starts from zero', () => {
    const { m, advance } = meterAt();
    const req = m.hook('req');
    const ctl = m.hook('ctl');
    for (let i = 0; i < 10; i++) req('select * from "sandboxes" where "id" = $1', 1_000);
    req('select * from "hosts"', 50_000);
    req('select * from "hosts"', 50_000);
    ctl('select 1', 10);
    req(null, 300); // connection-level: startup, warm-up
    advance(300_000);
    const w = m.roll(10);
    expect(w.seconds).toBe(300);
    expect(w.bytes).toBe(10 * 1_000 + 100_000 + 10 + 300);
    expect(w.n).toBe(13); // statements answered; the connection's bytes are not a statement
    expect(w.statements).toBe(3);
    expect(w.top.map((s) => [s.pool, s.text, s.n, s.bytes])).toEqual([
      ['req', 'select * from "hosts"', 2, 100_000],
      ['req', 'select * from "sandboxes" where "id" = $', 10, 10_000],
      ['req', expect.stringContaining('no statement in flight'), 1, 300],
      ['ctl', 'select ?', 1, 10],
    ]);
    expect(w.top[2]!.key).toBe(CONNECTION_KEY);
    expect(w.pools).toEqual([
      { pool: 'req', bytes: 110_300, n: 12, cumBytes: 110_300 },
      { pool: 'ctl', bytes: 10, n: 1, cumBytes: 10 },
    ]);

    req('select * from "hosts"', 7);
    advance(60_000);
    const w2 = m.roll(10);
    expect(w2.bytes).toBe(7);
    expect(w2.top.map((s) => [s.text, s.bytes])).toEqual([['select * from "hosts"', 7]]);
    expect(w2.cumBytes).toBe(110_317);
    expect(m.totals()).toEqual([{ pool: 'req', bytes: 110_307, n: 13 }, { pool: 'ctl', bytes: 10, n: 1 }]);
  });

  test('top keeps only the N biggest', () => {
    const { m } = meterAt();
    const h = m.hook('req');
    for (let i = 1; i <= 30; i++) h(`select "c${String.fromCharCode(96 + (i % 26) + 1)}${'x'.repeat(i)}" from t`, i * 100);
    const w = m.roll(10);
    expect(w.top).toHaveLength(10);
    expect(w.top.map((s) => s.bytes)).toEqual([3000, 2900, 2800, 2700, 2600, 2500, 2400, 2300, 2200, 2100]);
    expect(w.statements).toBe(30);
  });

  test('distinct statements are capped: the overflow is (other), and an idle window frees slots', () => {
    const { m } = meterAt({ maxKeys: 4 });
    const h = m.hook('req');
    const stmt = (i: number) => `select "col_${String.fromCharCode(97 + i)}" from t`;
    for (let i = 0; i < 10; i++) h(stmt(i), 100);
    expect(m.stats().keys).toBe(4);
    const w = m.roll(20);
    expect(w.bytes).toBe(1_000);
    expect(w.top.find((s) => s.key === OTHER_KEY)).toMatchObject({ n: 6, bytes: 600 });

    // Only the first statement runs in the next window: the other three give
    // their slots back when it closes, and a new statement gets one.
    h(stmt(0), 1);
    m.roll(20);
    expect(m.stats().keys).toBe(1);
    h(stmt(9), 5);
    const w3 = m.roll(20);
    expect(w3.top.map((s) => s.key === OTHER_KEY)).toEqual([false]);
    expect(w3.top[0]!.text).toBe('select "col_j" from t');
  });

  test('statements with values inlined stay one key, and the raw-text cache stays bounded', () => {
    const { m } = meterAt({ cacheChars: 10_000 });
    const h = m.hook('req');
    for (let i = 0; i < 20_000; i++) h(`select * from "sandboxes" where "id" = 'sbx_${i.toString(36)}' and "n" > ${i}`, 10);
    expect(m.stats().keys).toBe(1);
    expect(m.stats().cachedChars).toBeLessThanOrEqual(10_000);
    const w = m.roll(10);
    expect(w.top).toHaveLength(1);
    expect(w.top[0]).toMatchObject({ n: 20_000, bytes: 200_000, text: `select * from "sandboxes" where "id" = ? and "n" > ?` });
  });

  test('zero or negative byte counts are ignored', () => {
    const { m } = meterAt();
    const h = m.hook('req');
    h('select 1', 0);
    h('select 1', -5);
    expect(m.roll(10)).toMatchObject({ bytes: 0, n: 0, statements: 0, top: [] });
  });
});

describe('log lines', () => {
  test('a header with totals and per-pool rates, then one line per top statement', () => {
    const { m, advance } = meterAt();
    m.hook('req')('select * from "hosts"', 157_000_000);
    m.hook('req')('select 1', 3_000_000);
    m.hook('ctl')('select * from "host_commands"', 40_000_000);
    advance(300_000);
    const w = m.roll(10);
    const lines = formatWindow(w, 10);
    expect(lines[0]).toBe('[db.egress] window=300s total=200.0MB rate=0.667MB/s n=3 stmts=3 req=0.533MB/s ctl=0.133MB/s cum=200.0MB');
    expect(lines[1]).toMatch(/^\[db\.egress\] top 1\/3: 78\.5% 157\.0MB 0\.523MB\/s n=1 avg=157\.0MB req #[0-9a-f]{8} select \* from "hosts"$/);
    expect(lines[2]).toMatch(/^\[db\.egress\] top 2\/3: 20\.0% 40\.0MB .* ctl #[0-9a-f]{8} select \* from "host_commands"$/);
    expect(lines).toHaveLength(4);
  });
});

/** A closed window of `seconds` carrying `bytes`, all from one statement. */
function win(endS: number, seconds: number, bytes: number, text = 'select * from "hosts"', pool = 'req'): EgressWindow {
  const s = statementKey(text);
  return {
    startMs: (endS - seconds) * 1000, endMs: endS * 1000, seconds, bytes, n: 1, statements: 1,
    pools: [{ pool, bytes, n: 1, cumBytes: bytes }], top: [{ pool, key: s.key, text: s.text, n: 1, bytes }], cumBytes: bytes,
  };
}

describe('EgressBudget', () => {
  const SPAN = 15 * 60_000;
  const budget = 2 * MB;

  test('judges only a covered span, alerts once over, again after the re-alert interval, and says when it is back under', () => {
    const b = new EgressBudget(SPAN, 6 * 3_600_000);
    expect(b.push(win(300, 300, 3 * MB * 300), budget)).toEqual({ kind: 'none', rateBps: null });
    expect(b.push(win(600, 300, 3 * MB * 300), budget)).toEqual({ kind: 'none', rateBps: null });
    const v = b.push(win(900, 300, 3 * MB * 300), budget);
    expect(v.kind).toBe('over');
    if (v.kind !== 'over') throw new Error('unreachable');
    expect(v.rateBps).toBe(3 * MB);
    expect(v.message).toContain('3.000MB/s');
    expect(v.message).toContain('budget 2.000MB/s');
    expect(v.message).toContain('limits.db_egress_budget_mbps');
    expect(v.message).toContain('$15.55/day');
    expect(v.message).toContain('select * from "hosts"');
    expect(v.top[0]).toMatchObject({ bytes: 3 * MB * 900, n: 3 });
    expect(b.rateBps).toBe(3 * MB);

    // Still over: quiet until the re-alert interval has passed.
    let t = 900;
    for (; t < 900 + 6 * 3600 - 300; t += 300) expect(b.push(win(t + 300, 300, 3 * MB * 300), budget).kind).toBe('none');
    expect(b.push(win(t + 300, 300, 3 * MB * 300), budget).kind).toBe('over');
    t += 300;

    // The rate is the span's, not the last window's: one quiet window does not end it.
    expect(b.push(win(t + 300, 300, 1.5 * MB * 300), budget).kind).toBe('none'); // (3+3+1.5)/3 = 2.5 MB/s, still over
    expect(b.rateBps).toBe(2.5 * MB);
    const r = b.push(win(t + 600, 300, 0), budget); // (3+1.5+0)/3 = 1.5 MB/s
    expect(r.kind).toBe('recovered');
    if (r.kind === 'recovered') expect(r.message).toBe('[db.egress] back under budget: 1.500MB/s over the last 15 min (budget 2.000MB/s, limits.db_egress_budget_mbps)');
    expect(b.push(win(t + 900, 300, 0), budget).kind).toBe('none');
    // Over again after recovering: alerts at once, no re-alert wait.
    expect(b.push(win(t + 1200, 300, 9 * MB * 300), budget).kind).toBe('over'); // (0+0+9)/3 = 3 MB/s
  });

  test('the rate is over the newest windows that cover the span, whatever their length', () => {
    const b = new EgressBudget(SPAN);
    b.push(win(600, 600, 100 * MB * 600), budget); // an old burst
    b.push(win(1500, 900, 1 * MB * 900), budget);  // one long window covers the span on its own
    expect(b.rateBps).toBe(1 * MB);
  });

  test('budget 0 never alerts, and turning it off while over is not a recovery', () => {
    const b = new EgressBudget(SPAN);
    for (let i = 1; i <= 6; i++) expect(b.push(win(i * 300, 300, 50 * MB * 300), 0).kind).toBe('none');
    expect(b.rateBps).toBe(50 * MB);
    expect(b.push(win(2100, 300, 50 * MB * 300), budget).kind).toBe('over');
    expect(b.push(win(2400, 300, 50 * MB * 300), 0).kind).toBe('none');
    expect(b.push(win(2700, 300, 50 * MB * 300), budget).kind).toBe('over'); // back on: alerts at once
  });

  test('the alert names the span\'s biggest statements, summed across windows', () => {
    const top = mergeTop([win(300, 300, 10, 'select a from t'), win(600, 300, 30, 'select b from t'), win(900, 300, 25, 'select a from t')]);
    expect(top.map((s) => [s.text, s.bytes, s.n])).toEqual([['select a from t', 35, 2], ['select b from t', 30, 1]]);
  });
});

describe('the process meter', () => {
  test('pool labels come from the application_name', () => {
    expect(poolLabel('platinum-cp-sweep-12345')).toBe('sweep');
    expect(poolLabel('platinum-cp-billing-1')).toBe('billing');
    expect(poolLabel('something-else')).toBe('something-else');
  });

  test('egressOption hands the driver a hook into the process meter; a tick logs the window and /metrics carries the totals', () => {
    const opt = egressOption('unit') as { egress?: (s: string | null, n: number) => void };
    expect(typeof opt.egress).toBe('function');
    egressTick('(reset)', { log: () => {} });
    opt.egress!('select "unit_probe" from t', 4_321);
    const lines: string[] = [];
    const w = egressTick('', { log: (l) => lines.push(l), alert: () => { throw new Error('no alert expected'); } });
    expect(w.bytes).toBe(4_321);
    expect(lines[0]).toMatch(/^\[db\.egress\] window=\d+s total=4\.3KB /);
    expect(lines[1]).toContain('unit #');
    expect(lines[1]).toContain('select "unit_probe" from t');
    const metrics = egressMetricsLines().join('\n');
    expect(metrics).toContain(`platinum_cp_db_egress_bytes_total{pool="unit"} ${egressMeter.totals().find((t) => t.pool === 'unit')!.bytes}`);
    expect(metrics).toContain('platinum_cp_db_egress_statements_total{pool="unit"} 1');
    expect(metrics).toMatch(/platinum_cp_db_egress_budget_bytes_per_second \d+/);
  });
});
