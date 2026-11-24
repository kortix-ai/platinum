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

// ── preview WebSockets: what Bun holds before our code runs ─────────────────
//
// Bun.serve assembles a client→guest message (up to maxPayloadLength) before the
// relay sees it, so it is never charged to a budget, and a half-sent one is held
// for as long as the socket lives. With 16 MiB messages, 1024 sockets per
// sandbox and no per-address cap, ~450 sockets of half-sent messages from one
// address would have filled the CP's 7G.
// Namespace imports, so the file still loads where a constant is missing and the
// assertions below are what fail.
import * as wsAdmission from './proxyAdmission';
import * as wsLimits from '../../edge/src/guestWebSocket';

const { proxyWebSocketLimitsFromEnv } = wsAdmission;

const MiB = 1024 * 1024;

test('preview WebSockets have a per-address cap by default (PT_PROXY_WS_MAX_PER_IP unset)', () => {
  expect(proxyWebSocketLimitsFromEnv({}).maxPerIp).toBeGreaterThan(0);
  expect(proxyWebSocketLimitsFromEnv({})).toEqual({ maxActive: 16_384, maxPerSandbox: 256, maxPerIp: 256 });
});

test('invariant: one address, or one sandbox, can make Bun hold at most the budget in unfinished client messages, whatever the env says', () => {
  const P = wsLimits.PREVIEW_WS_SERVE_LIMITS.maxPayloadLength;
  const PROXY_WS_CLIENT_HELD_BUDGET_BYTES = (wsAdmission as Record<string, unknown>).PROXY_WS_CLIENT_HELD_BUDGET_BYTES as number;
  expect(P).toBe(wsLimits.PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES);
  // 2 GiB: from the CP's ~1 GB steady state it stays under the 3.5 GB handover
  // line (0.5 × MemoryMax=7G, infra/systemd/platinum-control-plane@.service).
  expect(PROXY_WS_CLIENT_HELD_BUDGET_BYTES).toBe(2 * 1024 * MiB);
  for (const env of [
    {},
    { PT_PROXY_WS_MAX_PER_IP: '100000', PT_PROXY_WS_MAX_PER_SANDBOX: '65536', PT_PROXY_WS_MAX_ACTIVE: '65536' },
    { PT_PROXY_WS_MAX_PER_IP: '0' }, { PT_PROXY_WS_MAX_PER_IP: 'off' }, { PT_PROXY_WS_MAX_PER_IP: '-1' },
  ] as Record<string, string>[]) {
    const l = proxyWebSocketLimitsFromEnv(env);
    expect(l.maxPerIp, JSON.stringify(env)).toBeGreaterThan(0);
    expect(l.maxPerIp * P, JSON.stringify(env)).toBeLessThanOrEqual(PROXY_WS_CLIENT_HELD_BUDGET_BYTES);
    expect(l.maxPerSandbox * P, JSON.stringify(env)).toBeLessThanOrEqual(PROXY_WS_CLIENT_HELD_BUDGET_BYTES);
  }
  // Lower is always allowed.
  expect(proxyWebSocketLimitsFromEnv({ PT_PROXY_WS_MAX_PER_IP: '64', PT_PROXY_WS_MAX_PER_SANDBOX: '32' }))
    .toEqual({ maxActive: 16_384, maxPerSandbox: 32, maxPerIp: 64 });
});

test('the client message cap still carries PTXP\'s largest message: a 4 MiB file chunk as base64 JSON', () => {
  // ptxp/crates/ptxp-link/src/protocol.rs CHUNK (4 MiB): fs.read_at answers carry
  // it base64-encoded from the computer (the WebSocket client) to the box.
  const chunkAsJson = Math.ceil((4 * MiB) / 3) * 4 + 64 * 1024;
  expect(wsLimits.PREVIEW_WS_CLIENT_TO_GUEST_MAX_BYTES).toBeGreaterThan(chunkAsJson);
});
