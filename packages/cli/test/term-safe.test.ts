// Text another member chose (org, app, browser names) reaches this user's
// terminal through the table renderer and the login line: an ANSI/OSC sequence
// in it must not act there.
import { test, expect } from 'bun:test';
import { termSafe } from '../src/output';

test('escape sequences, newlines and bidi overrides become ?', () => {
  expect(termSafe('Acme\u001b]8;;https://evil\u0007click\u001b]8;;\u0007')).not.toMatch(/[\u001b\u0007]/);
  expect(termSafe('a\nb\rc‮d')).toBe('a?b?c?d');
  expect(termSafe('Plain Org — Café 😀')).toBe('Plain Org — Café 😀');
  expect(termSafe(42)).toBe('42');
});
