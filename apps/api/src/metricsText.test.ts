// /metrics is one exposition text built from sections; a section whose last
// line had no newline ran into the next section's first line (#4654's block
// before the runners' text: `...files"} 0# HELP platinum_runner_...` on Dev,
// 2026-12-19), which failed the release gate's meta.metrics_admin_only.
import { test, expect } from 'bun:test';
import { joinMetricsText } from './metricsText';
import { deprecatedVolumeCallMetrics } from './vol/publicApi';

// A sample line ends with its value. Labels are not judged here (that is the
// label writer's own test); only that nothing follows the value.
const SAMPLE_ENDS_WITH_VALUE = /\s-?(?:[0-9.eE+-]+|NaN|\+Inf|-Inf)$/;

const RUNNERS = [
  '# HELP platinum_runner_job_queue_seconds Seconds from a job being queued to it starting.',
  '# TYPE platinum_runner_job_queue_seconds histogram',
  'platinum_runner_job_queue_seconds_count 0',
  '',
].join('\n');

test('every section starts on a line of its own', () => {
  expect(joinMetricsText('a 1\n', 'b 2', 'c 3\n')).toBe('a 1\nb 2\nc 3\n');
  expect(joinMetricsText('a 1', '', 'c 3')).toBe('a 1\nc 3\n');
  expect(joinMetricsText()).toBe('');
});

test('the deprecated-volume block never runs into the runners\' text', () => {
  const body = joinMetricsText('platinum_up 1\n', deprecatedVolumeCallMetrics(), RUNNERS);
  const lines = body.split('\n');
  for (const line of lines) {
    if (line === '' || line.startsWith('#')) continue;
    expect(line).toMatch(SAMPLE_ENDS_WITH_VALUE);
    expect(line).not.toContain('#');
  }
  expect(lines).toContain('# HELP platinum_runner_job_queue_seconds Seconds from a job being queued to it starting.');
});

test('the /metrics handler joins its sections with joinMetricsText', async () => {
  const src = await Bun.file(new URL('./server.ts', import.meta.url)).text();
  const start = src.indexOf("app.get('/metrics'");
  const end = src.indexOf('\napp.', start + 20);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const handler = src.slice(start, end);
  // The three sections go in as separate arguments: one string concatenated
  // before the join would glue them again.
  expect(handler).toMatch(/joinMetricsText\(\s*lines\.join\('\\n'\),\s*deprecatedVolumeCalls,\s*runnerText\s*\)/);
  // The concatenation that glued the runners' first line onto a sample.
  expect(handler).not.toMatch(/\.join\('\\n'\)\s*\+\s*runnerText/);
});
