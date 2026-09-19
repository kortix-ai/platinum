import { describe, expect, test } from 'bun:test';
import {
  NOT_MEASURED,
  RungMismatchError,
  assertComparable,
  buildHeadToHead,
  deriveDelta,
  formatDerived,
  formatStat,
  pickMeasurement,
  type Measurement,
  type RunResult,
  type Rung,
} from './rungs.ts';
import { renderReport, summarizeCollect } from './generate.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

function stats(p99: number) {
  return { count: 1000, discarded_warmup: 200, p50_ms: p99 / 4, p95_ms: p99 / 2, p99_ms: p99, max_ms: p99 * 2 };
}

function run(
  id: string,
  close_implies: Rung,
  measurements: Measurement[],
  over: Partial<RunResult> = {},
): RunResult {
  return {
    schema: 'uvbench/run/v1',
    runid: 'uvbench-test',
    config: {
      id,
      label: id,
      close_implies,
      failure_domain: `${id}-domain`,
      failure_domain_verified: true,
    },
    workload: 'agent-docs',
    concurrency: 4,
    measurements,
    errors: { total: 0, rate: 0, timeouts: 0 },
    status: 'PASSED',
    ...over,
  };
}

describe('rung-mismatch refusal', () => {
  const local = run('local-xfs', 'D1', [{ rung: 'D1', op: 'write_1MiB', state: 'measured', stats: stats(3) }]);
  const s3 = run('juicefs-s3-writethrough', 'D3', [
    { rung: 'D1', op: 'write_1MiB', state: 'measured', stats: stats(40) },
    { rung: 'D3', op: 'write_1MiB', state: 'measured', stats: stats(120) },
  ]);

  test('refuses a head-to-head table across different close_implies rungs', () => {
    expect(() => assertComparable([local, s3], 'D1', 'write_1MiB')).toThrow(RungMismatchError);
    try {
      assertComparable([local, s3], 'D1', 'write_1MiB');
    } catch (e) {
      const err = e as RungMismatchError;
      expect(err.message).toContain('different durability rungs');
      expect(err.details.join(' ')).toContain('close_implies=D1');
      expect(err.details.join(' ')).toContain('close_implies=D3');
    }
  });

  test('buildHeadToHead returns the refusal instead of a table', () => {
    const res = buildHeadToHead([local, s3], 'D1', 'write_1MiB');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBeInstanceOf(RungMismatchError);
  });

  test('allows a table when close_implies matches and the rung is measured everywhere', () => {
    const a = run('a', 'D3', [{ rung: 'D3', op: 'write_1MiB', state: 'measured', stats: stats(100) }]);
    const b = run('b', 'D3', [{ rung: 'D3', op: 'write_1MiB', state: 'measured', stats: stats(150) }]);
    const res = buildHeadToHead([a, b], 'D3', 'write_1MiB');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.table.rows.map((r) => r.config)).toEqual(['a', 'b']);
      expect(res.table.close_implies).toBe('D3');
    }
  });

  test('refuses when close_implies matches but the rung is unavailable in one config', () => {
    const a = run('a', 'D1', [{ rung: 'D2', op: 'write_1MiB', state: 'measured', stats: stats(9) }]);
    const b = run('b', 'D1', [
      { rung: 'D2', op: 'write_1MiB', state: 'unavailable', reason: 'same-chassis' },
    ]);
    expect(() => assertComparable([a, b], 'D2', 'write_1MiB')).toThrow(/not measured in every configuration/);
    try {
      assertComparable([a, b], 'D2', 'write_1MiB');
    } catch (e) {
      expect((e as RungMismatchError).details.join(' ')).toContain('same-chassis');
    }
  });

  test('refuses a one-configuration table', () => {
    expect(() => assertComparable([local], 'D1', 'write_1MiB')).toThrow(RungMismatchError);
  });

  test('the refusal reaches the rendered report instead of a table', () => {
    const md = renderReport([local, s3], [], 'uvbench-test');
    expect(md).toContain('REFUSED');
    expect(md).toContain('different durability rungs');
    // and no D1 comparison table was emitted for the mismatched pair
    expect(md).not.toContain('all configs acknowledge at `D1`');
  });
});

