// A fork that is refused AFTER its snapshot was taken must tell the SDKs not to
// retry it: a retry of POST /:id/fork takes another snapshot, and the SDKs
// retry a 503 or 429 unless the body says `retryable: false` (sdk-ts
// isRetryableError: an explicit `retryable` wins). Dev 2026-12-04: a client's
// fork retries on a saturated host stacked 64 snapshots on one source in ~90 s.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
const fork = SRC.slice(SRC.indexOf(".post('/:id/fork'"), SRC.indexOf(".post('/:id/fork'") + 20_000);

test('the post-snapshot capacity refusal names the snapshot and says not to retry', () => {
  const i = fork.indexOf("error: 'host saturated — cannot place fork'");
  expect(i).toBeGreaterThan(-1);
  const body = fork.slice(i, i + 300);
  expect(body).toContain('snapshot_id: snapId');
  expect(body).toContain('retryable: false');
});

test('the post-snapshot pool refusal names the snapshot and says not to retry', () => {
  const i = fork.indexOf('if (error instanceof PoolRefusedError) return c.json({ ...poolExceededBody(error.refusal), snapshot_id: snapId,');
  expect(i).toBeGreaterThan(-1);
  expect(fork.slice(i, i + 300)).toContain('retryable: false');
});

test("the SDK retries these refusals without the flag, and not with it", async () => {
  const { shouldRetry } = await import('../../../packages/sdk-ts/src/retry');
  const { PlatinumError } = await import('../../../packages/sdk-ts/src/errors');
  for (const status of [503, 429]) {
    const base = { error: 'host saturated — cannot place fork', code: 'capacity', snapshot_id: 'snap_x' };
    expect(shouldRetry(new PlatinumError(status, base, 'refused', 'capacity'), 'POST')).toBe(true);
    expect(shouldRetry(new PlatinumError(status, { ...base, retryable: false }, 'refused', 'capacity'), 'POST')).toBe(false);
  }
});
