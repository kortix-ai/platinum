import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDurableJuicefsMutationRoute,
  isReplayableJuicefsRequest,
  juicefsIdentityScope,
} from '../lib/juicefs-durable-request';

test('allows only the older durable-operation routes; the volumes API routes are never replayed', () => {
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes/vol_a/git/workspaces'), true);
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes/vol_a/snapshots/vsnap_a/restore'), true);
  assert.equal(isDurableJuicefsMutationRoute('DELETE', '/v1/git-workspaces/ws_a'), true);
  // Answered by the volumes API with a resource, not an operation receipt.
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes'), false);
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes/vol_a/attach'), false);
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes/vol_a/snapshots'), false);
  assert.equal(isDurableJuicefsMutationRoute('DELETE', '/v1/volumes/vol_a'), false);
  assert.equal(isDurableJuicefsMutationRoute('DELETE', '/v1/volumes/vol_a/snapshots/vsnap_a'), false);
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/volumes/vol_a/files/mkdir'), false);
  assert.equal(isDurableJuicefsMutationRoute('POST', '/v1/git-projects'), false);
});

test('refuses to replay a durable request after an account or active-org change', () => {
  const aliceOrgA = juicefsIdentityScope({ userId: 'user_alice', activeOrgId: 'org_a' });
  const aliceOrgB = juicefsIdentityScope({ userId: 'user_alice', activeOrgId: 'org_b' });
  const bobOrgA = juicefsIdentityScope({ userId: 'user_bob', activeOrgId: 'org_a' });
  assert.notEqual(aliceOrgA, null);
  const record = {
    version: 2,
    scope: { userId: aliceOrgA!.userId, organizationId: aliceOrgA!.organizationId },
    intent: 'git-workspace-create:vol_a:project:sbx_a:-:/mnt/workspace',
    key: 'web-11111111-1111-4111-8111-111111111111',
    method: 'POST',
    path: '/v1/volumes/vol_a/git/workspaces',
  };
  assert.equal(isReplayableJuicefsRequest(aliceOrgA, record), true);
  assert.equal(isReplayableJuicefsRequest(aliceOrgB, record), false);
  assert.equal(isReplayableJuicefsRequest(bobOrgA, record), false);
  assert.equal(isReplayableJuicefsRequest(aliceOrgA, { ...record, version: 1 }), false);
});
