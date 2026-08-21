import { expect, test } from 'bun:test';
import { shouldRevertStartWithoutCommand } from './reconciler';

test('a fresh database claim blocks the stale-terminal-stop rollback', () => {
  expect(shouldRevertStartWithoutCommand({
    state: 'starting', cmd_op: 'sandbox.stop', claim_fresh: true,
  })).toBe(false);
});

test('an expired or absent claim still recovers a starting row with no start command', () => {
  for (const claim_fresh of [false, null, undefined]) {
    expect(shouldRevertStartWithoutCommand({
      state: 'starting', cmd_op: 'sandbox.stop', claim_fresh,
    })).toBe(true);
  }
});

test('a terminal start command is never mistaken for the preceding stop', () => {
  expect(shouldRevertStartWithoutCommand({
    state: 'starting', cmd_op: 'sandbox.start', claim_fresh: false,
  })).toBe(false);
});
