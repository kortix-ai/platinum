import { describe, expect, test } from 'bun:test';
import { isStorageRouteAllowed, storageConfinementDenial } from './storageConfinement';

describe('storage credential confinement', () => {
  test('allows only registration and own-heartbeat route shapes', () => {
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/register')).toBe(true);
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/snode_1/heartbeat')).toBe(true);
    expect(isStorageRouteAllowed('GET', '/internal/storage-nodes/snode_1/heartbeat')).toBe(false);
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/snode_1/state')).toBe(false);
  });

  test('allows the managed-onboarding enrollment routes, with the method pinned', () => {
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/enrollment/inventory')).toBe(true);
    expect(isStorageRouteAllowed('GET', '/internal/storage-nodes/enrollment/plan')).toBe(true);
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/enrollment/stage')).toBe(true);
    expect(isStorageRouteAllowed('GET', '/internal/storage-nodes/enrollment/agent-binary')).toBe(true);
    expect(isStorageRouteAllowed('GET', '/internal/storage-nodes/enrollment/inventory')).toBe(false);
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/enrollment/plan')).toBe(false);
    expect(isStorageRouteAllowed('GET', '/internal/storage-nodes/enrollment/stage')).toBe(false);
    expect(isStorageRouteAllowed('POST', '/internal/storage-nodes/enrollment/agent-binary')).toBe(false);
  });

  test('default-denies: a route nobody listed is refused, not admitted', () => {
    // The whole point of a positive allow-list. If this ever starts passing,
    // the matcher has been rewritten as a blocklist.
    for (const p of [
      '/internal/storage-nodes',
      '/internal/storage-nodes/snode_1',
      '/internal/storage-nodes/snode_1/decommission',
      '/internal/storage-nodes/enrollment',
      '/internal/storage-nodes/register/extra',
    ]) {
      expect(isStorageRouteAllowed('POST', p)).toBe(false);
    }
  });

  test('denies admin, compute-host, cache and encoded traversal surfaces', () => {
    const storage = { role: 'storage', storageNodeId: 'snode_1' };
    expect(storageConfinementDenial(storage, 'GET', '/v1/admin/storage-nodes')).not.toBeNull();
    expect(storageConfinementDenial(storage, 'POST', '/internal/hosts/register')).not.toBeNull();
    expect(storageConfinementDenial(storage, 'POST', '/internal/cache-nodes/register')).not.toBeNull();
    expect(storageConfinementDenial(storage, 'POST', '/internal/storage-nodes/%2e%2e/heartbeat')).not.toBeNull();
    expect(storageConfinementDenial(storage, 'POST', '/internal/storage-nodes/../heartbeat')).not.toBeNull();
    expect(storageConfinementDenial(storage, 'POST', '/internal/storage-nodes/./register')).not.toBeNull();
  });

  test('the denial names the node so a 403 in a log is attributable', () => {
    const denial = storageConfinementDenial({ role: 'storage', storageNodeId: 'snode_abc' }, 'GET', '/v1/sandboxes');
    expect(denial).toContain('snode_abc');
    expect(denial).toContain('GET /v1/sandboxes');
  });

  test('does not affect admins, org users, compute hosts or cache nodes', () => {
    expect(storageConfinementDenial({ role: 'admin' }, 'GET', '/v1/admin')).toBeNull();
    expect(storageConfinementDenial({ role: 'host' }, 'POST', '/internal/hosts/register')).toBeNull();
    expect(storageConfinementDenial({ role: 'cache' }, 'POST', '/internal/cache-nodes/register')).toBeNull();
    expect(storageConfinementDenial({ role: 'org' }, 'GET', '/v1/sandboxes')).toBeNull();
    expect(storageConfinementDenial(undefined, 'GET', '/v1/sandboxes')).toBeNull();
  });
});
