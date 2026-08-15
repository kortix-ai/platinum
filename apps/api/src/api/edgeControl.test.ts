import { beforeEach, describe, expect, test } from 'bun:test';
import { deriveEdgeControlToken } from '../edgeControlAuth';
import { makeEdgeControlRoute } from './edgeControl';

describe('edge control route boundary', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    delete process.env.EDGE_HMAC_SECRET;
  });

  test('rejects missing edge credential before route lookup', async () => {
    const route = makeEdgeControlRoute(async () => new Response(null, { status: 204 }));
    const response = await route.request('/sandboxes/sbx_ABC');
    expect(response.status).toBe(401);
  });

  test('authenticated requests still validate sandbox ids', async () => {
    const route = makeEdgeControlRoute(async () => new Response(null, { status: 204 }));
    const token = deriveEdgeControlToken('dev-hmac-secret-change-in-production-please');
    const response = await route.request('/sandboxes/not-a-sandbox', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(400);
  });

  test('streams and rejects oversized revocation bodies before JSON parsing', async () => {
    const route = makeEdgeControlRoute(async () => new Response(null, { status: 204 }));
    const token = deriveEdgeControlToken('dev-hmac-secret-change-in-production-please');
    const response = await route.request('/token-revocations/check', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(9_000) }),
    });
    expect(response.status).toBe(413);
  });
});
