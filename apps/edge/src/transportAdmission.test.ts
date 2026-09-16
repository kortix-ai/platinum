import { expect, test } from 'bun:test';
import {
  createEdgeTransportAdmission,
  edgeTransportLimitsFromEnv,
  EdgeTransportExhausted,
  EDGE_TRANSPORT_CEILING,
} from './transportAdmission';

test('defaults: 1024 per process, 256 per sandbox', () => {
  expect(edgeTransportLimitsFromEnv({})).toEqual({ maxActive: 1024, maxPerSandbox: 256 });
});

test('env overrides are clamped: garbage falls back, the ceiling holds, per-sandbox never exceeds the process cap', () => {
  expect(edgeTransportLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: '2048', PT_EDGE_MAX_ACTIVE_PER_SANDBOX: '512' }))
    .toEqual({ maxActive: 2048, maxPerSandbox: 512 });
  for (const bad of ['', '0', '-1', 'x', 'NaN']) {
    expect(edgeTransportLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: bad, PT_EDGE_MAX_ACTIVE_PER_SANDBOX: bad }))
      .toEqual({ maxActive: 1024, maxPerSandbox: 256 });
  }
  expect(edgeTransportLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: '99999999' }).maxActive).toBe(EDGE_TRANSPORT_CEILING);
  expect(edgeTransportLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: '10' })).toEqual({ maxActive: 10, maxPerSandbox: 10 });
});

test('a sandbox at its cap is refused at once; another sandbox still gets a slot', () => {
  const admission = createEdgeTransportAdmission({ maxActive: 4, maxPerSandbox: 2 });
  const a = [admission.acquire('guest'), admission.acquire('guest')];
  let refusal: unknown;
  try { admission.acquire('guest'); } catch (e) { refusal = e; }
  expect(refusal).toBeInstanceOf(EdgeTransportExhausted);
  expect((refusal as EdgeTransportExhausted).scope).toBe('sandbox');
  expect((refusal as EdgeTransportExhausted).retryAfterS).toBe(1);
  const b = admission.acquire('victim');
  expect(admission.diagnostics()).toMatchObject({ active: 3, sandboxes: 2, busiestSandbox: 2, refused: 1, refusedSandboxCap: 1 });
  for (const r of [...a, b]) r();
  expect(admission.diagnostics()).toMatchObject({ active: 0, sandboxes: 0 });
});

test('the process cap refuses without waiting, and releases are idempotent', () => {
  const admission = createEdgeTransportAdmission({ maxActive: 2, maxPerSandbox: 2 });
  const r1 = admission.acquire('a');
  const r2 = admission.acquire('b');
  try { admission.acquire('c'); throw new Error('admitted'); } catch (e) {
    expect(e).toBeInstanceOf(EdgeTransportExhausted);
    expect((e as EdgeTransportExhausted).scope).toBe('process');
  }
  r1(); r1(); r1();
  expect(admission.diagnostics()).toMatchObject({ active: 1, sandboxes: 1 });
  admission.acquire('c');
  r2();
  expect(admission.diagnostics()).toMatchObject({ active: 1, sandboxes: 1, refused: 1 });
});
