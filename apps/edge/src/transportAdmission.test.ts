import { expect, test } from 'bun:test';
import {
  createEdgeTransportAdmission,
  edgeTransportLimitsFromEnv,
  EdgeTransportExhausted,
  EDGE_TRANSPORT_CEILING,
  rateLimitedRefusalLog,
  type EdgeTransportRefusal,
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

test('every refusal reaches the reporter with its scope and the totals', () => {
  const seen: EdgeTransportRefusal[] = [];
  const admission = createEdgeTransportAdmission({ maxActive: 2, maxPerSandbox: 1 }, (r) => seen.push(r));
  const r1 = admission.acquire('a');
  expect(() => admission.acquire('a')).toThrow(EdgeTransportExhausted);
  const r2 = admission.acquire('b');
  expect(() => admission.acquire('c')).toThrow(EdgeTransportExhausted);
  expect(seen.map((r) => r.scope)).toEqual(['sandbox', 'process']);
  expect(seen[1].diagnostics).toMatchObject({ refused: 2, refusedSandboxCap: 1, active: 2 });
  r1(); r2();
});

test('the refusal log writes at most one line per interval and says how many it folded', () => {
  const lines: string[] = [];
  let t = 0;
  const report = rateLimitedRefusalLog((l) => lines.push(l), 10_000, () => t);
  const admission = createEdgeTransportAdmission({ maxActive: 1, maxPerSandbox: 1 }, report);
  const held = admission.acquire('victim');
  for (let i = 0; i < 5; i++) expect(() => admission.acquire('victim')).toThrow(EdgeTransportExhausted);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('refused at the sandbox cap: refused=1 refused_sandbox_cap=1 active=1/1');
  t = 10_000;
  expect(() => admission.acquire('other')).toThrow(EdgeTransportExhausted);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain('refused at the process cap (+4 since the last line): refused=6 refused_sandbox_cap=5');
  held();
});

test('upgrades have a pool of their own: 1024 per sandbox, 16384 per process by default, env-tunable and clamped', async () => {
  const { edgeUpgradeLimitsFromEnv, EDGE_UPGRADE_DEFAULT_MAX_ACTIVE, EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX } = await import('./transportAdmission');
  expect(edgeUpgradeLimitsFromEnv({})).toEqual({ maxActive: EDGE_UPGRADE_DEFAULT_MAX_ACTIVE, maxPerSandbox: EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX });
  expect(EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX).toBe(1024);
  expect(edgeUpgradeLimitsFromEnv({ PT_EDGE_WS_MAX_ACTIVE: '100', PT_EDGE_WS_MAX_PER_SANDBOX: '500' })).toEqual({ maxActive: 100, maxPerSandbox: 100 });
  expect(edgeUpgradeLimitsFromEnv({ PT_EDGE_WS_MAX_ACTIVE: 'nope', PT_EDGE_WS_MAX_PER_SANDBOX: '0' })).toEqual({ maxActive: EDGE_UPGRADE_DEFAULT_MAX_ACTIVE, maxPerSandbox: EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX });
  // HTTP knobs do not move the upgrade pool.
  expect(edgeUpgradeLimitsFromEnv({ PT_EDGE_TRANSPORT_MAX_ACTIVE: '1', PT_EDGE_MAX_ACTIVE_PER_SANDBOX: '1' })).toEqual({ maxActive: EDGE_UPGRADE_DEFAULT_MAX_ACTIVE, maxPerSandbox: EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX });
});

test('the upgrade pool and the HTTP pool are separate: a sandbox at its WebSocket cap still gets preview HTTP', async () => {
  const { acquireEdgeUpgrade, _resetEdgeUpgradeForTests, acquireEdgeTransport, _resetEdgeTransportForTests, EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX, EdgeTransportExhausted } = await import('./transportAdmission');
  _resetEdgeUpgradeForTests(); _resetEdgeTransportForTests();
  const held = Array.from({ length: EDGE_UPGRADE_DEFAULT_MAX_PER_SANDBOX }, () => acquireEdgeUpgrade('busy'));
  expect(() => acquireEdgeUpgrade('busy')).toThrow(EdgeTransportExhausted);
  const other = acquireEdgeUpgrade('quiet');
  const http = acquireEdgeTransport('busy');
  for (const r of held) r();
  other(); http();
  expect(() => acquireEdgeUpgrade('busy')()).not.toThrow();
  _resetEdgeUpgradeForTests(); _resetEdgeTransportForTests();
});

test('server.ts takes an upgrade slot before dialling the guest on both upgrade paths, releases it on every path that never upgrades, and tells the client the guest\'s subprotocol', () => {
  const src = require('node:fs').readFileSync(new URL('./server.ts', import.meta.url), 'utf8') as string;
  const tcp = src.slice(src.indexOf('// ── Raw TCP tunnel'), src.indexOf('// ── WebSocket upgrade ──'));
  const ws = src.slice(src.indexOf('// ── WebSocket upgrade ──'), src.indexOf('// ── HTTP forward'));
  for (const [name, part, dial] of [['tcp', tcp, 'prepareTcpTunnel('], ['ws', ws, 'prepareWsProxy(']] as const) {
    expect({ name, admitted: part.indexOf('admitUpgrade(parsed.shortId)') }).not.toEqual({ name, admitted: -1 });
    expect(part.indexOf('admitUpgrade(parsed.shortId)')).toBeLessThan(part.indexOf(dial));
    // Every early return after admission releases first.
    const afterAdmit = part.slice(part.indexOf('admitUpgrade(parsed.shortId)'));
    // `return again.response` too: the stale-route re-check (staleRoute.ts) answers after admission.
    const returns = [...afterAdmit.matchAll(/return (edgeVerdict\(|new Response\(|again\.response)/g)].length;
    const releases = [...afterAdmit.matchAll(/release\(\);/g)].length;
    expect({ name, releases: releases >= returns }).toEqual({ name, releases: true });
    expect(part).toMatch(/prepared,\s*release[\s,}]/);
  }
  expect(ws).toContain("'Sec-WebSocket-Protocol': prepared.protocol");
  expect(ws).toContain('sandboxKey: parsed.shortId');
});

// Bun.serve assembles a client→guest message (up to maxPayloadLength) before the
// relay sees it, uncharged to any budget, and holds a half-sent one for as long
// as the socket lives. 1024 sockets × 16 MiB was 16 GiB one sandbox could make
// this edge hold, on a host whose VMs share its memory, and the env could raise
// the count to 65536.
test('invariant: one sandbox can make Bun hold at most the edge budget in unfinished client messages, whatever the env says', async () => {
  const admission = await import('./transportAdmission');
  const limits = await import('./guestWebSocket');
  const budget = (admission as Record<string, unknown>).EDGE_UPGRADE_CLIENT_HELD_BUDGET_BYTES as number;
  const P = limits.PREVIEW_WS_SERVE_LIMITS.maxPayloadLength;
  expect(budget).toBe(8 * 1024 * 1024 * 1024);
  for (const env of [{}, { PT_EDGE_WS_MAX_PER_SANDBOX: '65536', PT_EDGE_WS_MAX_ACTIVE: '65536' }, { PT_EDGE_WS_MAX_PER_SANDBOX: '0' }] as Record<string, string>[]) {
    expect(admission.edgeUpgradeLimitsFromEnv(env).maxPerSandbox * P, JSON.stringify(env)).toBeLessThanOrEqual(budget);
  }
  expect(admission.edgeUpgradeLimitsFromEnv({ PT_EDGE_WS_MAX_PER_SANDBOX: '100' }).maxPerSandbox).toBe(100);
});
