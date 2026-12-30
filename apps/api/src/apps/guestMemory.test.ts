import { expect, test } from 'bun:test';
import { guestMemory } from './guestMemory';

test('what a VM\'s kernel says of its memory, and nothing where it is not two whole numbers that go together', () => {
  const GIB = 2 ** 30;
  for (const [total, avail, want] of [
    [4 * GIB, GIB, { total: 4 * GIB, used: 3 * GIB }], [4 * GIB, 0, { total: 4 * GIB, used: 4 * GIB }], [4 * GIB, 4 * GIB, { total: 4 * GIB, used: 0 }],
    [4 * GIB, null, null], [4 * GIB, undefined, null], [4 * GIB, '0', null], [4 * GIB, 0.5, null], [4 * GIB, -1, null], [4 * GIB, 4 * GIB + 1, null], [4 * GIB, NaN, null], [4 * GIB, [], null], [4 * GIB, false, null],
    [null, 0, null], [0, 0, null], [-1, -1, null], ['4096', 1, null], [1e300, 1, null], [Infinity, 1, null], [true, 1, null],
  ] as const) expect([total, avail, guestMemory({ totalBytes: total, availBytes: avail })]).toEqual([total, avail, want]);
  for (const said of [null, undefined, 7, 'x', [], {}]) expect([said, guestMemory(said)]).toEqual([said, null]);
});
