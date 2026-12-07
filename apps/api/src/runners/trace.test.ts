// Runners: the start trace's pure parts: the guest's output, the clocks'
// offsets, the stage order and segments, and the one-line breakdown.
import { describe, expect, test } from 'bun:test';
import { assemble, boundedOffset, breakdownLine, GUEST_MARKS_MAX, GUEST_TRACE_BYTES, GUEST_TRACE_CMD, parseGuestTrace, rttOffset, traceIdOf } from './trace';

describe('start trace', () => {
  test('a job\'s trace id is its GitHub job id', () => {
    expect(traceIdOf(123)).toBe('job-123');
  });

  test('the guest\'s output: its clock, the kernel\'s boot, its PID 1 task and init\'s exec, run-job.sh\'s lines; junk is skipped', () => {
    const g = parseGuestTrace([
      'now 1800000010.500000', 'uptime 10.25 30.00', 'pid1 5 100', 'initexec 0.363702',
      'runjob.start 1800000005.000000', 'runner.listening 1800000009.250000', 'bad line', 'Evil 1800000000.0', 'cache_probe nope', '',
    ].join('\n'));
    expect(g.now).toBe(1800000010500);
    expect(g.boot).toBe(1800000010500 - 10250);
    // PID 1's start time is the kernel thread's creation, long before init's exec.
    expect(g.pid1).toBe(g.boot! + 50);
    expect(g.init).toBeCloseTo(g.boot! + 363.702, 3);
    expect(g.marks).toEqual([['runjob.start', 1800000005000], ['runner.listening', 1800000009250]]);
  });

  test('a template without the trace: the clock, no marks; no kernel line, no init', () => {
    const g = parseGuestTrace('now 1800000000.000000\nuptime 1.00 1.00\npid1  \ninitexec \n');
    expect(g.now).toBe(1800000000000);
    expect(g.pid1).toBeNull();
    expect(g.init).toBeNull();
    expect(g.marks).toEqual([]);
  });

  test('a job that writes /run/ci-trace itself: the first mark of each name, and at most GUEST_MARKS_MAX of them', () => {
    const lines = ['now 1800000010.000000', 'uptime 1.00 1.00', 'runjob.start 1800000005.000000', 'runjob.start 1700000000.000000'];
    for (let i = 0; i < 10_000; i++) lines.push(`junk${i} 1800000006.000000`);
    const g = parseGuestTrace(lines.join('\n'));
    expect(g.marks.length).toBe(GUEST_MARKS_MAX);
    expect(g.marks[0]).toEqual(['runjob.start', 1800000005000]);
    expect(g.marks.filter(([n]) => n === 'runjob.start').length).toBe(1);
  });

  test('the guest is asked for a bounded read of its trace file', () => {
    expect(GUEST_TRACE_CMD[2]).toContain(`head -c ${GUEST_TRACE_BYTES} /run/ci-trace`);
    expect(GUEST_TRACE_CMD[2]).not.toContain('cat /run/ci-trace');
  });

  test('a round trip\'s offset is from its midpoint, its error half the trip', () => {
    expect(rttOffset(1000, 1020, 2510)).toEqual({ offsetMs: -1500, errMs: 10 });
  });

  test('the host\'s offset: 0 inside its command\'s bounds, else the nearest bound', () => {
    // got it 5 ms after picked, done 10 ms before finished, on agreeing clocks
    expect(boundedOffset(100, 105, 500, 490).offsetMs).toBe(0);
    // host 50 ms behind: recv reads 55 for a command picked at 100
    expect(boundedOffset(100, 55, 500, 440).offsetMs).toBe(45);
    // host 50 ms ahead: done reads 540 for a command finished at 500
    expect(boundedOffset(100, 155, 500, 540).offsetMs).toBe(-40);
    // bounds that cross (a clock stepped mid-command): their midpoint
    expect(boundedOffset(100, 0, 500, 600).offsetMs).toBe(0);
  });

  test('spans are aligned by their clock\'s offset, ordered by stage, and segments join neighbours', () => {
    const at = (ms: number) => new Date(1_800_000_000_000 + ms);
    const rows = [
      { span: 'guest.runner.listening', at: at(9_500), source: 'guest', clock: 'guest:s', attrs: null },
      { span: 'github.queued', at: at(0), source: 'github', clock: 'github', attrs: null },
      { span: 'clock.guest:s', at: at(20_000), source: 'cp', clock: 'cp', attrs: { offset_ms: -1500 } },
      { span: 'webhook.received', at: at(800), source: 'cp', clock: 'cp', attrs: null },
      { span: 'host.launch', at: at(1_000), source: 'host', clock: 'host:h', attrs: null },
      { span: 'unknown.thing', at: at(5), source: 'cp', clock: 'cp', attrs: null },
    ] as any;
    const a = assemble('job-1', rows);
    expect(a.spans.map((s) => s.span)).toEqual(['github.queued', 'webhook.received', 'host.launch', 'guest.runner.listening', 'unknown.thing']);
    expect(a.spans.find((s) => s.span === 'guest.runner.listening')!.t_ms).toBe(8000);
    expect(a.clocks['guest:s']).toEqual({ offset_ms: -1500 });
    expect(a.segments).toEqual([
      { from: 'github.queued', to: 'webhook.received', ms: 800 },
      { from: 'webhook.received', to: 'host.launch', ms: 200 },
      { from: 'host.launch', to: 'guest.runner.listening', ms: 7000 },
    ]);
    expect(a.total_ms).toBe(8000);
    expect(breakdownLine(a)).toBe('total 8.00s | github.queued→webhook.received 800ms, webhook.received→host:launch 200ms, host:launch→guest:runner.listening 7.00s');
  });

  test('no spans: an empty trace', () => {
    const a = assemble('job-2', []);
    expect(a).toEqual({ clocks: {}, origin: null, spans: [], segments: [], total_ms: null });
  });
});
