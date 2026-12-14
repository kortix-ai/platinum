// Who gets a sandbox DELETE that answers before its billing settlement finishes
// (flags.delete_settle_after_answer, off by default; limits.org_overrides[org].deleteSettleAfterAnswer,
// true or false for one org either way), and the after-answer settlements a shutdown waits for
// (deleteSettlement.ts). The route's behavior with the setting on and off is pinned against a real
// database in api/sandboxes.delete-settle-after-answer.int.test.ts.
//
// Run: cd apps/api && bun test ./src/deleteSettleAfterAnswer.test.ts
import { afterEach, expect, test } from 'bun:test';
import { __setConfigValueForTest, configValidationError, deleteSettleAfterAnswerEnabled, K, ORG_OVERRIDE_PATCH_FIELDS, REGISTRY } from './config';
import { deleteSettlementsRunning, drainDeleteSettlements, settleAfterAnswer, settleAfterAnswerMax, settleAfterAnswerRoom } from './deleteSettlement';
import { publishRequestPoolMax, requestPoolMax } from './db/poolSize';

afterEach(() => {
  __setConfigValueForTest(K.DELETE_SETTLE_AFTER_ANSWER, undefined);
  __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
});

test('off by default, for every org, and never for a caller with no org', () => {
  expect(REGISTRY[K.DELETE_SETTLE_AFTER_ANSWER]?.default).toBe(false);
  expect(deleteSettleAfterAnswerEnabled('org_a')).toBe(false);
  __setConfigValueForTest(K.DELETE_SETTLE_AFTER_ANSWER, true);
  expect(deleteSettleAfterAnswerEnabled(null)).toBe(false);
  expect(deleteSettleAfterAnswerEnabled(undefined)).toBe(false);
});

test('an org override turns it on for one org while the flag is off, and off for one while it is on', () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { deleteSettleAfterAnswer: true }, org_b: { deleteSettleAfterAnswer: false } });
  expect(deleteSettleAfterAnswerEnabled('org_a')).toBe(true);
  expect(deleteSettleAfterAnswerEnabled('org_b')).toBe(false);
  expect(deleteSettleAfterAnswerEnabled('org_c')).toBe(false);
  __setConfigValueForTest(K.DELETE_SETTLE_AFTER_ANSWER, true);
  expect(deleteSettleAfterAnswerEnabled('org_a')).toBe(true);
  expect(deleteSettleAfterAnswerEnabled('org_b')).toBe(false);
  expect(deleteSettleAfterAnswerEnabled('org_c')).toBe(true);
});

test('the override is patchable per org and must be a boolean', () => {
  expect(ORG_OVERRIDE_PATCH_FIELDS.has('deleteSettleAfterAnswer')).toBe(true);
  const def = REGISTRY[K.ORG_OVERRIDES];
  expect(configValidationError(def, { org_a: { deleteSettleAfterAnswer: true } })).toBeNull();
  expect(configValidationError(def, { org_a: { deleteSettleAfterAnswer: 'yes' } })).toContain('deleteSettleAfterAnswer must be a boolean');
});

test('a shutdown waits for a settlement still running after its answer, and is bounded', async () => {
  let finish!: () => void;
  settleAfterAnswer(new Promise<void>((r) => { finish = r; }));
  expect(deleteSettlementsRunning()).toBe(1);
  // Bounded: still running at the deadline, it says so instead of waiting on.
  expect(await drainDeleteSettlements(20)).toBe(1);
  setTimeout(finish, 10);
  expect(await drainDeleteSettlements(5_000)).toBe(0);
  expect(deleteSettlementsRunning()).toBe(0);
});

test('at most half the request pool may be held by settlements after their answer', async () => {
  const pool = requestPoolMax();
  try {
    publishRequestPoolMax(24);
    expect(settleAfterAnswerMax()).toBe(12);
    publishRequestPoolMax(1);
    expect(settleAfterAnswerMax()).toBe(1);
    publishRequestPoolMax(4);
    expect(settleAfterAnswerRoom()).toBe(true);
    const releases: Array<() => void> = [];
    for (let i = 0; i < 2; i++) settleAfterAnswer(new Promise<void>((r) => { releases.push(r); }));
    expect(settleAfterAnswerRoom(), 'a third settlement fits under a pool of 4').toBe(false);
    releases.shift()!();
    expect(await drainDeleteSettlements(20)).toBe(1);
    expect(settleAfterAnswerRoom()).toBe(true);
    releases.shift()!();
    expect(await drainDeleteSettlements(1_000)).toBe(0);
  } finally { publishRequestPoolMax(pool); }
});

test('a settlement that fails is logged and still released, never an unhandled rejection', async () => {
  const errors: unknown[][] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    settleAfterAnswer(Promise.reject(new Error('settlement boom')));
    expect(await drainDeleteSettlements(1_000)).toBe(0);
  } finally { console.error = orig; }
  expect(errors.some((a) => String(a[0]).includes('settlement boom'))).toBe(true);
});
