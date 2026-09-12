// Exec is not idempotent: a retry after a TIMEOUT re-runs the payload, because
// the first request was already delivered and may still be running. Prod
// 2026-07-30: one exec became two live cargo builds that way. Only failures
// that provably never reached the guest may be retried.
import { describe, expect, it } from 'bun:test';
import { isRetryableExecFailure } from './sandboxes';

const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

describe('isRetryableExecFailure', () => {
  it('never retries the guest-side read timeout that hung on a detached child', () => {
    // The exact prod message behind the 2026-07-30 alerts.
    expect(isRetryableExecFailure(
      err('read unix @->/var/platinum/data/vms/sbx_01KYT57RZPVDT9CHA3SAS5MW78/vsock.sock: i/o timeout'),
    )).toBe(false);
  });

  it('never retries our own deadline abort', () => {
    expect(isRetryableExecFailure(err('The operation was aborted', { name: 'AbortError' }))).toBe(false);
    expect(isRetryableExecFailure(err('signal is aborted without reason'))).toBe(false);
  });

  it('never retries other timeout spellings', () => {
    for (const m of ['timed out after 30000ms', 'context deadline exceeded', 'ETIMEDOUT']) {
      expect(isRetryableExecFailure(err(m))).toBe(false);
    }
  });

  it('retries a dial failure — the vsock listener rebinding race it exists for', () => {
    expect(isRetryableExecFailure(err('connect ECONNREFUSED /var/platinum/data/vms/sbx_x/vsock.sock'))).toBe(true);
    expect(isRetryableExecFailure(err('connect ENOENT /var/platinum/data/vms/sbx_x/vsock.sock'))).toBe(true);
    expect(isRetryableExecFailure(err('socket hang up'))).toBe(true);
    expect(isRetryableExecFailure(err('ECONNRESET'))).toBe(true);
  });

  it('retries the host-agent "unreachable" dial error', () => {
    expect(isRetryableExecFailure(
      err('guest vsock /var/platinum/data/vms/sbx_x/vsock.sock :18047 unreachable after 5s: dial unix ...'),
    )).toBe(true);
  });

  it('reads code and name, not just message', () => {
    expect(isRetryableExecFailure(err('request failed', { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isRetryableExecFailure(err('request failed', { code: 'ETIMEDOUT' }))).toBe(false);
  });

  it('a message carrying BOTH wins as non-retryable — delivery is unproven', () => {
    expect(isRetryableExecFailure(err('vsock unreachable: i/o timeout'))).toBe(false);
  });

  it('does not retry unclassified errors', () => {
    expect(isRetryableExecFailure(err('some unexpected failure'))).toBe(false);
    expect(isRetryableExecFailure(undefined)).toBe(false);
    expect(isRetryableExecFailure('ECONNREFUSED')).toBe(true);
  });
});
