// A MESSAGE ON AN OPEN PREVIEW WEBSOCKET IS ACTIVITY.
//
// The idle clock (last_activity_at, read by the reconciler's auto-stop) was
// reset by a preview WebSocket's upgrade and never again. An agent driving a
// Platinum Browser over one long CDP connection (/v1/browsers, port 3000) sends
// only frames after it connects, so the browser was paused mid-task
// auto_stop_minutes after the connect, and a headless browser restored from the
// warm template lost its open tabs with it.
//
// What counts now: every message the client sends, written at most once per
// sandbox per 30 s (touchActivity). What does not: anything on a connection
// that said it is plumbing (x-pt-activity: none, the ptxp link's /link, /ports
// and /mux; prod 2026-10-28), and messages the guest sends to the client.
//
// Run on its own (CI does: one bun process per file): env and module mocks are process-global.
import { afterAll, afterEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { ServerWebSocket } from 'bun';
import { __setConfigLoadedForTest } from './config';
__setConfigLoadedForTest(true);   // the request meter admits nothing before the config is read (wsmeter.test.ts)

process.env.PT_SBX_DOMAIN = 'sbx-wsact.example';
process.env.PT_EDGE_ROUTE_HINTS = 'off';   // no signed hint needed: the fake edge reads nothing

// The host edge: accepts every upgrade, records what the client sent, and can
// push messages to the client as a guest would.
const edgeGot: string[] = [];
const edgeByPath = new Map<string, ServerWebSocket<{ path: string }>>();
const edge = Bun.serve<{ path: string }>({
  hostname: '127.0.0.1', port: 0,
  fetch(req, srv) {
    const path = new URL(req.url).pathname;
    return srv.upgrade(req, { data: { path } }) ? undefined : new Response('no upgrade', { status: 500 });
  },
  websocket: {
    open(ws) { edgeByPath.set(ws.data.path, ws); },
    message(_ws, m) { edgeGot.push(String(m)); },
    close(ws) { edgeByPath.delete(ws.data.path); },
  },
});
process.env.PT_EDGE_PORT = String(edge.port);   // read at import
afterAll(() => edge.stop(true));

// touchActivity's write is `UPDATE sandboxes SET last_activity_at = NOW() WHERE id = <id>`:
// counted per sandbox, so nothing else that reaches db.execute can pass for it.
const touches = new Map<string, number>();
const touchesOf = (id: string) => touches.get(id) ?? 0;
const real = await import('./db/client');
mock.module('./db/client', () => ({
  ...real,
  sql: (_s: TemplateStringsArray, ...values: unknown[]) => {
    const id = String(values.find((v) => typeof v === 'string' && v.startsWith('sbx_')) ?? '');
    return Promise.resolve([{
      sbx_id: id, public_ip: '127.0.0.1', state: 'running', internal_ip: '172.16.0.9', org_id: 'org_wsact',
      user_id: null, exposed_ports: [3000], metadata: { exposures: { '3000': { public: true, has_token: false, generation: 0 } } },
      internal_org: false, deleted_at: null, auto_resume: true,
    }]);
  },
  db: {
    execute: (q: any) => {
      const chunks: any[] = q?.queryChunks ?? [];
      const text = chunks.map((c) => (Array.isArray(c?.value) ? c.value.join('') : '')).join('');
      const id = chunks.find((c) => typeof c === 'string' && c.startsWith('sbx_'));
      if (text.includes('SET last_activity_at') && id) touches.set(id, touchesOf(id) + 1);
      return Promise.resolve([]);
    },
  },
}));
const { resolveSandboxWebSocketUpgrade, openSandboxProxyUpstream, forwardSandboxProxyMessage, closeSandboxProxyUpstream, NOT_ACTIVITY_HEADER } =
  await import('./sandboxProxy');

// performance.now(), not Date.now(): setSystemTime moves the latter.
const until = async (cond: () => boolean, what: string, ms = 3000) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
};

const open: any[] = [];
afterEach(() => {
  setSystemTime();   // back to the real clock
  for (const ws of open.splice(0)) closeSandboxProxyUpstream(ws, 1000, 'test done');
});

