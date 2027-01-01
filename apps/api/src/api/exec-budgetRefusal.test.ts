// A guest RPC reply over 1 MiB is now admitted by the in-memory body budget
// before it is buffered (invmAgent.ts readRpcReply). A refusal arrives AFTER
// the guest ran the command (the reply is what was refused), so it must never
// read as a dial that never landed: that is the class the exec routes re-send
// through the host_commands queue, and exec is not idempotent (exec-retry.test.ts).
import { expect, test } from 'bun:test';
import { isRetryableExecFailure } from './sandboxes';
import { BodyBudgetExhausted, type BodyBudgetRefusal } from '../bodyBudget';

test('no body-budget refusal of a reply is ever retried as a lost dial', () => {
  const reasons: BodyBudgetRefusal[] = ['too-large', 'no-wait', 'queue-full', 'timeout', 'org-cap', 'settle-overflow'];
  for (const reason of reasons) {
    expect(isRetryableExecFailure(new BodyBudgetExhausted(15 * 1024 * 1024, 15_000, reason))).toBe(false);
  }
});
