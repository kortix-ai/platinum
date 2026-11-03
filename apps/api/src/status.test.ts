// Boundary tests for the status SLI mappers — the property that makes the page
// trustworthy: it must go yellow/red when actually broken, at the right
// thresholds. Pure functions, no DB. Run: `bun test src/status.test.ts`.
import { test, expect, setSystemTime } from 'bun:test';
import { capacityStatus, provisioningStatus, overall, buildPerformance, bucketLabel, fmtSecs, fmtRatio, renderStatusHtml, makeStatus, StatusNotReady, type Level } from './status';

test('capacityStatus: 0 reachable → major outage', () => {
  expect(capacityStatus(2, 0, 0).status).toBe('major_outage');
});
test('capacityStatus: up but no capacity → partial outage', () => {
  expect(capacityStatus(2, 2, 0).status).toBe('partial_outage');
});
test('capacityStatus: some hosts missing → degraded', () => {
  expect(capacityStatus(2, 1, 1).status).toBe('degraded');
});
test('capacityStatus: all placeable → operational', () => {
  expect(capacityStatus(2, 2, 2).status).toBe('operational');
  expect(capacityStatus(1, 1, 1).status).toBe('operational');
});

test('provisioning: idle + capacity → operational (not false-green/red)', () => {
  expect(provisioningStatus(0, 0, true).status).toBe('operational');
});
test('provisioning: idle + NO capacity → major (can not place)', () => {
  expect(provisioningStatus(0, 0, false).status).toBe('major_outage');
});
test('provisioning: success-rate thresholds (0.95 / 0.80 / 0.50 edges)', () => {
  expect(provisioningStatus(100, 95, true).status).toBe('operational');    // ==0.95
  expect(provisioningStatus(100, 94, true).status).toBe('degraded');       // 0.94
  expect(provisioningStatus(100, 80, true).status).toBe('degraded');       // ==0.80
  expect(provisioningStatus(100, 79, true).status).toBe('partial_outage'); // 0.79
  expect(provisioningStatus(100, 50, true).status).toBe('partial_outage'); // ==0.50
  expect(provisioningStatus(100, 49, true).status).toBe('major_outage');   // 0.49
  expect(provisioningStatus(100, 0,  true).status).toBe('major_outage');   // all fail
});
test('provisioning: no placeable capacity + any failure → major regardless of rate', () => {
  expect(provisioningStatus(10, 9, false).status).toBe('major_outage');
});
test('provisioning: no placeable but all recent succeeded → operational (host just filled)', () => {
  expect(provisioningStatus(5, 5, false).status).toBe('operational');
});

test('overall = worst component', () => {
  const c = (status: Level) => ({ key: 'k', name: 'n', status, detail: '' });
  expect(overall([c('operational'), c('operational')])).toBe('operational');
  expect(overall([c('operational'), c('degraded')])).toBe('degraded');
  expect(overall([c('degraded'), c('partial_outage')])).toBe('partial_outage');
  expect(overall([c('partial_outage'), c('major_outage')])).toBe('major_outage');
});

// ── performance section ───────────────────────────────────────────────────
const B = 3 * 3600;
const row = (metric: string, bucket: number | null, median: number) => ({ metric, bucket, median });
const iso = (b: number) => new Date(b * B * 1000).toISOString();

test('buildPerformance: the bucket-less row is the 7-day median, series sorted, no counts', () => {
  const perf = buildPerformance([row('create', 102, 2.004), row('create', 100, 1.5), row('create', null, 1.849)], 100);
  const create = perf.metrics.find((m) => m.key === 'create')!;
  expect(perf.from).toBe(iso(100));
  expect(create.median_s).toBe(1.85);
  expect(create.series).toEqual([{ t: iso(100), median_s: 1.5 }, { t: iso(102), median_s: 2 }]);
  expect(JSON.stringify(perf)).not.toMatch(/"n"|count|p99/);
});

