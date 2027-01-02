// Run: bun test src/apps/places.test.ts
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { Places, SILENT_MS } from './places';

const later = (ms: number) => { setSystemTime(Date.now() + ms); };
afterEach(() => { setSystemTime(); });

test('a place is kept for as long as there are signs of life, and after that until somebody else wants it', () => {
  later(0); // the clock stands still from here
  const places = new Places(), [alive, silent] = places.take(2);
  expect(places.take(2)).toEqual([]);
  later(SILENT_MS - 1);
  expect([alive!.keep(), places.take(2)]).toEqual([true, []]);
  later(1);
  expect(silent!.keep()).toBe(true); // nobody wanted it
  later(SILENT_MS - 1);
  expect(alive!.keep()).toBe(true);
  later(1);
  const next = places.take(2);
  expect([next.length, alive!.keep(), silent!.keep()]).toEqual([1, true, false]);
  // It has nothing to give back any more.
  silent!.leave();
  expect(places.take(2)).toEqual([]);
  next[0]!.leave();
  expect([places.take(1).length, places.take(2).length]).toEqual([0, 1]);
});
