import { expect, test } from 'bun:test';
import {
  createProxyAdmission,
  proxyAdmissionLimitsFromEnv,
  ProxyAdmissionRefused,
  PROXY_ADMISSION_CEILING,
  PROXY_ADMISSION_DEFAULT_MAX_ACTIVE,
  PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX,
  PROXY_ADMISSION_DEFAULT_MAX_PER_IP,
} from './proxyAdmission';

test('defaults: 1024 per process, 256 per sandbox, no per-address cap until PT_PROXY_MAX_PER_IP is set', () => {
  expect(proxyAdmissionLimitsFromEnv({})).toEqual({ maxActive: 1024, maxPerSandbox: 256, maxPerIp: 0 });
  expect(PROXY_ADMISSION_DEFAULT_MAX_ACTIVE).toBe(1024);
  expect(PROXY_ADMISSION_DEFAULT_MAX_PER_SANDBOX).toBe(256);
  expect(PROXY_ADMISSION_DEFAULT_MAX_PER_IP).toBe(0);
});

test('env overrides are clamped: garbage falls back, the ceiling holds, per-sandbox never exceeds the process cap', () => {
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '4096', PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '512' }))
    .toEqual({ maxActive: 4096, maxPerSandbox: 512, maxPerIp: 0 });
  for (const bad of ['', ' ', '0', '-5', 'abc', 'NaN', 'Infinity']) {
    expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: bad, PT_PROXY_MAX_ACTIVE_PER_SANDBOX: bad }))
      .toEqual({ maxActive: 1024, maxPerSandbox: 256, maxPerIp: 0 });
  }
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '1e12' }).maxActive).toBe(PROXY_ADMISSION_CEILING);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '64' })).toEqual({ maxActive: 64, maxPerSandbox: 64, maxPerIp: 0 });
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_RESPONSES: '64', PT_PROXY_MAX_PER_IP: '256' }).maxPerIp).toBe(64);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '9999' }).maxPerSandbox).toBe(1024);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_ACTIVE_PER_SANDBOX: '2.9' }).maxPerSandbox).toBe(2);
});

test('refuses immediately at the per-sandbox cap while other sandboxes still get slots', () => {
  const a = createProxyAdmission({ maxActive: 8, maxPerSandbox: 3, maxPerIp: 0 });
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
  const a = createProxyAdmission({ maxActive: 4, maxPerSandbox: 2, maxPerIp: 0 });
  const releases = [0, 1, 2, 3].map((i) => a.acquire(`sbx_${i}`));
  expect(() => a.acquire('sbx_new')).toThrow(ProxyAdmissionRefused);
  try { a.acquire('sbx_new'); } catch (e) { expect((e as ProxyAdmissionRefused).scope).toBe('process'); }
  for (let i = 0; i < 1000; i++) expect(() => a.acquire(`sbx_flood_${i}`)).toThrow(ProxyAdmissionRefused);
  expect(a.stats()).toMatchObject({ active: 4, sandboxes: 4, refused: 1002, refusedSandboxCap: 0 });
  for (const r of releases) r();
  expect(a.stats()).toMatchObject({ active: 0, sandboxes: 0 });
});

test('a release is idempotent and only ever returns its own slot', () => {
  const a = createProxyAdmission({ maxActive: 2, maxPerSandbox: 2, maxPerIp: 0 });
  const r1 = a.acquire('sbx_a');
  const r2 = a.acquire('sbx_a');
  r1(); r1(); r1();
  expect(a.stats()).toMatchObject({ active: 1, sandboxes: 1, busiestSandbox: 1 });
  r2();
  expect(a.stats()).toMatchObject({ active: 0, sandboxes: 0 });
});

test('PT_PROXY_MAX_PER_IP: unset or 0 is off, a set value that does not parse is the suggested 256, the process cap clamps it', () => {
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: '0' }).maxPerIp).toBe(0);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: ' 0 ' }).maxPerIp).toBe(0);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: '512' }).maxPerIp).toBe(512);
  for (const unset of ['', ' ']) expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: unset }).maxPerIp).toBe(0);
  for (const bad of ['-5', 'abc', 'NaN', 'Infinity']) expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: bad }).maxPerIp).toBe(256);
  expect(proxyAdmissionLimitsFromEnv({ PT_PROXY_MAX_PER_IP: '9999' }).maxPerIp).toBe(1024);
});

test('one client address slow-reading several sandboxes is refused at its cap; other addresses are still served', () => {
  // The incident shape: one address, four sandboxes, every process slot.
  const a = createProxyAdmission({ maxActive: 16, maxPerSandbox: 4, maxPerIp: 6 });
  const held = ['sbx_1', 'sbx_1', 'sbx_2', 'sbx_2', 'sbx_3', 'sbx_4'].map((s) => a.acquire(s, '198.51.100.1'));
  let refusal: unknown;
  try { a.acquire('sbx_5', '198.51.100.1'); } catch (e) { refusal = e; }
  expect(refusal).toBeInstanceOf(ProxyAdmissionRefused);
  expect((refusal as ProxyAdmissionRefused).scope).toBe('ip');
  expect((refusal as ProxyAdmissionRefused).retryAfterS).toBe(1);
  const other = a.acquire('sbx_1', '198.51.100.2');
  expect(a.stats()).toMatchObject({ active: 7, clients: 2, busiestClient: 6, refused: 1, refusedIpCap: 1, refusedSandboxCap: 0 });
  held[0]();
  const again = a.acquire('sbx_5', '198.51.100.1');
  for (const r of [...held, other, again]) r();
  expect(a.stats()).toMatchObject({ active: 0, sandboxes: 0, clients: 0, busiestClient: 0 });
});

test('a release returns the address slot exactly once, and a refused acquire takes nothing', () => {
  const a = createProxyAdmission({ maxActive: 4, maxPerSandbox: 1, maxPerIp: 2 });
  const r1 = a.acquire('sbx_a', 'ip');
  expect(() => a.acquire('sbx_a', 'ip')).toThrow(ProxyAdmissionRefused);   // sandbox cap: no address slot taken
  expect(a.stats()).toMatchObject({ active: 1, busiestClient: 1 });
  r1(); r1(); r1();
  expect(a.stats()).toMatchObject({ active: 0, clients: 0 });
  const r2 = a.acquire('sbx_a', 'ip');
  const r3 = a.acquire('sbx_b', 'ip');
  expect(() => a.acquire('sbx_c', 'ip')).toThrow(ProxyAdmissionRefused);
  r2(); r3();
  expect(a.stats()).toMatchObject({ active: 0, clients: 0, sandboxes: 0 });
});

test('maxPerIp 0 counts addresses but refuses none (busiest_client is what a cap is chosen from); no client key counts none', () => {
  // Before: with the cap off nothing was counted, so the gauge read 0 on prod and could not inform the cap.
  const off = createProxyAdmission({ maxActive: 8, maxPerSandbox: 8, maxPerIp: 0 });
  for (let i = 0; i < 8; i++) off.acquire(`sbx_${i}`, 'ip');
  expect(off.stats()).toMatchObject({ active: 8, clients: 1, busiestClient: 8, refusedIpCap: 0 });
  const keyless = createProxyAdmission({ maxActive: 8, maxPerSandbox: 8, maxPerIp: 1 });
  for (let i = 0; i < 8; i++) keyless.acquire(`sbx_${i}`);
  expect(keyless.stats()).toMatchObject({ active: 8, clients: 0 });
});