test('buildPerformance: a metric with no samples is null/empty, never 0', () => {
  const resume = buildPerformance([], 0).metrics.find((m) => m.key === 'resume')!;
  expect([resume.median_s, resume.series]).toEqual([null, []]);
  expect(buildPerformance([], 0).metrics.map((m) => m.key)).toEqual(['create', 'create_volume', 'resume', 'resume_volume', 'stop']);
});

test('bucketLabel: date and the 3 h span in UTC, wrapping midnight', () => {
  expect(bucketLabel('2026-10-03T15:00:00.000Z', 3)).toBe('Oct 3, 15:00–18:00 UTC');
  expect(bucketLabel('2026-10-03T21:00:00.000Z', 3)).toBe('Oct 3, 21:00–00:00 UTC');
});

test('fmtSecs', () => {
  expect(fmtSecs(null)).toBe('—');
  expect(fmtSecs(0.042)).toBe('42ms');
  expect(fmtSecs(1.849)).toBe('1.8s');
  expect(fmtSecs(32.2)).toBe('32s');
  expect(fmtSecs(414)).toBe('6.9m');
});

test('renderStatusHtml: one unbroken line per metric even across quiet buckets; under 2 points no graph', () => {
  const performance = buildPerformance([
    row('create', 100, 1), row('create', 101, 2), row('create', 140, 3), row('create', null, 2),
    row('stop', 120, 1.5), row('stop', null, 1.5),
  ], 100);
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance });
  expect(html).toContain('Performance · last 7 days');
  expect(html.match(/<svg class="g"/g)?.length).toBe(1);             // create only: stop has one point, resume none
  const line = html.match(/<path d="(M[^"]*)" fill="none"/)![1];
  expect(line.match(/M/g)?.length).toBe(1);                        // the 101 → 140 quiet stretch is not a break
  expect(line.split('L').length).toBe(3);
  // An unquoted attribute value swallows a following "/" and leaves the element open.
  expect(html).not.toMatch(/=[^"\s>]+\/>/);
  // hover: one strip per point, each carrying its bucket's readout; the spacer
  // plus the strips reach exactly the last strip's right edge, never past 100%
  expect([...html.matchAll(/<em><b>([^<]*)<\/b><small> ([^<]*)<\/small><\/em>/g)].map((r) => `${r[1]} ${r[2]}`)).toEqual(
    [[100, '1.0s'], [101, '2.0s'], [140, '3.0s']].map(([b, v]) => `${v} ${bucketLabel(iso(b as number), 3)}`));
  const bases = [...html.matchAll(/flex-basis:([\d.]+)%/g)].map((r) => Number(r[1]));
  expect(bases).toHaveLength(4);
  const total = bases.reduce((a, b) => a + b, 0);
  expect(total).toBeGreaterThan(70);
  expect(total).toBeLessThanOrEqual(100.01);
  expect(html).not.toContain('<title>Jan');                       // no native tooltips left
  expect(html).toContain('<b>2.0s</b><small> median</small>');
  expect(html).toContain('<b>1.5s</b><small> median</small>');
  expect(html).toContain('<b>—</b><small> median</small>');
});

test('renderStatusHtml: footer is one line; no performance → no section', () => {
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null });
  expect(html).not.toContain('Performance · last 7 days');
  expect(html).toContain('All systems operational');
  expect(html).toMatch(/<footer>Updated <code>now<\/code> · <code>\/status.json<\/code><\/footer>/);
});

test('fmtRatio: any value is shown, small ones with two decimals', () => {
  expect(fmtRatio(null)).toBe('—');
  expect(fmtRatio(0.39)).toBe('0.39×');
  expect(fmtRatio(3.63)).toBe('3.6×');
  expect(fmtRatio(20.9)).toBe('20.9×');
});

