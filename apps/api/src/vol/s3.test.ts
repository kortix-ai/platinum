import { expect, test } from 'bun:test';
import { S3Transient, withS3Retry } from './s3';

// One throttled copy among the tens of thousands a sweep makes must not
// abort the pass; a real refusal (403, 404) must not be retried.
test('withS3Retry retries throttling and network failures, not refusals', async () => {
  let n = 0;
  expect(await withS3Retry(async () => { if (++n < 3) throw new S3Transient('HTTP 503 SlowDown'); return 'ok'; }, { baseMs: 1 })).toBe('ok');
  expect(n).toBe(3);
  n = 0;
  await expect(withS3Retry(async () => { n++; throw new Error('CopyObject a -> b: HTTP 403: AccessDenied'); }, { baseMs: 1 })).rejects.toThrow('403');
  expect(n).toBe(1);
  n = 0;
  await expect(withS3Retry(async () => { n++; throw Object.assign(new Error('socket connection was closed'), { code: 'ECONNRESET' }); }, { baseMs: 1, attempts: 3 })).rejects.toThrow('socket');
  expect(n).toBe(3);
  // The provider's rate-limit answer (its text, no code) is throttling, and
  // throttling is retried longer than a blip before the sweep gives up.
  n = 0;
  await expect(withS3Retry(async () => { n++; throw new Error("You're being rate limited! Please try again later."); }, { baseMs: 1 })).rejects.toThrow('rate limited');
  expect(n).toBe(8);
});
