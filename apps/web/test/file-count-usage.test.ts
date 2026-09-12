import test from 'node:test';
import assert from 'node:assert/strict';
import { fileCountNotice, formatFileCount } from '../lib/file-count-usage';

test('formats a raw count with thousands separators', () => {
  assert.equal(formatFileCount(23421), '23,421');
  assert.equal(formatFileCount(100000), '100,000');
  assert.equal(formatFileCount(0), '0');
});

test('a non-numeric or negative count never renders NaN — it floors at 0', () => {
  assert.equal(formatFileCount(undefined), '0');
  assert.equal(formatFileCount(null), '0');
  assert.equal(formatFileCount('not-a-number'), '0');
  assert.equal(formatFileCount(-5), '0');
});

test('below 80% of quota there is no notice', () => {
  assert.equal(fileCountNotice(79999, 100000), null);
  assert.equal(fileCountNotice(0, 100000), null);
});

test('at exactly 80% the nearing notice fires, with the live counts in the detail line', () => {
  const notice = fileCountNotice(80000, 100000);
  assert.ok(notice);
  assert.equal(notice?.level, 'nearing');
  assert.equal(notice?.title, 'This volume is nearing its file-count limit.');
  assert.equal(notice?.detail, '80,000 of 100,000 files and folders used.');
});

test('a mid-range value between 80% and 100% still reads as nearing', () => {
  const notice = fileCountNotice(82441, 100000);
  assert.equal(notice?.level, 'nearing');
  assert.equal(notice?.detail, '82,441 of 100,000 files and folders used.');
});

test('at and above 100% the reached notice fires instead', () => {
  const atLimit = fileCountNotice(100000, 100000);
  assert.equal(atLimit?.level, 'reached');
  assert.equal(atLimit?.title, 'This volume has reached its file-count limit.');
  assert.equal(atLimit?.detail, 'Delete files or increase the limit.');

  const overLimit = fileCountNotice(120000, 100000);
  assert.equal(overLimit?.level, 'reached');
});

test('a zero or missing quota never divides by zero — no notice, ever', () => {
  assert.equal(fileCountNotice(50000, 0), null);
  assert.equal(fileCountNotice(50000, null), null);
  assert.equal(fileCountNotice(50000, undefined), null);
  assert.equal(fileCountNotice(50000, 'not-a-number'), null);
  // A negative quota is nonsense, not "always over" — treat it the same way.
  assert.equal(fileCountNotice(50000, -100), null);
});

test('a missing used count is treated as unknown, not as zero usage', () => {
  assert.equal(fileCountNotice(undefined, 100000), null);
  assert.equal(fileCountNotice(null, 100000), null);
  assert.equal(fileCountNotice('not-a-number', 100000), null);
});
