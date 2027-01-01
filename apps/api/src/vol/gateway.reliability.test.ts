import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { operationMetrics, operationStageSeconds, syncReliabilityMetrics } from '../reliabilityMetrics';

// Only dependencies are synthetic: real gatewayCall request/retry/response code runs.
mock.module('../db/client', () => ({ db: { execute: async () => [{ internal_ip: '127.0.0.1', public_ip: '127.0.0.1', commandable: true, reachable: true }] } }));
let tlsBroken = false;
mock.module('../invmAgent', () => ({ hostDialIp: () => '127.0.0.1', vsockProxyTLSOpts: async () => { if (tlsBroken) throw new Error('private-tls-path'); return {}; }, VSOCK_PROXY_TOKEN_EXPORT: 'synthetic-only', VSOCK_PROXY_PORT_EXPORT: 18048 }));
mock.module('../cacheGrant', () => ({ signPurposeGrant: () => 'synthetic-only' }));
const { gatewayCall } = await import('./gateway');
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; tlsBroken = false; syncReliabilityMetrics(false); operationStageSeconds.reset(); });
const vol = { id: 'private-volume', orgId: 'private-org', gatewayHostId: 'private-host', storageConfigFingerprint: null, region: null };
const label = (outcome: string) => ({ operation: 'volume_attach', stage: 'storage_gateway_round_trip', outcome });

test('gateway measures each actual attempt to headers; success/error/deadline/retry and raw bodies keep semantics', async () => {
  syncReliabilityMetrics(true);
  let scenario = 'ok', calls = 0;
  globalThis.fetch = Object.assign(async () => {
    calls++;
    await Bun.sleep(5);
    if (scenario === 'deadline') throw new DOMException('synthetic private detail', 'AbortError');
    if (scenario === 'retry' && calls === 1) throw Object.assign(new Error('synthetic'), { code: 'ECONNREFUSED' });
    return scenario === 'error' ? Response.json({ code: 'synthetic_refusal', error: 'private-content' }, { status: 409 }) : Response.json({ ok: true });
  }, { preconnect: original.preconnect });
  const app = new Hono(); app.use('*', operationMetrics);
  app.post('/v1/sandboxes/:id/volumes/:mount', async (c) => {
    try { return c.json(await gatewayCall(vol, 'GET', 'stat')); }
    catch (e: unknown) { return c.json({ error: e instanceof Error ? e.message : '' }, 503); }
  });
  const call = () => app.request('/v1/sandboxes/private-sandbox/volumes/%2Fprivate-path', { method: 'POST' });
  expect((await call()).status).toBe(200);
  scenario = 'error'; expect((await call()).status).toBe(503);
  scenario = 'deadline'; expect((await call()).status).toBe(503);
  scenario = 'retry'; calls = 0; expect((await call()).status).toBe(200); expect(calls).toBe(2);
  expect(operationStageSeconds.count(label('ok'))).toBe(2);
  expect(operationStageSeconds.count(label('error'))).toBe(2);
  expect(operationStageSeconds.count(label('deadline'))).toBe(1);
  expect(operationStageSeconds.render().join('\n')).not.toMatch(/private-|synthetic-only|stat/);
  operationStageSeconds.reset(); tlsBroken = true; calls = 0; scenario = 'ok';
  expect((await call()).status).toBe(503); expect(calls).toBe(0);
  expect(operationStageSeconds.count(label('error'))).toBe(0);
});
