import { expect, test } from 'bun:test';
import { shouldRevertStartWithoutCommand, startInHandOff } from './reconciler';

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

// 2026-09-25: the revert above kept a fresh claim, and the pass then pinged a VM
// that did not exist yet and failed the start the host was about to finish.
test('a fresh claim with no start issued since is in hand-off, not stuck', () => {
  expect(startInHandOff({
    state: 'starting', cmd_op: 'sandbox.stop', cmd_predates_claim: true, claim_fresh: true,
  })).toBe(true);
  // A retry out of failed-start: the latest command is the PREVIOUS start.
  expect(startInHandOff({
    state: 'starting', cmd_op: 'sandbox.start', cmd_predates_claim: true, claim_fresh: true,
  })).toBe(true);
  expect(startInHandOff({
    state: 'resuming', cmd_op: 'sandbox.stop', cmd_predates_claim: true, claim_fresh: true,
  })).toBe(true);
});

test('a start issued after its claim, an expired claim, or a stop is judged as before', () => {
  expect(startInHandOff({
    state: 'starting', cmd_op: 'sandbox.start', cmd_predates_claim: false, claim_fresh: true,
  })).toBe(false);
  for (const claim_fresh of [false, null, undefined]) {
    expect(startInHandOff({
      state: 'starting', cmd_op: 'sandbox.stop', cmd_predates_claim: true, claim_fresh,
    })).toBe(false);
  }
  expect(startInHandOff({
    state: 'stopping', cmd_op: 'sandbox.stop', cmd_predates_claim: true, claim_fresh: true,
  })).toBe(false);
});
