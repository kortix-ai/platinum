// A scheduled backup whose sandbox is already gone is a RACE, not an incident.
//
// The backup scheduler only picks rows that are `state='running' AND deleted_at
// IS NULL` (reconciler.ts), but the host runs the command moments later and the
// box may have stopped or been deleted in between. The host correctly answers
// "not running on this host". Nothing is broken — there is simply nothing to
// copy, and the next cycle skips the row because it is no longer running.
//
// Measured on prod over 7 days: 26 such failures. Of the sandboxes involved, 20
// were `deleted` and 5 `stopped` by the time the command ran — so 25 of 26 were
// this race, each raising a Better Stack error. That is the same disease as the
// always-on "stuck" badge: alerting on healthy behaviour trains people to ignore
// the channel.
//
// The classifier is deliberately NARROW, and these tests exist mostly to pin
// down what it must NEVER silence.

import { test, expect, describe } from 'bun:test';
import { isBenignCommandFailure } from './buildRetry';

describe('benign command failures', () => {
  test('the prod message is classified benign', () => {
    expect(isBenignCommandFailure('sandbox.backup',
      'sandbox sbx_01KYKFT1P8ACJJ2ZGJ3HHP0BWJ not running on this host')).toBe(true);
  });

  test('the no-api.sock shape of the same race is benign', () => {
    expect(isBenignCommandFailure('sandbox.backup', 'no api.sock for sandbox')).toBe(true);
  });

  // ── everything below MUST still page ──────────────────────────────────────

  test('a real backup failure is NOT silenced', () => {
    expect(isBenignCommandFailure('sandbox.backup',
      'backup s3 upload: context deadline exceeded')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup',
      'tar: Cannot stat: No such file or directory')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', 'no space left on device')).toBe(false);
  });

  test('other ops are NEVER silenced, even with the same wording', () => {
    // A user waits on these. "not running" here means their request did not
    // happen, which is exactly what an operator needs to hear about.
    for (const op of ['sandbox.exec', 'sandbox.archive', 'sandbox.start',
                      'sandbox.stop', 'template.build_from_context']) {
      expect(isBenignCommandFailure(op, 'sandbox sbx_x not running on this host')).toBe(false);
    }
  });

  test('the build failures seen in prod today still page', () => {
    expect(isBenignCommandFailure('template.build_from_context',
      'podman build: exit status 1')).toBe(false);
  });

  test('missing op or message is never benign (fail-closed)', () => {
    expect(isBenignCommandFailure(null, 'not running on this host')).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', null)).toBe(false);
    expect(isBenignCommandFailure('sandbox.backup', '')).toBe(false);
    expect(isBenignCommandFailure(undefined, undefined)).toBe(false);
  });
});
