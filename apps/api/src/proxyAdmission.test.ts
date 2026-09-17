import { expect, test } from 'bun:test';
import {
  createProxyAdmission,
  proxyAdmissionLimitsFromEnv,
  ProxyAdmissionRefused,
  PROXY_ADMISSION_CEILING,
  PROXY_ADMISSION_DEFAULT_MAX_ACTIVE,
  PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX,
} from './proxyAdmission';

test('defaults: 1024 per process, 256 per sandbox', () => {
  expect(proxyAdmissionLimitsFromEnv({})).toEqual({ maxActive: 1024, maxPerSandbox: 256 });
  expect(PROXY_ADMISSION_DEFAULT_MAX_ACTIVE).toBe(1024);
  expect(PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX).toBe(256);
});

test('env overrides are clamped: garbage falls back, the ceiling holds, per-sandbox never exceeds the process cap', () => {
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '4096', PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '512' }))
    .toEqual({ maxActive: 4096, maxPerSandbox: 512 });
  for (const bad of ['', ' ', '0', '-5', 'abc', 'NaN', 'Infinity']) {
    expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: bad, PT_PROXY_MAX_ACTIVE_PER_SANDBOX: bad }))
      .toEqual({ maxActive: 1024, maxPerSandbox: 256 });
  }
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '1e12' }).maxActive).toBe(PROXY_ADMISSION_CEILING);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '64' })).toEqual({ maxActive: 64, maxPerSandbox: 64 });
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '9999' }).maxPerSandbox).toBe(1024);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '2.9' }).maxPerSandbox).toBe(2);
});

test('refuses immediately at the per-sandbox cap while other sandboxes still get slots', () => {
  const a = createProxyAdmission({ maxActive: 8, maxPerSandbox: 3 });
  const held = [a.acquire('sbx_a'), a.acquire('sbx_a'), a.acquire('sbx_a')];
  let refusal: unknown;
  try { a.acquire('sbx_a'); } catch (e) { refusal = e; }
  expect(refusal).toBeInstanceOf(ProxyAdmissionRefused);
  expect((refusal as ProxyAdmissionRefused).scope).toBe('sandbox');
  expect((refusal as ProxyAdmissionRefused).retryAfterS).toBe(1);
  const other = a.acquire('sbx_b');
  expect(a.stats()).toMatchObject({ active: 4, sandboxes: 2, busiestSandbox: 3, refused: 1, refusedSandboxCap: 1 });
  held[0]();
  a.acquire('sbx_a');
  other();
  expect(a.stats()).toMatchObject({ active: 3, sandboxes: 1 });
});

test('refuses at the process cap, and a flood across many sandboxes cannot grow the map past active', () => {
  const a = createProxyAdmission({ maxActive: 4, maxPerSandbox: 2 });
  const releases = [0, 1, 2, 3].map((i) => a.acquire(`sbx_${i}`));
  expect(() => a.acquire('sbx_new')).toThrow(ProxyAdmissionRefused);
  try { a.acquire('sbx_new'); } catch (e) { expect((e as ProxyAdmissionRefused).scope).toBe('process'); }
  for (let i = 0; i < 1000; i++) expect(() => a.acquire(`sbx_flood_${i}`)).toThrow(ProxyAdmissionRefused);
  expect(a.stats()).toMatchObject({ active: 4, sandboxes: 4, refused: 1002, refusedSandboxCap: 0 });
  for (const r of releases) r();
  expect(a.stats()).toMatchObject({ active: 0, sandboxes: 0 });
});

test('a release is idempotent and only ever returns its own slot', () => {
  const a = createProxyAdmission({ maxActive: 2, maxPerSandbox: 2 });
  const r1 = a.acquire('sbx_a');
  const r2 = a.acquire('sbx_a');
  r1(); r1(); r1();
  expect(a.stats()).toMatchObject({ active: 1, sandboxes: 1, busiestSandbox: 1 });
  r2();
  expect(a.stats()).toMatchObject({ active: 0, sandboxes: 0 });
});