describe('NOT MEASURED propagation', () => {
  const r = run('x', 'D1', [
    { rung: 'D0', op: 'write_1MiB', state: 'measured', stats: stats(1) },
    { rung: 'D2', op: 'write_1MiB', state: 'unavailable', reason: 'single node' },
  ]);

  test('an absent measurement is not_measured, never zero', () => {
    const m = pickMeasurement(r, 'D3', 'write_1MiB');
    expect(m.state).toBe('not_measured');
    expect(formatStat(m, 'p99_ms')).toBe(NOT_MEASURED);
    expect(formatStat(m, 'p99_ms')).not.toBe('0');
  });

  test('an unavailable rung prints its reason, not a number', () => {
    const m = pickMeasurement(r, 'D2', 'write_1MiB');
    expect(formatStat(m, 'p50_ms')).toBe('UNAVAILABLE (single node)');
  });

  test('a derived value with an unmeasured input stays unmeasured', () => {
    const d = deriveDelta(pickMeasurement(r, 'D1', 'write_1MiB'), pickMeasurement(r, 'D3', 'write_1MiB'), 'p99_ms');
    expect(d.state).toBe('not_measured');
    expect(formatDerived(d)).toBe(NOT_MEASURED);
  });

  test('a derived value with an unavailable input stays unavailable', () => {
    const d = deriveDelta(pickMeasurement(r, 'D0', 'write_1MiB'), pickMeasurement(r, 'D2', 'write_1MiB'), 'p99_ms');
    expect(d.state).toBe('unavailable');
    expect(formatDerived(d)).toContain('single node');
  });

  test('a derived value with both inputs measured computes the gap', () => {
    const a: Measurement = { rung: 'D1', op: 'w', state: 'measured', stats: stats(10) };
    const b: Measurement = { rung: 'D3', op: 'w', state: 'measured', stats: stats(50) };
    const d = deriveDelta(a, b, 'p99_ms');
    expect(d.state).toBe('measured');
    expect(d.value).toBe(40);
  });

  test('a number is never carried over from another configuration', () => {
    const measured = run('has-d3', 'D3', [{ rung: 'D3', op: 'write_1MiB', state: 'measured', stats: stats(77) }]);
    const missing = run('no-d3', 'D3', [{ rung: 'D1', op: 'write_1MiB', state: 'measured', stats: stats(5) }]);
    const md = renderReport([measured, missing], [], 'uvbench-test');
    // the D3 row for the config that lacks it must read NOT MEASURED
    const noD3Section = md.slice(md.indexOf('### `no-d3`'));
    const d3Line = noD3Section.split('\n').find((l) => l.startsWith('| D3 |'));
    expect(d3Line).toBeDefined();
    expect(d3Line).toContain(NOT_MEASURED);
    expect(d3Line).not.toContain('77');
  });

  test('missing correctness, recovery and fio sections print NOT MEASURED', () => {
    const md = renderReport([r], [], 'uvbench-test');
    expect(md).toContain(`**Correctness during load**: ${NOT_MEASURED}`);
    expect(md).toContain(`**Recovery / failover**: ${NOT_MEASURED}`);
    expect(md).toContain(`No fio profiles were run: ${NOT_MEASURED}`);
  });
});

describe('report hygiene', () => {
  test('an unverified failure domain is labelled in every table row', () => {
    const a = run('carson-vfs', 'D1', [{ rung: 'D1', op: 'w', state: 'measured', stats: stats(2) }]);
    a.config.failure_domain = 'UNVERIFIED';
    a.config.failure_domain_verified = false;
    const b = run('kalam-xfs', 'D1', [{ rung: 'D1', op: 'w', state: 'measured', stats: stats(3) }]);
    const res = buildHeadToHead([a, b], 'D1', 'w');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.table.rows[0].failure_domain).toContain('failure-domain: UNVERIFIED');
  });

  test('skipped cases are listed explicitly and never folded into a clean sweep', () => {
    const ok = run('a', 'D1', [{ rung: 'D1', op: 'w', state: 'measured', stats: stats(1) }]);
    const skipped = run('b', 'D1', [], { status: 'SKIPPED', skip_reason: 'host disabled: serving another rig' });
    const md = renderReport([ok, skipped], [], 'uvbench-test');
    expect(md).toContain('- SKIPPED: 1');
    expect(md).toContain('host disabled: serving another rig');
    expect(md).toContain('A skipped case is not a passing case');
  });

  test('fio results are fenced off as not comparable', () => {
    const md = renderReport([], [
      { schema: 'uvbench/fio/v1', host: 'kalam', profile: '4k-randwrite-fsync', fsync: true, iops: 12000, bw_mib_s: 46, lat_p50_us: 70, lat_p99_us: 210 },
    ], 'uvbench-test');
    expect(md).toContain('NOT comparable');
    expect(md).toContain('not comparable to any end-to-end result');
  });
});

describe('resource sampling summary', () => {
  const dir = join(tmpdir(), `uvbench-collect-${Date.now()}`);

  test('an unobserved field stays null and prints NOT MEASURED', () => {
    mkdirSync(dir, { recursive: true });
    // staging_bytes is null here: the host exposes no sync backlog. It must not become 0.
    writeFileSync(
      join(dir, 'collect-kalam.ndjson'),
      [
        JSON.stringify({ state: 'measured', load1: 3.5, dirty_kb: 2048, staging_bytes: null, filesystems: { '/': { free_pct: 62 }, '/mnt/bench-local': { free_pct: 88 } }, abort: null }),
        JSON.stringify({ state: 'measured', load1: 9.1, dirty_kb: 8192, staging_bytes: null, filesystems: { '/': { free_pct: 41 }, '/mnt/bench-local': { free_pct: 12 } }, abort: ['root free 41% < 15%'] }),
        JSON.stringify({ state: 'not_measured', reason: 'host unreachable' }),
      ].join('\n'),
    );
    const [s] = summarizeCollect(dir);
    expect(s.host).toBe('kalam');
    expect(s.samples).toBe(2); // the unreachable sample is not counted as an observation
    expect(s.peak_load1).toBe(9.1);
    expect(s.min_root_free_pct).toBe(41);
    expect(s.min_bench_free_pct).toBe(12);
    expect(s.peak_dirty_mib).toBe(8);
    expect(s.peak_staging_bytes).toBeNull();
    expect(s.abort_events).toBe(1);

    const md = renderReport([], [], 'uvbench-test', [s]);
    expect(md).toContain('| kalam | 2 | 9.1 | 41 | 12 | 8 | NOT MEASURED | 1 |');
    expect(md).toContain(`S3 request counts and cost drivers: ${NOT_MEASURED}`);
  });

  test('no samples at all prints NOT MEASURED rather than an empty table', () => {
    const md = renderReport([], [], 'uvbench-test', []);
    expect(md).toContain(`No host samples were collected: ${NOT_MEASURED}`);
  });
});
