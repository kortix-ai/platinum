// The HTTP preview path resets a sandbox's idle clock (last_activity_at, read
// by the reconciler's auto-stop) only for a response the host edge let
// through. It used to touch before the edge had judged the port and token, so
// anonymous requests to a port the sandbox never exposed (the edge answers 404
// port-not-exposed / token-required with x-pt-edge-verdict) kept any sandbox
// from auto-stopping, and billing. A guest response, and a response from an
// edge too old to mark either case, still count.
//
// Run on its own (CI does: xargs -n1 bun test): the env and module mock are process-global.
import { afterAll, expect, mock, test } from 'bun:test';
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);

process.env.PT_SBX_DOMAIN = 'sbx-idle.example';
const REPLIES: Record<string, string> = {
  '/unexposed': 'HTTP/1.1 404 Not Found\r\nx-pt-edge-verdict: port-not-exposed\r\ncontent-length: 2\r\n\r\nno',
  '/token': 'HTTP/1.1 404 Not Found\r\nx-pt-edge-verdict: token-required\r\ncontent-length: 2\r\n\r\nno',
  '/guest-down': 'HTTP/1.1 502 Bad Gateway\r\nx-pt-edge-verdict: upstream-unreachable\r\ncontent-length: 2\r\n\r\nno',
  '/served': 'HTTP/1.1 200 OK\r\nx-pt-edge-served: 1\r\ncontent-length: 2\r\n\r\nok',
  '/served-stream': 'HTTP/1.1 200 OK\r\nx-pt-edge-served: 1\r\ntransfer-encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n',
  '/legacy': 'HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok',
};
const edge = Bun.listen({
  hostname: '127.0.0.1', port: 0,
  socket: {
    data(s, chunk) {
      const path = Buffer.from(chunk).toString('latin1').split(' ')[1] ?? '/';
      s.write(REPLIES[path] ?? REPLIES['/unexposed']);
      s.end();
    },
    error() {},
  },
});
process.env.PT_EDGE_PORT = String(edge.port);
afterAll(() => edge.stop(true));

let touches = 0;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: (_s: TemplateStringsArray, ...values: unknown[]) => {
    const id = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    return Promise.resolve([{ sbx_id: id, public_ip: '127.0.0.1', state: 'running', internal_ip: '172.16.0.3', org_id: 'org_idle',
      user_id: null, exposed_ports: [8080], metadata: { exposures: {} }, internal_org: false, deleted_at: null, auto_resume: true }]);
  },
  // touchActivity's UPDATE ... SET last_activity_at is the only db.execute on this path.
  db: { execute: () => { touches++; return Promise.resolve([]); } },
}));
const { proxySandboxRequest } = await import('./sandboxProxy');

// A fresh sandbox per request: touchActivity writes at most once per sandbox per 30 s.
let n = 0;
async function touchesFor(path: string, port = 3000): Promise<number> {
  const id = `01dd${String(++n).padStart(4, '0')}`.padEnd(26, '0');   // ULID-shaped (isSandboxShortId)
  const host = `${port}-${id}.eu-west.sbx-idle.example`;
  const before = touches;
  const res = await proxySandboxRequest(new Request(`http://${host}${path}`, { headers: { host, 'x-pt-peer-ip': '198.51.100.9' } }));
  expect(res.status).toBe(Number(REPLIES[path].split(' ')[1]));   // the edge's answer, not one of the proxy's own
  await res.text();
  return touches - before;
}

test('an edge verdict (port-not-exposed, token-required) does not reset the idle clock', async () => {
  expect(await touchesFor('/unexposed', 9999)).toBe(0);
  expect(await touchesFor('/token')).toBe(0);
});

test('neither does a failure the edge answered itself', async () => {
  expect(await touchesFor('/guest-down')).toBe(0);
});

test('a guest response does, with or without a body', async () => {
  expect(await touchesFor('/served')).toBe(1);
  expect(await touchesFor('/served-stream')).toBe(1);
});

test('so does a response from an edge that marks neither case', async () => {
  expect(await touchesFor('/legacy')).toBe(1);
});
