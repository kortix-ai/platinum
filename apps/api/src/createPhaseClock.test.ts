import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPhaseClock } from './createPhaseClock';

test('each mark is charged the time since the previous one; repeats are summed with their count', () => {
  let t = 1000;
  const clock = createPhaseClock(() => t);
  t += 12; clock.mark('pre');
  t += 30; clock.mark('slot_begin');
  t += 100; clock.mark('schedule');
  t += 15; clock.mark('slot_begin'); // a retried transaction
  t += 40; clock.mark('commit');
  expect(clock.line()).toBe('total=197 pre=12 slot_begin=45x2 schedule=100 commit=40');
});

test('a clock with no marks reports zero', () => {
  expect(createPhaseClock(() => 5).line()).toBe('total=0');
});

// prepareMounts times each mount on its own clock (they run at once) and hands
// the slowest one's steps over; the next mark gets only what is left.
test('charged steps are carved out of the next mark, so the parts still add up', () => {
  let t = 0;
  const clock = createPhaseClock(() => t);
  t += 10; clock.mark('pm_tplcaps');
  t += 300;
  clock.charge('pm_resolve', 20);
  clock.charge('pm_subimage', 250);
  clock.mark('p_mounts');
  expect(clock.line()).toBe('total=310 pm_tplcaps=10 pm_resolve=20 pm_subimage=250 p_mounts=30');
  // Never more than has passed: a charge cannot push the parts past the total.
  t += 5; clock.charge('pm_dir', 50); clock.mark('pre');
  expect(clock.line()).toBe('total=315 pm_tplcaps=10 pm_resolve=20 pm_subimage=250 p_mounts=30 pm_dir=5 pre=0');
  expect(clock.phases().map(([n]) => n)).toEqual(['pm_tplcaps', 'pm_resolve', 'pm_subimage', 'p_mounts', 'pm_dir', 'pre']);
});

