import { afterAll, expect, mock, test } from 'bun:test';

// Proxied responses are admitted per client address too (proxyAdmission.ts,
// PT_PROXY_MAX_PER_IP). With only the process (1024) and per-sandbox (256)
// caps, one address slow-reading four sandboxes held every slot and every
// preview on the CP answered 503. Drives the real handler against a fake edge:
// the address at its cap is refused before any dial, other addresses are
// served, and every way a forward ends gives the address slot back.
//
// Run on its own (CI does: xargs -n1 bun test): env and module mocks are process-global.

process.env.PT_SBX_DOMAIN = 'sbx-ipcap.example';
process.env.PT_PROXY_MAX_ACTIVE_RESPONSES = '16';
process.env.PT_PROXY_MAX_ACTIVE_PER_SANDBOX = '8';
process.env.PT_PROXY_MAX_PER_IP = '3';

const enc = (s: string) => new TextEncoder().encode(s);
let accepted = 0;
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    open() { accepted++; },
    data(s, chunk) {
      const path = Buffer.from(chunk).toString('latin1').split(' ')[1];
      if (path === '/verdict') { s.write(enc('HTTP/1.1 404 Not Found\r\nx-pt-edge-verdict: port-not-exposed\r\ncontent-length: 2\r\n\r\nno')); s.end(); return; }
      if (path === '/empty') { s.write(enc('HTTP/1.1 204 No Content\r\nx-pt-edge-served: 1\r\n\r\n')); s.end(); return; }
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
mock.module('./db/client', () => ({
  ...real,
  sql: (_strings: TemplateStringsArray, ...values: unknown[]) => {
    const id = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    return Promise.resolve([{ sbx_id: id, public_ip: '127.0.0.1', state: 'running', internal_ip: '172.16.0.3',
      org_id: 'org_ipcap', user_id: null, exposed_ports: [8080],
      metadata: { exposures: { '8080': { public: true, has_token: false, generation: 0 } } },
      internal_org: false, deleted_at: null }]);
  },
  db: { execute: () => Promise.resolve([]) },
}));

const { proxySandboxRequest } = await import('./sandboxProxy');
const { proxyAdmissionStats } = await import('./proxyAdmission');
afterAll(() => edge.stop(true));

const hostFor = (short: string) => `8080-${short.padEnd(26, '0')}.eu-west.sbx-ipcap.example`;
const get = (short: string, ip: string, path = '/events', signal?: AbortSignal) =>
  proxySandboxRequest(new Request(`http://${hostFor(short)}${path}`, { headers: { host: hostFor(short), 'x-pt-peer-ip': ip } }), signal);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settled = async () => { for (let i = 0; i < 50 && proxyAdmissionStats().active !== 0; i++) await sleep(10); };

async function openStream(short: string, ip: string) {
  const res = await get(short, ip);
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  expect((await reader.read()).done).toBe(false);
  return reader;
}

test('one address at its cap is refused before any dial, across sandboxes; other addresses are served', async () => {
  const held = [await openStream('01a1', '198.51.100.1'), await openStream('01a2', '198.51.100.1'), await openStream('01a3', '198.51.100.1')];
  expect(proxyAdmissionStats()).toMatchObject({ active: 3, clients: 1, busiestClient: 3 });

  const dialsBefore = accepted;
  const refused = await get('01a4', '198.51.100.1');
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('1');
  expect(await refused.text()).toContain('proxy-overloaded');
  await sleep(20);
  expect(accepted).toBe(dialsBefore);
  expect(proxyAdmissionStats()).toMatchObject({ refusedIpCap: 1, refusedSandboxCap: 0 });

  // Another address, on the very same sandboxes, is unaffected.
  const other = await openStream('01a1', '198.51.100.2');
  expect(proxyAdmissionStats()).toMatchObject({ active: 4, clients: 2 });

  // A client that goes away gives its slot back.
  await held[0].cancel();
  for (let i = 0; i < 50 && proxyAdmissionStats().active !== 3; i++) await sleep(10);
  const again = await openStream('01a4', '198.51.100.1');
  for (const r of [held[1], held[2], again, other]) await r.cancel();
  await settled();
  expect(proxyAdmissionStats()).toMatchObject({ active: 0, clients: 0 });
});

test('an edge verdict, a response without a body and a client gone before the dial all give the slot back', async () => {
  const ip = '198.51.100.3';
  for (let i = 0; i < 5; i++) {
    const v = await get('01b1', ip, '/verdict');
    expect(v.status).toBe(404);
    await v.text();
    const e = await get('01b1', ip, '/empty');
    expect(e.status).toBe(204);
    const ac = new AbortController();
    ac.abort();
    expect((await get('01b1', ip, '/events', ac.signal)).status).toBe(499);
  }
  await settled();
  expect(proxyAdmissionStats()).toMatchObject({ active: 0, clients: 0 });
  // And the address still has its full allowance.
  const held = [await openStream('01b1', ip), await openStream('01b2', ip), await openStream('01b3', ip)];
  for (const r of held) await r.cancel();
  await settled();
  expect(proxyAdmissionStats()).toMatchObject({ active: 0, clients: 0 });
});
