// Boundary tests for the status SLI mappers — the property that makes the page
// trustworthy: it must go yellow/red when actually broken, at the right
// thresholds. Pure functions, no DB. Run: `bun test src/status.test.ts`.
import { test, expect } from 'bun:test';
import { capacityStatus, provisioningStatus, apiLatencyStatus, sampleFindings, API_SLOW_MS, overall, buildPerformance, bucketLabel, fmtSecs, fmtRatio, renderStatusHtml, barsAsOf, settledFleet, COMPUTE_RECHECK_MS, type Level } from './status';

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
  const volumes = { from: iso(100), bucket_hours: 3, metrics: [metric('create', 'Create', 0.21), metric('fork', 'Fork', null)], dedup_ratio: 6.4 };
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null, volumes });
  expect(html).toContain('Volumes · last 7 days');
  expect(html).toContain('<b>210ms</b><small> median</small>');
  expect(html).toContain('<b>—</b><small> median</small>');
  expect(html).toMatch(/<span class=n title="[^"]*forks[^"]*">Dedupe<\/span><span class=u title="[^"]*"><b>6\.4×<\/b><small> files ÷ unique<\/small>/i);
  expect(html.match(/<small> files ÷ /g)).toHaveLength(1);
  expect(renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null, volumes: null })).not.toContain('Volumes');
});

// Prod 2026-11-18 00:01: every component's today bar served grey ("no data") through
// a night with every sample operational: the 10-minute uptime cache reloaded after
// midnight, before the new day's first sample was stored.
const day = (date: string, status = 'operational') => ({ date, status, downtime_min: 0, uptime_pct: status === 'no_data' ? null : 100 });
test('barsAsOf: today with no stored sample yet takes the live reading, not no_data', () => {
  const bars = barsAsOf([day('2026-11-16'), day('2026-11-17'), day('2026-11-18', 'no_data')], '2026-11-18', 'operational');
  expect(bars.map((d) => d.status)).toEqual(['operational', 'operational', 'operational']);
  expect(bars[2]).toEqual({ date: '2026-11-18', status: 'operational', downtime_min: 0, uptime_pct: 100 });
  // honest both ways: a live outage today is shown, weighted as a stored sample is
  expect(barsAsOf([day('2026-11-18', 'no_data')], '2026-11-18', 'major_outage')[0]).toMatchObject({ status: 'major_outage', uptime_pct: 0 });
  expect(barsAsOf([day('2026-11-18', 'no_data')], '2026-11-18', 'partial_outage')[0]).toMatchObject({ status: 'partial_outage', uptime_pct: 70 });
});
test('barsAsOf: a cache built before midnight rolls today in and the oldest day off', () => {
  const bars = barsAsOf([day('2026-11-15'), day('2026-11-16'), day('2026-11-17')], '2026-11-18', 'operational');
  expect(bars.map((d) => d.date)).toEqual(['2026-11-16', '2026-11-17', '2026-11-18']);
  expect(bars[2].status).toBe('operational');
  // a snapshot days old: the missing past days stay no_data (nothing invented), today is live
  const old = barsAsOf([day('2026-11-14'), day('2026-11-15'), day('2026-11-16')], '2026-11-18', 'degraded');
  expect(old.map((d) => `${d.date} ${d.status}`)).toEqual(['2026-11-16 operational', '2026-11-17 no_data', '2026-11-18 degraded']);
});
test('barsAsOf: stored days, past no_data days and an empty row are left alone', () => {
  const stored = [day('2026-11-16', 'no_data'), day('2026-11-17', 'degraded'), day('2026-11-18', 'partial_outage')];
  expect(barsAsOf(stored, '2026-11-18', 'operational')).toEqual(stored);
  expect(barsAsOf([], '2026-11-18', 'operational')).toEqual([]);
});

