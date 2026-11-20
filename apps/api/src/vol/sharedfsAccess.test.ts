import { afterEach, expect, test } from 'bun:test';
import { __setSharedfsAccessSecretForTests, hostSharedfsCredentials, SHAREDFS_CP_HOST, mintSharedfsCred, signSharedfsClaims } from './sharedfsAccess';

afterEach(() => __setSharedfsAccessSecretForTests(undefined));

// The same text metad's access package signs (hosts/sharedfs/internal/access/access_test.go).
const GOLDEN = 'sfa1.eyJoIjoiaG9zdF8xIiwidiI6InZvbF8xIiwibSI6InJ3IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDA2MDAsIm4iOiIwMDExMjIzM2FhYmJjY2RkIiwiayI6IjMwNDY3NmU5In0.qnCa5grpCan6BM9BWkFJs8CsYNbTw6Yh3O1gaOCz8EU';

test('a credential signs to the same text metad verifies', () => {
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789');
  expect(signSharedfsClaims({ h: 'host_1', v: 'vol_1', m: 'rw', iat: 1800000000, exp: 1800000600, n: '00112233aabbccdd' })).toBe(GOLDEN);
  // a comma list signs with the first secret (rotation)
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789,older-secret');
  expect(signSharedfsClaims({ h: 'host_1', v: 'vol_1', m: 'rw', iat: 1800000000, exp: 1800000600, n: '00112233aabbccdd' })).toBe(GOLDEN);
});

test('no secret: no credential, and the host endpoint answers 503', async () => {
  __setSharedfsAccessSecretForTests(null);
  expect(mintSharedfsCred('h', 'v', 'ro', 60)).toBeNull();
  expect((await hostSharedfsCredentials(null, 'h', { volumeIds: ['v'] })).status).toBe(503);
});

test('the host endpoint issues only for volumes the host serves, with the widest mode', async () => {
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789');
  expect((await hostSharedfsCredentials(null, 'h', { volumeIds: 'v' })).status).toBe(400);
  const ex = { execute: async () => [{ volume_id: 'vol_a', rw: true }, { volume_id: 'vol_ro', rw: false }] };
  const r = await hostSharedfsCredentials(ex, 'host_1', { volumeIds: ['vol_a', 'vol_ro', 'vol_gone'] });
  expect(r.status).toBe(200);
  const creds = (r.body as any).credentials as Array<{ volumeId: string; mode: string; token: string; expiresAt: number }>;
  expect(creds.map((c) => [c.volumeId, c.mode])).toEqual([['vol_a', 'rw'], ['vol_ro', 'ro']]);
  const claims = JSON.parse(Buffer.from(creds[0]!.token.split('.')[1]!, 'base64url').toString());
  expect(claims).toMatchObject({ h: 'host_1', v: 'vol_a', m: 'rw' });
  expect(claims.exp - claims.iat).toBe(600);
});

test('a host enrolled as the control plane\'s id gets no credential', async () => {
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789');
  const ex = { execute: async () => [{ volume_id: 'vol_a', rw: true }] };
  const r = await hostSharedfsCredentials(ex, SHAREDFS_CP_HOST, { volumeIds: ['vol_a'] });
  expect(r.status).toBe(403);
  expect((r.body as any).credentials).toBeUndefined();
});