// The line is only worth having if the marks sit where their names say. The
// create handler is ~1,800 lines; pin the order, and that the line is logged
// before maybeWait, so a caller's `wait` never inflates it.
test('the create handler marks its phases in order and logs before it waits', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  // The create, however it is wrapped (a caller may put a wrapper around the handler).
  const start = src.indexOf("\n  .post('/', ");
  const end = src.indexOf("const finalState = await maybeWait(c, sbxId, 'provisioning'", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const handler = src.slice(start, end);
  const at = (needle: string) => {
    const i = handler.indexOf(needle);
    expect(i).toBeGreaterThan(-1);
    return i;
  };
  const order = [
    'const timing = createPhaseClock();',
    // pre, split by what it waits on (Kortix creates: pre p50 715 ms against 49 ms for the CI-runner org)
    "timing.mark('p_request');",
    "timing.mark('p_body');",
    "timing.mark('p_template');",
    "timing.mark('p_volhome');",
    "timing.mark('p_residency');",
    "timing.mark('p_credit');",
    // a create of a granted org taken from its sandbox warm pool (sandboxPool.ts) logs and answers here
    "timing.mark('pool_claim');",
    // p_mounts, split by step (Kortix: p_mounts p50 316-393 ms, 39% of its create time, 2026-10-29)
    "timing.mark('pm_tplcaps');",
    "timing.mark('p_mounts');",
    "timing.mark('pre');",
    // the wait for a spawn slot, then the wait for a pool connection (BEGIN)
    "timing.mark('slot_wait');",
    "timing.mark('slot_begin');",
    "timing.mark('lock');",
    "timing.mark('schedule');",
    // writes, split the same way (Kortix: writes p50 631 ms against 169 ms)
    "timing.mark('w_rows');",
    "timing.mark('w_secrets');",
    "timing.mark('w_idem_snap');",
    "timing.mark('w_mount_rows');",
    "timing.mark('w_single_writer');",
    "timing.mark('w_mounts');",
    "timing.mark('w_policy');",
    "timing.mark('writes');",
    "timing.mark('commit');",
    "timing.mark('post');",
    'console.log(`[create-timing] ',
  ].map(at);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

// The same for POST /:id/start. Its line is logged AFTER the wait on purpose:
// the wait is the host's resume plus the completion handler, and the parts
// around it (before the enqueue, after the wake) are what the line is for.
test('the start handler marks its phases in order around its wait', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  // Named (startRouteHandler): POST /:id/resume calls it for flags.resume_via_start.
  const start = src.indexOf("  .post('/:id/start', startClaimGuard(startRouteHandler = async (c) => {");
  const end = src.indexOf("  .post('/:id/resize', async (c) => {", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const route = src.slice(start, end);
  const helperAt = route.indexOf('const finishStart = async (hostId: string) => {');
  const helperEnd = route.indexOf('const terminal = is(db, PgDatabase)', helperAt);
  expect(helperAt).toBeGreaterThan(-1);
  expect(helperEnd).toBeGreaterThan(helperAt);
  // The successful handoff tail is now a helper shared with atomic booking.
  // Read it at its call site, not its declaration, to pin execution order.
  const helper = route.slice(helperAt, helperEnd);
  const handler = route.slice(0, helperAt) + route.slice(helperEnd) + helper;
  expect(route).toContain('if (queued) return finishStart(sbx.hostId)');
  expect(route).toContain('wakeHost(sbx.hostId!);\n      return finishStart(sbx.hostId!);');
  expect(route).toContain('return finishStart(fresh!.hostId!);');
  const at = (needle: string) => {
    const i = handler.indexOf(needle);
    expect(i).toBeGreaterThan(-1);
    return i;
  };
  const order = [
    'const timing = createPhaseClock();',
    "timing.mark('load');",
    "timing.mark('credit');",
    "timing.mark('claim');",
    "timing.mark('settle');",
    "timing.mark('reads');",
    "timing.mark('src_host');",
    "timing.mark('ip_neighbour');",
    "timing.mark('fresh');",
    "timing.mark('owned');",
    "timing.mark('enqueue');",
    "const audited = audit(auth, asResume ? 'sandbox.resume' : 'sandbox.start', id, c);",
    "const finalState = await maybeWait(c, id, 'starting'",
    "timing.mark('wait');",
    'await audited;',
    "timing.mark('audit');",
    "timing.mark('restore_fields');",
    'console.log(`[start-timing] ',
  ].map(at);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

// p_mounts holds only what prepareMounts leaves (template caps, placement
// affinity) when the handler hands it the clock. prepareMounts prepares every
// mount at once, each on its own clock with a pm_ name per step, and charges
// the slowest mount's steps to the create clock.
test('prepareMounts charges its steps in order, on the create clock', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  expect(src).toContain('charge: (phase, ms) => timing.charge(phase, ms)');
  const mounts = readFileSync(join(import.meta.dir, 'vol/mounts.ts'), 'utf8');
  const prep = mounts.slice(mounts.indexOf('export async function prepareMountSet('));
  expect(prep.slice(0, prep.indexOf('\n}\n'))).toContain('opts.charge(name, ms)');
  const start = mounts.indexOf('async function prepareOne(');
  expect(start).toBeGreaterThan(-1);
  const body = mounts.slice(start, mounts.indexOf('\n}\n', start));
  const order = ["mark('pm_resolve')", "mark('pm_pinned')", "mark('pm_departing')", "mark('pm_checks')",
    "mark('pm_dir')", "mark('pm_head')", "mark('pm_subimage')"].map((m) => {
    const i = body.indexOf(m);
    expect(i).toBeGreaterThan(-1);
    return i;
  });
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});

describe('note: overlapping work shown, never summed', () => {
  test('notes print after the phases as name~=ms and leave the phase sum equal to the total', () => {
    let t = 0;
    const c = createPhaseClock(() => t);
    t = 10; c.note('admit', 8); c.note('resv', 10);
    c.mark('reserve');
    t = 25; c.mark('commit');
    c.note('bad', Number.NaN); c.note('neg', -1);
    expect(c.line()).toBe('total=25 reserve=10 commit=15 admit~=8 resv~=10');
    expect(c.phases().reduce((n, [, ms]) => n + ms, 0)).toBe(25);
  });
});
