import { describe, expect, test } from 'bun:test';
import { isBenignCommandFailure } from './buildRetry';

// A host roll kills in-flight S3 offloads; the recovery marks them failed so
// they terminalize and are retried. 77 of them paged as errors on 2026-09-16.
describe('isBenignCommandFailure: offloads killed by a roll', () => {
  const rollMsg = 'host-agent restarted mid-op — the build/archive/backup process was killed by the roll; marked failed on startup so it terminalizes immediately (retryable) instead of zombying until the visibility timeout';
  const reconcileMsg = ' [reconcile: in_progress past visibility_timeout, host-agent crash?]';

  test('an archive or backup killed by the roll is benign — it is re-claimed / re-queued', () => {
    expect(isBenignCommandFailure('sandbox.archive', rollMsg)).toBe(true);
    expect(isBenignCommandFailure('sandbox.backup', rollMsg)).toBe(true);
    expect(isBenignCommandFailure('sandbox.archive', reconcileMsg)).toBe(true);
    expect(isBenignCommandFailure('sandbox.backup', reconcileMsg)).toBe(true);
  });

  test('the same words on an op that is NOT retried by design still page', () => {
    expect(isBenignCommandFailure('sandbox.start', rollMsg)).toBe(false);
    expect(isBenignCommandFailure('sandbox.exec', reconcileMsg)).toBe(false);
  });

  test('an archive that failed for a real reason still pages', () => {
    expect(isBenignCommandFailure('sandbox.archive', 'archive s3 upload: access denied')).toBe(false);
  });
});
