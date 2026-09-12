import { describe, expect, test } from 'bun:test';
import { cacheConfinementDenial, isCacheRouteAllowed } from './cacheConfinement';

describe('cache credential confinement', () => {
  test('allows only registration and own-heartbeat route shapes', () => {
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/register')).toBe(true);
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/cache_1/heartbeat')).toBe(true);
    expect(isCacheRouteAllowed('GET', '/internal/cache-nodes/cache_1/heartbeat')).toBe(false);
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/cache_1/state')).toBe(false);
  });

  test('allows the managed-onboarding enrollment routes, GET included', () => {
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/enrollment/inventory')).toBe(true);
    expect(isCacheRouteAllowed('GET', '/internal/cache-nodes/enrollment/plan')).toBe(true);
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/enrollment/stage')).toBe(true);
    expect(isCacheRouteAllowed('GET', '/internal/cache-nodes/enrollment/agent-binary')).toBe(true);
    // Method must match exactly — a GET/POST swap on any of these is not the
    // allowed shape, same posture as the register/heartbeat pair above.
    expect(isCacheRouteAllowed('GET', '/internal/cache-nodes/enrollment/inventory')).toBe(false);
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/enrollment/plan')).toBe(false);
    expect(isCacheRouteAllowed('GET', '/internal/cache-nodes/enrollment/stage')).toBe(false);
    expect(isCacheRouteAllowed('POST', '/internal/cache-nodes/enrollment/agent-binary')).toBe(false);
  });

  test('denies admin, compute-host and encoded traversal surfaces', () => {
    const cache = { role: 'cache', cacheNodeId: 'cache_1' };
    expect(cacheConfinementDenial(cache, 'GET', '/v1/admin/cache-nodes')).not.toBeNull();
    expect(cacheConfinementDenial(cache, 'POST', '/internal/hosts/register')).not.toBeNull();
    expect(cacheConfinementDenial(cache, 'POST', '/internal/cache-nodes/%2e%2e/heartbeat')).not.toBeNull();
  });

  test('does not affect admins, org users, or compute hosts', () => {
    expect(cacheConfinementDenial({ role: 'admin' }, 'GET', '/v1/admin')).toBeNull();
    expect(cacheConfinementDenial({ role: 'host' }, 'POST', '/internal/hosts/register')).toBeNull();
  });
});