// A browser's CDP connection, through the same upgrade server.ts serves:
// resolveSandboxWebSocketUpgrade, then Bun.serve's open() with that data.
let n = 0;
async function connect(headers: Record<string, string> = {}, path = '/devtools/browser/wsact'): Promise<{ ws: any; id: string; path: string }> {
  const short = `01ww${String(++n).padStart(4, '0')}`.padEnd(26, '0');   // ULID-shaped (isSandboxShortId)
  const host = `3000-${short}.eu-west.sbx-wsact.example`;
  path = `${path}/${n}`;
  const r = await resolveSandboxWebSocketUpgrade(new Request(`http://${host}${path}`, {
    headers: {
      host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'x-pt-peer-ip': '198.51.100.7', ...headers,
    },
  }));
  if (r.kind !== 'upgrade') throw new Error(`not an upgrade: ${r.response.status} ${await r.response.text()}`);
  const ws: any = {
    data: r.data, sent: [] as unknown[], closed: null as null | [number, string],
    send(m: unknown) { this.sent.push(m); return 1; },
    close(code: number, reason: string) { this.closed = [code, reason]; },
    getBufferedAmount() { return 0; },
  };
  openSandboxProxyUpstream(ws);
  open.push(ws);
  await until(() => ws.data.upstream?.readyState === WebSocket.OPEN && edgeByPath.has(path), 'the edge leg to open');
  return { ws, id: r.data.sbxId, path };
}

test('messages on an open preview socket keep resetting the idle clock, one write per sandbox per 30 s', async () => {
  const t0 = Date.now();
  setSystemTime(t0);
  const { ws, id } = await connect();
  expect(touchesOf(id)).toBe(1);   // the upgrade, as before

  forwardSandboxProxyMessage(ws, '{"id":1,"method":"Page.navigate"}');
  expect(touchesOf(id)).toBe(1);   // inside 30 s of the last write: no second UPDATE

  setSystemTime(t0 + 31_000);
  for (let i = 0; i < 100; i++) forwardSandboxProxyMessage(ws, `{"id":${i + 2},"method":"Runtime.evaluate"}`);
  expect(touchesOf(id)).toBe(2);   // a hundred messages, one write

  setSystemTime(t0 + 62_000);
  forwardSandboxProxyMessage(ws, new TextEncoder().encode('{"id":200,"method":"Input.dispatchKeyEvent"}'));
  expect(touchesOf(id)).toBe(3);   // binary frames count too

  // The relay is unchanged: every message still reaches the edge.
  await until(() => edgeGot.filter((m) => m.includes('"method"')).length >= 102, 'the messages at the edge');
});

test('a plumbing connection (the ptxp link) resets the idle clock by neither its upgrade nor its messages', async () => {
  const t0 = Date.now();
  setSystemTime(t0);
  const { ws, id } = await connect({ [NOT_ACTIVITY_HEADER]: 'none' }, '/mux');
  for (const dt of [0, 31_000, 62_000, 93_000]) {
    setSystemTime(t0 + dt);
    forwardSandboxProxyMessage(ws, 'mux frame');
  }
  expect(touchesOf(id)).toBe(0);
  expect(ws.data.plumbing).toBe(true);   // carried from the upgrade
  await until(() => edgeGot.filter((m) => m === 'mux frame').length >= 4, 'the plumbing frames at the edge');
});

test('an upgrade without the header is not plumbing', async () => {
  const { ws } = await connect();
  expect(ws.data.plumbing).toBe(false);
});

test('messages from the guest to the client do not reset the idle clock', async () => {
  // A CDP session streams events with nobody acting; counting them would keep a
  // browser awake for as long as a forgotten client holds the socket.
  const t0 = Date.now();
  setSystemTime(t0);
  const { ws, id, path } = await connect();
  expect(touchesOf(id)).toBe(1);   // the upgrade
  setSystemTime(t0 + 31_000);
  const guest = edgeByPath.get(path)!;
  for (let i = 0; i < 3; i++) guest.send(`{"method":"Page.frameNavigated","params":{"n":${i}}}`);
  await until(() => ws.sent.length >= 3, 'the guest events at the client');
  expect(touchesOf(id)).toBe(1);
});
