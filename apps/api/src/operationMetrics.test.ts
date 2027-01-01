import { afterEach, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { operationMetrics, operationStageSeconds, requestQueryObserver, syncReliabilityMetrics, reliabilityMetricsLines } from './reliabilityMetrics';

afterEach(() => { syncReliabilityMetrics(false); operationStageSeconds.reset(); });
const labels = (operation: string, stage: string, outcome = 'ok') => ({ operation, stage, outcome });

test('actual Hono request scopes only fixed operations, including denied requests, never ids/paths in exports', async () => {
  const app = new Hono();
  app.use('*', operationMetrics);
  app.post('/v1/sandboxes/:id/expose', async (c) => {
    const o = requestQueryObserver('request', () => true)();
    o?.assigned(); await Bun.sleep(5); o?.done('ok');
    return c.json({ ok: true });
  });
  app.post('/v1/sandboxes/:id/volumes/:mount', (c) => c.json({ code: 'synthetic' }, 409));
  syncReliabilityMetrics(true);
  expect((await app.request('/v1/sandboxes/private-synthetic/expose', { method: 'POST' })).status).toBe(200);
  expect((await app.request('/v1/sandboxes/private-synthetic/volumes/%2Fprivate-data', { method: 'POST' })).status).toBe(409);
  expect(operationStageSeconds.count(labels('expose', 'api_total'))).toBe(1);
  expect(operationStageSeconds.count(labels('expose', 'db_driver_wait'))).toBe(1);
  expect(operationStageSeconds.count(labels('expose', 'db_assigned_round_trip'))).toBe(1);
  expect(operationStageSeconds.count(labels('volume_attach', 'api_total', 'error'))).toBe(1);
  const text = reliabilityMetricsLines().join('\n');
  expect(text).not.toMatch(/private-synthetic|private-data|%2F/);
  expect(text).toContain('platinum_operation_stage_available{operation="expose",stage="api_queue"} 0');
  expect(operationStageSeconds.count(labels('expose', 'storage_gateway_round_trip'))).toBe(0);
  operationStageSeconds.reset(); syncReliabilityMetrics(false);
  await app.request('/v1/sandboxes/private-synthetic/expose', { method: 'POST' });
  expect(operationStageSeconds.count(labels('expose', 'api_total'))).toBe(0);
});


test('fire-and-forget work inherited from a completed request is not a request stage', async () => {
  syncReliabilityMetrics(true); operationStageSeconds.reset();
  const app = new Hono(); app.use('*', operationMetrics);
  let done: Promise<void> = Promise.resolve();
  app.post('/v1/sandboxes/:id/expose', (c) => {
    done = Bun.sleep(20).then(() => { const o = requestQueryObserver('request', () => true)(); o?.assigned(); o?.done('ok'); });
    return c.json({ ok: true });
  });
  await app.request('/v1/sandboxes/synthetic/expose', { method: 'POST' });
  await done;
  expect(operationStageSeconds.count(labels('expose', 'api_total'))).toBe(1);
  expect(operationStageSeconds.count(labels('expose', 'db_driver_wait'))).toBe(0);
});


test('already-started detached work settling after the response is excluded', async () => {
  syncReliabilityMetrics(true); operationStageSeconds.reset();
  const app = new Hono(); app.use('*', operationMetrics);
  let done: Promise<void> = Promise.resolve();
  app.post('/v1/sandboxes/:id/expose', (c) => {
    const o = requestQueryObserver('request', () => true)(); o?.assigned();
    done = Bun.sleep(20).then(() => { o?.done('ok'); });
    return c.json({ ok: true });
  });
  await app.request('/v1/sandboxes/synthetic/expose', { method: 'POST' }); await done;
  expect(operationStageSeconds.count(labels('expose', 'api_total'))).toBe(1);
  expect(operationStageSeconds.count(labels('expose', 'db_assigned_round_trip'))).toBe(0);
});
