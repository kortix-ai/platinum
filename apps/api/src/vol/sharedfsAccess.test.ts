import { afterEach, expect, test } from 'bun:test';
import { __setSharedfsAccessSecretForTests, hostSharedfsCredentials, SHAREDFS_CP_HOST, mintSharedfsCred, mintSharedfsForkCred, signSharedfsClaims } from './sharedfsAccess';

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

// A credential naming the volume's org, as metad signs it (access_test.go TestGoldenOrg).
const GOLDEN_ORG = 'sfa1.eyJoIjoiaG9zdF8xIiwidiI6InZvbF8xIiwibSI6InJ3IiwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjE4MDAwMDA2MDAsIm4iOiIwMDExMjIzM2FhYmJjY2RkIiwiayI6IjMwNDY3NmU5IiwibyI6Im9yZ18xIn0.MXx3O1ycJkG9970hdgyrti-Zq3k26LeMKeBswA-w6hk';

test('a credential with the volume\'s org signs to the same text metad verifies', () => {
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789');
  expect(signSharedfsClaims({ h: 'host_1', v: 'vol_1', m: 'rw', iat: 1800000000, exp: 1800000600, n: '00112233aabbccdd', o: 'org_1' })).toBe(GOLDEN_ORG);
});

// A fork credential (vol_1 read, vol_2 written), as metad signs it.
const GOLDEN_FORK = 'sfa2.eyJoIjoiY29udHJvbC1wbGFuZSIsInYiOiJ2b2xfMiIsInMiOiJ2b2xfMSIsIm0iOiJydyIsImlhdCI6MTgwMDAwMDAwMCwiZXhwIjoxODAwMDAwMTIwLCJuIjoiMDAxMTIyMzNhYWJiY2NkZCIsImsiOiIzMDQ2NzZlOSJ9.K6n3PlbIFNd1PVzewAKBMH1VVUUfrSz9-obUO2mGCxQ';

test('a fork credential signs to the same text metad verifies, under its own prefix', () => {
  __setSharedfsAccessSecretForTests('test-shared-secret-0123456789');
  expect(signSharedfsClaims({ h: SHAREDFS_CP_HOST, v: 'vol_2', s: 'vol_1', m: 'rw', iat: 1800000000, exp: 1800000120, n: '00112233aabbccdd' })).toBe(GOLDEN_FORK);
  // a fork credential writes its target, a volume other than its source
  expect(() => signSharedfsClaims({ h: SHAREDFS_CP_HOST, v: 'vol_2', s: 'vol_1', m: 'ro', iat: 1, exp: 2, n: 'x' })).toThrow();
  expect(() => signSharedfsClaims({ h: SHAREDFS_CP_HOST, v: 'vol_1', s: 'vol_1', m: 'rw', iat: 1, exp: 2, n: 'x' })).toThrow();
  const c = mintSharedfsForkCred('vol_src', 'vol_dst')!;
  expect(c.token.startsWith('sfa2.')).toBe(true);
  const claims = JSON.parse(Buffer.from(c.token.split('.')[1]!, 'base64url').toString());
  expect(claims).toMatchObject({ h: SHAREDFS_CP_HOST, v: 'vol_dst', s: 'vol_src', m: 'rw' });
  expect(claims.exp - claims.iat).toBe(120);
  __setSharedfsAccessSecretForTests(null);
  expect(mintSharedfsForkCred('vol_src', 'vol_dst')).toBeNull();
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
