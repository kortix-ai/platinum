import { expect, test } from 'bun:test';
import { doneTo, joined, type Range } from './ranges';

test('ranges add up in any order, and progress stops at the first gap', () => {
  const parts: Range[] = [[0, 10], [10, 20], [30, 40], [15, 25], [40, 41], [5, 5]];
  for (const order of [parts, [...parts].reverse(), [parts[2]!, parts[0]!, parts[4]!, parts[3]!, parts[1]!, parts[0]!]]) {
    const r = order.reduce<Range[]>((have, p) => joined(have, [p]), []);
    expect(r).toEqual([[0, 25], [30, 41]]);
    expect(doneTo(r)).toBe(25);
    expect(doneTo(joined(r, [[25, 30]]))).toBe(41);
  }
  // What was read first is not there yet: nothing is done, however much came after it.
  expect(doneTo([[10, 5000]])).toBe(0);
  expect(doneTo([])).toBe(0);
  // Of very many parts the first are kept: they are what progress goes by.
  const many = Array.from({ length: 500 }, (_, i): Range => [3 * i, 3 * i + 1]);
  expect(joined([], many)).toEqual(many.slice(0, 20));
});
