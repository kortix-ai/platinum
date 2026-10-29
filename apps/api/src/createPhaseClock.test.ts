import { expect, test } from 'bun:test';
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

// The line is only worth having if the marks sit where their names say. The
// create handler is ~1,800 lines; pin the order, and that the line is logged
// before maybeWait, so a caller's `wait` never inflates it.
test('the create handler marks its phases in order and logs before it waits', () => {
  const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
  const start = src.indexOf("  .post('/', async (c) => {");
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
    // pre, split by what it waits on (Kortix creates: pre p50 715 ms against 49 ms for VULCAN)
    "timing.mark('p_request');",
    "timing.mark('p_body');",
    "timing.mark('p_template');",
    "timing.mark('p_volhome');",
    "timing.mark('p_residency');",
    "timing.mark('p_credit');",
    "timing.mark('p_mounts');",
    "timing.mark('pre');",
    "timing.mark('slot_begin');",
    "timing.mark('lock');",
    "timing.mark('schedule');",
    // writes, split the same way (Kortix: writes p50 631 ms against 169 ms)
    "timing.mark('w_rows');",
    "timing.mark('w_secrets');",
    "timing.mark('w_idem_snap');",
    "timing.mark('w_mounts');",
    "timing.mark('w_policy');",
    "timing.mark('writes');",
    "timing.mark('commit');",
    "timing.mark('post');",
    'console.log(`[create-timing] ',
  ].map(at);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
});
