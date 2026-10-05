// Boundary tests for the status SLI mappers — the property that makes the page
// trustworthy: it must go yellow/red when actually broken, at the right
// thresholds. Pure functions, no DB. Run: `bun test src/status.test.ts`.
import { test, expect } from 'bun:test';
import { capacityStatus, provisioningStatus, overall, buildPerformance, fmtSecs, renderStatusHtml, type Level } from './status';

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
const row = (metric: string, bucket: number | null, p: number[], p24: number[] | null = null) => ({ metric, bucket, p, p24 });

test('buildPerformance: 24h headline from the bucket-less row, series sorted, no counts', () => {
  const perf = buildPerformance([
    row('create', 102, [2.004, 6.5]), row('create', 100, [1.5, 4]), row('create', null, [9, 9], [1.849, 4.655]),
  ], 100);
  const create = perf.metrics.find((m) => m.key === 'create')!;
  expect(perf.from).toBe(new Date(100 * B * 1000).toISOString());
  expect([create.p50_s, create.p99_s]).toEqual([1.85, 4.66]);
  expect(create.series.map((p) => p.t)).toEqual([100, 102].map((b) => new Date(b * B * 1000).toISOString()));
  expect(create.series[1]).toEqual({ t: new Date(102 * B * 1000).toISOString(), p50_s: 2, p99_s: 6.5 });
  expect(JSON.stringify(perf)).not.toMatch(/"n"|count/);
});

test('buildPerformance: a metric with nothing in 24h or 7d is null/empty, never 0', () => {
  const resume = buildPerformance([row('resume', null, [1, 2], null)], 0).metrics.find((m) => m.key === 'resume')!;
  expect([resume.p50_s, resume.p99_s, resume.series]).toEqual([null, null, []]);
  expect(buildPerformance([], 0).metrics.map((m) => m.key)).toEqual(['create', 'resume', 'stop']);
});

test('fmtSecs', () => {
  expect(fmtSecs(null)).toBe('—');
  expect(fmtSecs(0.042)).toBe('42ms');
  expect(fmtSecs(1.849)).toBe('1.8s');
  expect(fmtSecs(32.2)).toBe('32s');
  expect(fmtSecs(414)).toBe('6.9m');
});

test('renderStatusHtml: performance renders one graph per metric, a gap breaks the line', () => {
  const performance = buildPerformance([
    row('create', 100, [1, 2]), row('create', 101, [1, 3]), row('create', 105, [2, 4]), row('create', null, [0, 0], [1, 3]),
  ], 100);
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance });
  expect(html).toContain('Performance · last 7 days');
  expect(html.match(/<svg class=g/g)?.length).toBe(1); // create only; resume/stop have no data
  expect(html.match(/no data in the last 7 days/g)?.length).toBe(2);
  const line = html.match(/stroke="#e4e4e7"[^>]*/)![0];
  const d = html.match(/<path d="([^"]*)" fill=none/)![1];
  expect(d.match(/M/g)?.length).toBe(2); // 100-101 is one run, 105 is another
  expect(d.endsWith('h0')).toBe(true);   // a lone point still draws
  expect(line).toContain('vector-effect=non-scaling-stroke');
  expect(html).toContain('<b>p50 1.0s</b> · p99 3.0s');
});

test('renderStatusHtml: no performance → no section (the status part still renders)', () => {
  const html = renderStatusHtml({ updated_at: 'now', overall: 'operational', components: [], performance: null });
  expect(html).not.toContain('Performance · last 7 days');
  expect(html).toContain('All systems operational');
});
