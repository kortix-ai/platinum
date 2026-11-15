import { afterAll, expect, mock, test } from 'bun:test';

// Proxied responses are admitted per process and per sandbox (proxyAdmission.ts).
// Drives the real handler with the route lookup faked and a local fake edge:
//   - one sandbox holding streams up to its cap is refused at once with a 503,
//     before any upstream dial, while another sandbox is still served;
//   - proxied GETs never take a /files transfer slot;
//   - WebSocket upgrades are not counted against proxied HTTP.
//
// Run on its own (CI does: xargs -n1 bun test): env and module mocks are process-global.

process.env.PT_SBX_DOMAIN = 'sbx-admit.example';
process.env.PT_PROXY_MAX_ACTIVE_RESPONSES = '6';
process.env.PT_PROXY_MAX_ACTIVE_PER_SANDBOX = '2';

const enc = (s: string) => new TextEncoder().encode(s);
let accepted = 0;
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    open() { accepted++; },
    data(s) {
      // An endless event stream: one tick every 20 ms until the proxy hangs up.
      s.write(enc('HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-pt-edge-served: 1\r\ntransfer-encoding: chunked\r\n\r\n'));
      const timer = setInterval(() => { try { s.write(enc('c\r\ndata: tick\n\n\r\n')); } catch { clearInterval(timer); } }, 20);
      (s as any).timer = timer;
    },
    close(s) { clearInterval((s as any).timer); },
    error() {},
  },
});
process.env.PT_EDGE_PORT = String(edge.port);

const real = await import('./db/client');
const row = (id: string) => ({
  sbx_id: id, public_ip: '127.0.0.1', state: 'running', internal_ip: '172.16.0.3',
  org_id: 'org_admit', user_id: null, exposed_ports: [8080],
  metadata: { exposures: { '8080': { public: true, has_token: false, generation: 0 } } },
  internal_org: false, deleted_at: null,
});
mock.module('./db/client', () => ({
  ...real,
  sql: (_strings: TemplateStringsArray, ...values: unknown[]) => {
    const full = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    return Promise.resolve([row(full)]);
  },
  db: { execute: () => Promise.resolve([]) },
}));

const { proxySandboxRequest, resolveSandboxWebSocketUpgrade } = await import('./sandboxProxy');
const { proxyAdmissionStats } = await import('./proxyAdmission');
const { bodyBudgetStats } = await import('./bodyBudget');

afterAll(() => edge.stop(true));

// Preview ids are ULID-shaped (sandboxProxy.isSandboxShortId): the short names below are padded to one.
const hostFor = (short: string) => `8080-${short.padEnd(26, '0')}.eu-west.sbx-admit.example`;
const get = (short: string) => proxySandboxRequest(new Request(`http://${hostFor(short)}/events`, { headers: { host: hostFor(short) } }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openStream(short: string) {
  const res = await get(short);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  return reader;
}

test('one sandbox at its cap is refused immediately; other sandboxes are still served', async () => {
  const a1 = await openStream('01aaaa');
  const a2 = await openStream('01aaaa');
  expect(proxyAdmissionStats()).toMatchObject({ active: 2, busiestSandbox: 2 });
  expect(bodyBudgetStats().activeTransfers).toBe(0);

  const dialsBefore = accepted;
  const t0 = performance.now();
  const refused = await get('01aaaa');
  expect(performance.now() - t0).toBeLessThan(500);
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect(await refused.text()).toContain('proxy-overloaded');
  await sleep(20);
  expect(accepted).toBe(dialsBefore);   // refused before any upstream contact
  expect(proxyAdmissionStats()).toMatchObject({ refusedSandboxCap: 1 });

  // A different sandbox is unaffected.
  const b1 = await openStream('01bbbb');
  expect(proxyAdmissionStats()).toMatchObject({ active: 3, sandboxes: 2 });
  expect(bodyBudgetStats().activeTransfers).toBe(0);

  // A WebSocket upgrade for the saturated sandbox is not an HTTP response slot.
  const ws = await resolveSandboxWebSocketUpgrade(new Request(`http://${hostFor('01aaaa')}/ws`, {
    headers: { host: hostFor('01aaaa'), upgrade: 'websocket', connection: 'upgrade' },
  }));
  expect(ws.kind).toBe('upgrade');
  expect(proxyAdmissionStats().active).toBe(3);

  // A client that goes away gives its slot back, and the sandbox is served again.
  await a1.cancel();
  for (let i = 0; i < 50 && proxyAdmissionStats().active !== 2; i++) await sleep(10);
  expect(proxyAdmissionStats().active).toBe(2);
  const a3 = await openStream('01aaaa');

  for (const r of [a2, a3, b1]) await r.cancel();
  for (let i = 0; i < 50 && proxyAdmissionStats().active !== 0; i++) await sleep(10);
  expect(proxyAdmissionStats()).toMatchObject({ active: 0, sandboxes: 0 });
});

test('the process cap refuses a flood spread across many sandboxes', async () => {
  const held = [];
  for (const short of ['01c1', '01c1', '01c2', '01c2', '01c3', '01c3']) held.push(await openStream(short));
  const refused = await get('01c4');
  expect(refused.status).toBe(503);
  expect(await refused.text()).toContain('proxy-overloaded');
  for (const r of held) await r.cancel();
  for (let i = 0; i < 50 && proxyAdmissionStats().active !== 0; i++) await sleep(10);
  expect(proxyAdmissionStats().active).toBe(0);
  await (await openStream('01c4')).cancel();
});
