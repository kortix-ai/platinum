import { expect, test } from 'bun:test';
import { auditTotal } from './audit';

test('an exact count under the cap is the total', () => {
  expect(auditTotal({ counted: 7, cap: 10, offset: 0, rows: 5, hasMore: true })).toEqual({ total: 7, exact: true });
});

test('a count that hit the cap is reported as the cap, inexact', () => {
  expect(auditTotal({ counted: 11, cap: 10, offset: 0, rows: 5, hasMore: true })).toEqual({ total: 10, exact: false });
});

test('a page deeper than the cap reports the floor it proves', () => {
  expect(auditTotal({ counted: 11, cap: 10, offset: 50, rows: 5, hasMore: true })).toEqual({ total: 56, exact: false });
});

test('a count that ran past its deadline falls back to the floor, never fails the page', () => {
  expect(auditTotal({ counted: null, cap: 10, offset: 0, rows: 5, hasMore: true })).toEqual({ total: 6, exact: false });
  expect(auditTotal({ counted: null, cap: 10, offset: 0, rows: 0, hasMore: false })).toEqual({ total: 0, exact: false });
});
