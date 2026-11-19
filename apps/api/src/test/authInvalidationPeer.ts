// "The other control plane" for authInvalidation.int.test.ts.
//
// A separate PROCESS on purpose: its auth cache is its own, so the eviction the
// revoke route performs here cannot touch the test process's cache. Whatever
// the test process learns about the revoke, it learns through the database —
// which is the situation of the other blue-green colour and of the US control
// plane. Revokes one API key through the real route and prints when the
// response came back (the revoke has committed by then).
//
//   bun src/test/authInvalidationPeer.ts <orgId> <userId> <keyId>
import { Hono } from 'hono';
import { authRoute } from '../api/auth';
import type { AuthCtx } from '../auth';

const [orgId, userId, keyId] = process.argv.slice(2);
if (!orgId || !userId || !keyId) {
  console.error('usage: authInvalidationPeer.ts <orgId> <userId> <keyId>');
  process.exit(2);
}
const app = new Hono();
app.use('*', async (c: any, next: any) => {
  c.set('auth', { orgId, userId, apiKeyId: null, role: 'org', orgRole: 'owner' } as AuthCtx);
  await next();
});
app.route('/v1/auth', authRoute);
const res = await app.request(`/v1/auth/api-keys/${keyId}`, { method: 'DELETE' });
const committedAt = Date.now();
console.log(`PEER_RESULT ${JSON.stringify({ status: res.status, committedAt })}`);
process.exit(0);
