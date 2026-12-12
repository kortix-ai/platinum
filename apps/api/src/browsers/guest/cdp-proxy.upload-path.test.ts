// The CDP proxy's upload paths (cdp-proxy.cjs AGENT_COMPAT, image.ts AGENT_COMPAT_ENV): with it on, a
// DOM.setFileInputFiles that names a path that is not a readable file on the browser's machine is answered
// with an error naming the path and how to put the file there, and never reaches Chromium (which would
// set a 0-byte file under that name and answer success). Existing files pass. Off (the default), every
// call passes as before. The proxies run as the guest runs them (node, their own processes), between a
// raw WebSocket client and a scripted Chromium that records every message it is sent.

import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: any };

const TYPES: Record<string, string> = { T: 'page', F: 'iframe', W: 'worker' };
let seen: Msg[] = [];
const keepers = new WeakSet<object>(), spoke = new WeakSet<object>();

const fake: Server<undefined> = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, server): Response | undefined {
    if (new URL(req.url).pathname === '/json/version') {
      return Response.json({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${fake.port}/devtools/browser/fake-id` });
    }
    return server.upgrade(req) ? undefined : new Response('', { status: 404 });
  },
  websocket: {
    message(ws: ServerWebSocket<undefined>, data) {
      const m = JSON.parse(String(data)) as Msg;
      // The proxy's page keeper (part 5) opens a discovery session of its own: not a client's.
      if (!spoke.has(ws)) { spoke.add(ws); if (m.method === 'Target.setDiscoverTargets' && !m.sessionId) keepers.add(ws); }
      if (keepers.has(ws)) return void ws.send(JSON.stringify({ id: m.id, result: {} }));
      seen.push(m);
      if (m.method === 'Target.attachToTarget') {
        const t = m.params.targetId as string, sessionId = `S-${t}`;
        ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId: t, type: TYPES[t], url: 'https://a.example/' }, waitingForDebugger: false } }));
        return void ws.send(JSON.stringify({ id: m.id, result: { sessionId } }));
      }
      ws.send(JSON.stringify({ id: m.id, result: {}, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
    },
  },
});

const PORT = 29100 + Math.floor(Math.random() * 2000);
const spawn = (port: number, extra: Record<string, string>) => Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '',
    PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CONSOLE_EVENTS_FILE: '/nonexistent', ...extra },
  stdout: 'ignore', stderr: 'inherit',
});
// The flag on (the create put PT_BROWSER_AGENT_COMPAT=1 in the env), and a browser without it.
const on = spawn(PORT, { PT_BROWSER_AGENT_COMPAT: '1' });
const off = spawn(PORT + 1, {});
afterAll(() => { on.kill(9); off.kill(9); fake.stop(true); });
beforeEach(() => { seen = []; });

async function client(port: number) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 100 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(`ws://127.0.0.1:${port}/`); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  const got: Msg[] = [];
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)); got.push(m); if (m.id !== undefined) pend.get(m.id)?.(m); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  /** A command written as Python's json.dumps writes it (a space after each ':' and ','). */
  const spaced = (method: string, params: object, sessionId: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r);
    w!.send(JSON.stringify({ id: i, method, params, sessionId }).replace(/":/g, '": ').replace(/,"/g, ', "'));
  });
  const attach = async (targetId: string) => (await send('Target.attachToTarget', { targetId, flatten: true })).result.sessionId as string;
  return { got, send, spaced, attach, close: () => w!.close() };
}
const dir = mkdtempSync(join(tmpdir(), 'pt-upload-'));
const real = join(dir, 'report.pdf');
writeFileSync(real, '%PDF-1.4 test');
mkdirSync(join(dir, 'folder'));
const uploads = () => seen.filter((m) => m.method === 'DOM.setFileInputFiles');

test("a path missing on the browser's machine is refused with the way to put it there; Chromium never sees the call", async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  const r = await c.send('DOM.setFileInputFiles', { files: ['/home/agent/work/up.txt'], backendNodeId: 7 }, s);
  expect(r.result).toBeUndefined();
  expect(r.sessionId).toBe(s);
  expect(r.error.code).toBe(-32000);
  expect(r.error.message).toContain('DOM.setFileInputFiles: "/home/agent/work/up.txt" is not a file on the browser\'s machine');
  expect(r.error.message).toContain('PUT /v1/sandboxes/{sandbox_id}/files?path=');
  expect(uploads()).toEqual([]);
  c.close();
});

test('an existing file passes; a directory, one missing file among several, or a non-string is refused', async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  const ok = await c.send('DOM.setFileInputFiles', { files: [real], nodeId: 3 }, s);
  expect(ok.error).toBeUndefined();
  expect(uploads().map((m) => m.params.files)).toEqual([[real]]);
  for (const files of [[join(dir, 'folder')], [real, join(dir, 'missing.txt')], [42]]) {
    const r = await c.send('DOM.setFileInputFiles', { files, nodeId: 3 }, s);
    expect(r.error?.code).toBe(-32000);
  }
  expect(uploads()).toHaveLength(1);
  // An empty list clears the input in Chromium: nothing to check.
  await c.send('DOM.setFileInputFiles', { files: [], nodeId: 3 }, s);
  expect(uploads()).toHaveLength(2);
  c.close();
});

test("a call spaced as Python's json.dumps writes it is checked the same; a method named inside a string is not one", async () => {
  const c = await client(PORT);
  const s = await c.attach('T');
  const r = await c.spaced('DOM.setFileInputFiles', { files: ['/nope/a.txt'], nodeId: 1 }, s);
  expect(r.error?.code).toBe(-32000);
  await c.send('Runtime.evaluate', { expression: '"DOM.setFileInputFiles"' }, s);
  expect(seen.filter((m) => m.method === 'Runtime.evaluate')).toHaveLength(1);
  c.close();
});

test('without the flag every upload passes to Chromium as before', async () => {
  const c = await client(PORT + 1);
  const s = await c.attach('T');
  const r = await c.send('DOM.setFileInputFiles', { files: ['/home/agent/work/up.txt'], nodeId: 1 }, s);
  expect(r.error).toBeUndefined();
  expect(uploads().map((m) => m.params.files)).toEqual([['/home/agent/work/up.txt']]);
  c.close();
});