test('renderStatusHtml: volumes section shows create, fork and the dedup ratio; none → no section', () => {
  const metric = (key: string, name: string, median_s: number | null) => ({ key, name, median_s, series: [] });
  const volumes = { from: iso(100), bucket_hours: 3, metrics: [metric('create', 'Create', 0.21), metric('fork', 'Fork', null)], dedup_ratio: 0.39 };
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null, volumes });
  expect(html).toContain('Volumes · last 7 days');
  expect(html).toContain('<b>210ms</b><small> median</small>');
  expect(html).toContain('<b>—</b><small> median</small>');
  expect(html).toContain('<span class=n>Dedup ratio</span><span class=u><b>0.39×</b><small> files ÷ stored, now</small>');
  expect(renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null, volumes: null })).not.toContain('Volumes');
});

// ── serving: the page answers from cache however slow the queries are ───────
const never = () => new Promise<never>(() => {});
const liveData = { overall: 'operational' as Level, components: [{ key: 'api', name: 'Control plane API', status: 'operational', detail: 'operational', uptime_pct: 100, days: [] }] };
const timed = async <T>(f: () => Promise<T>) => { const t0 = performance.now(); const r = await f(); return { r, ms: performance.now() - t0 }; };

test('status: a slow refresh never holds the page; stale data is served with the performance section', async () => {
  let slow = false;
  const perf = buildPerformance([row('create', 100, 1), row('create', null, 1)], 100);
  const s = makeStatus({
    live: () => (slow ? never() : Promise.resolve(liveData)),
    performance: () => (slow ? never() : Promise.resolve(perf)),
    volumes: () => (slow ? never() : Promise.resolve({ ...perf, dedup_ratio: null })),
  }, 200);
  const first = await s.get();
  slow = true;
  try {
    setSystemTime(new Date(Date.now() + 30_000));      // live stale, refresh hangs: answered at once
    const a = await timed(() => s.get());
    expect(a.ms).toBeLessThan(50);
    expect(a.r.updated_at).toBe(first.updated_at);
    expect(renderStatusHtml(a.r)).toContain('Performance · last 7 days');
    setSystemTime(new Date(Date.now() + 40_000));      // older than a minute: a bounded wait, then the same page
    const b = await timed(() => s.get());
    expect(b.ms).toBeLessThan(400);
    expect(renderStatusHtml(b.r)).toContain('<b>1.0s</b><small> median</small>');
  } finally { setSystemTime(); }
});

test('status: a cold process answers within the bound, then serves what lands', async () => {
  let land!: () => void;
  const gate = new Promise<void>((r) => { land = r; });
  const perf = buildPerformance([], 0);
  const s = makeStatus({
    live: () => gate.then(() => liveData), performance: () => gate.then(() => perf), volumes: () => gate.then(() => ({ ...perf, dedup_ratio: null })),
  }, 200);
  const t0 = performance.now();
  await expect(s.get()).rejects.toBeInstanceOf(StatusNotReady);
  expect(performance.now() - t0).toBeLessThan(400);
  land();
  await Bun.sleep(0);
  expect(renderStatusHtml(await s.get())).toContain('Performance · last 7 days');
});

test('status: a failing refresh does not keep a stale page up past a minute', async () => {
  let fail = false;
  const perf = buildPerformance([], 0);
  const s = makeStatus({
    live: () => (fail ? Promise.reject(new Error('db down')) : Promise.resolve(liveData)),
    performance: () => Promise.resolve(perf), volumes: () => Promise.resolve({ ...perf, dedup_ratio: null }),
  }, 200);
  await s.get();
  fail = true;
  try {
    setSystemTime(new Date(Date.now() + 20_000));
    expect((await s.get()).overall).toBe('operational');  // refresh fails in the background; still fresh enough
    await Bun.sleep(0);
    setSystemTime(new Date(Date.now() + 45_000));
    await expect(s.get()).rejects.toThrow('db down');
  } finally { setSystemTime(); }
});
