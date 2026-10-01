import { expect, test } from 'bun:test';
import { S3Transient, withS3Retry, volStorageFingerprint } from './s3';

test('storage identity agrees with host-agent and distinguishes every placement dimension', () => {
  const cfg = { endpoint: 's3.fr-par.scw.cloud', region: 'fr-par', bucket: 'daytonah', prefix: 'prod', access: 'test', secret: 'test' };
  // Observed from both Development hosts, computed by the Go implementation.
  expect(volStorageFingerprint(cfg)).toBe('59340de63105565d3741bebd5d044d5af7cdee5dc7e122d85738cc32d1697ad8');
  expect(volStorageFingerprint({ ...cfg, endpoint: 'https://S3.FR-PAR.SCW.CLOUD/', prefix: '/prod/' })).toBe(volStorageFingerprint(cfg));
  for (const field of ['endpoint', 'region', 'bucket', 'prefix'] as const) {
    expect(volStorageFingerprint({ ...cfg, [field]: 'other' })).not.toBe(volStorageFingerprint(cfg));
  }
  expect(volStorageFingerprint({ ...cfg, access: 'rotated', secret: 'rotated' })).toBe(volStorageFingerprint(cfg));
});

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
