// What a failure means for a mount marked required: false (vol/mountHolds.ts):
// pending (retried with backoff) or failed (retried when its head or cap
// changes), with the machine code callers match on. And an optional mount's
// attach failure is filed warn, not paged (buildRetry.ts).
import { describe, expect, test } from 'bun:test';
import { classifyMountFailure, holdBackoffMs, withHoldCode, HOLD_BACKOFF_MAX_MS } from './mountHolds';
import { VolConflict } from './commits';
import { isOptionalMountAttach } from '../buildRetry';

describe('classifyMountFailure', () => {
  test('a derivation still running or failed is pending, under its own code, not "unavailable"', () => {
    const deriving = withHoldCode(new VolConflict(503, 'unavailable', 'the sub_path image is still being derived; retry shortly', { retry_after: 2 }), 'sub_path_deriving');
    expect(classifyMountFailure(deriving)).toEqual({ state: 'pending', code: 'sub_path_deriving', error: 'the sub_path image is still being derived; retry shortly', detail: { retry_after: 2 } });
    const failed = withHoldCode(new VolConflict(503, 'unavailable', 'deriving the sub_path image failed: volimg: scratch image over budget'), 'sub_path_derive_failed');
    expect(classifyMountFailure(failed)).toMatchObject({ state: 'pending', code: 'sub_path_derive_failed' });
  });

  test('the hold code never reaches a required mount\'s error response', () => {
    const e = withHoldCode(new VolConflict(503, 'unavailable', 'x', { retry_after: 2 }), 'sub_path_deriving');
    expect(e.code).toBe('unavailable');
    expect(e.extra).toEqual({ retry_after: 2 });
    expect(Object.keys(e)).not.toContain('holdCode');
    expect(JSON.stringify({ code: e.code, ...e.extra })).not.toContain('sub_path_deriving');
  });

  test('a folder too large is failed, with its size and the cap', () => {
    const e = new VolConflict(422, 'sub_path_too_large', 'the subdir is larger than a sub_path mount allows', { max_bytes: 10737418240, bytes: 21474836480 });
    expect(classifyMountFailure(e)).toEqual({ state: 'failed', code: 'sub_path_too_large', error: 'the subdir is larger than a sub_path mount allows', detail: { bytes: 21474836480, max_bytes: 10737418240 } });
  });

  test('deterministic refusals are failed; contention and outages are pending', () => {
    const at = (status: number, code: string) => classifyMountFailure(new VolConflict(status, code, code)).state;
    for (const code of ['sub_path_not_found', 'not_a_directory', 'volume_not_found', 'volume_in_other_region', 'ref_not_found', 'ref_expired', 'conflict']) {
      expect([code, at(409, code)]).toEqual([code, 'failed']);
    }
    for (const code of ['volume_flushing', 'volume_busy', 'volume_in_use', 'root_volume_in_use', 'quota_exceeded']) {
      expect([code, at(409, code)]).toEqual([code, 'pending']);
    }
  });

  test('a gateway outage is gateway_unavailable; an unknown error is held pending, never thrown', () => {
    const gw = Object.assign(new Error('no volume gateway host is available; retry shortly'), { name: 'GatewayError', status: 503, code: 'unavailable' });
    expect(classifyMountFailure(gw)).toMatchObject({ state: 'pending', code: 'gateway_unavailable' });
    expect(classifyMountFailure(new Error('connection terminated unexpectedly'))).toMatchObject({ state: 'pending', code: 'unavailable', error: 'connection terminated unexpectedly' });
    expect(classifyMountFailure(undefined)).toMatchObject({ state: 'pending', code: 'unavailable' });
  });
});

test('the retry backoff doubles from 2 s and stops at 5 min', () => {
  expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(holdBackoffMs)).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000]);
  expect(holdBackoffMs(1_000)).toBe(HOLD_BACKOFF_MAX_MS);
  expect(holdBackoffMs(-3)).toBe(2_000);
});

test('an optional mount\'s attach failure is filed warn; a required one\'s is not', () => {
  expect(isOptionalMountAttach('volume.mount', { sandboxId: 's', mount: { mountId: 'vm_1', optional: true } })).toBe(true);
  expect(isOptionalMountAttach('volume.mount', { sandboxId: 's', mount: { mountId: 'vm_1' } })).toBe(false);
  expect(isOptionalMountAttach('volume.share.attach', { attachmentId: 'vm_1', optional: true })).toBe(true);
  expect(isOptionalMountAttach('volume.share.attach', { attachmentId: 'vm_1' })).toBe(false);
  expect(isOptionalMountAttach('volume.pull', { mountId: 'vm_1', optional: true })).toBe(false);
  expect(isOptionalMountAttach('volume.mount', null)).toBe(false);
});