// The public API component is degraded only on sustained latency: 2026-11-12/13/14 each went yellow
// on one slow SELECT 1 that the next query did not repeat; 2026-11-10's 42-minute pool wait stays degraded.
test('apiLatencyStatus: fast probe → operational, no re-check needed', () => {
  expect(apiLatencyStatus(12, null).status).toBe('operational');
  expect(apiLatencyStatus(API_SLOW_MS, null).status).toBe('operational');
});
test('apiLatencyStatus: one slow probe that the re-check clears → operational', () => {
  expect(apiLatencyStatus(1800, 15).status).toBe('operational');
});
test('apiLatencyStatus: slow probe and slow re-check → degraded', () => {
  const r = apiLatencyStatus(1800, 1400);
  expect(r.status).toBe('degraded');
  expect(r.detail).toBe('elevated latency');
});
test('apiLatencyStatus: slow probe with no re-check → degraded', () => {
  expect(apiLatencyStatus(1800, null).status).toBe('degraded');
});

test('sampleFindings: nothing to report when every component is operational', () => {
  const comps = [{ key: 'api', name: 'API', status: 'operational' as Level, detail: 'operational' }];
  expect(sampleFindings(comps, { apiMs: 9 })).toEqual([]);
});
test('sampleFindings: names the missing hosts and the probe timings the public detail leaves out', () => {
  const comps = [
    { key: 'api', name: 'API', status: 'degraded' as Level, detail: 'elevated latency' },
    { key: 'compute', name: 'Compute', status: 'degraded' as Level, detail: 'some hosts affected' },
    { key: 'provisioning', name: 'Provisioning', status: 'operational' as Level, detail: 'operational' },
  ];
  const f = sampleFindings(comps, { apiMs: 1800, apiRecheckMs: 1400, notReady: [{ id: 'host_A', state: 'ready', heartbeatAgeS: 95 }] });
  expect(f.map((x) => x.key)).toEqual(['api', 'compute']);
  expect(f[0].line).toBe('api degraded: elevated latency (SELECT 1 1800 ms, re-check 1400 ms)');
  expect(f[1].line).toBe('compute degraded: some hosts affected (not ready: host_A ready hb 95s)');
});

// Prod 2026-11-18 18:14:58: the first sample of a fresh control plane read one host a heartbeat late
// ("ready hb 66s") during a colour swap and turned the public day yellow; the host was back within the minute.
const fleet = (known: number, ready: number, placeable = ready) => ({ known, ready, placeable });
test('settledFleet: a fully ready fleet is counted once, no wait', async () => {
  let n = 0, slept = 0;
  const r = await settledFleet(async () => { n++; return fleet(8, 8); }, COMPUTE_RECHECK_MS, async (ms) => { slept += ms; });
  expect([n, slept]).toEqual([1, 0]);
  expect(r).toEqual({ fleet: fleet(8, 8) });
});
test('settledFleet: a host a heartbeat late is counted again after the wait, and the re-count is the sample', async () => {
  const reads = [fleet(8, 7), fleet(8, 8)];
  let slept = 0;
  const r = await settledFleet(async () => reads.shift()!, COMPUTE_RECHECK_MS, async (ms) => { slept += ms; });
  expect(slept).toBe(COMPUTE_RECHECK_MS);
  expect(r.fleet).toEqual(fleet(8, 8));
  expect(r.first).toEqual(fleet(8, 7));
});
test('settledFleet: a host still not ready on the re-count stays not ready (a real outage is reported)', async () => {
  const reads = [fleet(8, 7), fleet(8, 7)];
  const r = await settledFleet(async () => reads.shift()!, COMPUTE_RECHECK_MS, async () => {});
  expect(r.fleet).toEqual(fleet(8, 7));
});
test('settledFleet: no re-check unless asked (the page path never waits)', async () => {
  let n = 0;
  const r = await settledFleet(async () => { n++; return fleet(8, 0); }, 0, async () => { throw new Error('slept'); });
  expect([n, r.fleet.ready]).toEqual([1, 0]);
});
