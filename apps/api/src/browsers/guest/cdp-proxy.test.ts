// The CDP proxy's part 4 (cdp-proxy.cjs hide): a client's Runtime.enable on a page, frame or
// worker is answered by the proxy and never reaches Chromium, and the client is told of the
// execution contexts Chromium would have reported. The proxy runs as the guest runs it (node, its
// own process), between a raw WebSocket client and a scripted Chromium that records every message
// it is sent and answers the reads the proxy makes (Page.createIsolatedWorld, Runtime.evaluate,
// DOM.describeNode, DOM.resolveNode) as Chromium does.

import { afterAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { Server, ServerWebSocket } from 'bun';

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: any };

// ── a scripted Chromium ─────────────────────────────────────────────────────

/** Targets by id: their type and URL, and for pages their frames (id -> parent, origin). */
const TARGETS: Record<string, { type: string; url: string; frames?: Record<string, { parent?: string; origin: string }> }> = {
  T: { type: 'page', url: 'https://a.example/', frames: { T: { origin: 'https://a.example' }, F1: { parent: 'T', origin: 'https://b.example' }, F2: { parent: 'F1', origin: 'https://b.example' } } },
  W: { type: 'worker', url: 'https://a.example/w.js' },
  B: { type: 'browser', url: '' },
};
let seen: Msg[] = [];
/** Answers held back this long, by method (to put a client's answer before one of the proxy's). */
let delays: Record<string, number> = {};
/** Whether the page has the proxy's stand-in for a binding where a new document starts. */
let stubHere = false;
let nextScript = 0;
// Every proxy here also keeps a session of its own on this Chromium, its page keeper (cdp-proxy.cjs part 5),
// beside the relay of each client. Each answer goes back on the socket that asked, a session's events on the
// socket that attached it, and an event a test sends with no session to the relay of its client (`chromium`):
// with one socket for everything, a keeper's discovery answer (id 1) reached a client as the answer to its own
// Target.attachToTarget (id 1), which then sent Runtime.enable with no session (about one run in ten; one in
// three on a loaded runner). Keepers' commands are not in `seen`.
let chromium: ServerWebSocket<undefined> | null = null;
const opened: ServerWebSocket<undefined>[] = [];
const keepers = new WeakSet<object>(), spoke = new WeakSet<object>();
const bySession = new Map<string, ServerWebSocket<undefined>>();
let nextContext = 100;
const worlds = new Map<string, number>();      // `${frame} ${name}` -> isolated world id (this document)
const worldFrame = new Map<number, string>();  // isolated world id -> frame
const main = new Map<string, number>();        // frame -> main world id (this document)
const toClient = (o: Msg, to?: ServerWebSocket<undefined>) => (to ?? (o.sessionId ? bySession.get(o.sessionId) : undefined) ?? chromium)!.send(JSON.stringify(o));
const mainOf = (frame: string) => { if (!main.has(frame)) main.set(frame, ++nextContext); return main.get(frame)!; };
/** A new document in a frame: its worlds and main world are new (the frames under it go). */
function newDocument(frame: string) {
  for (const [k, id] of worlds) if (k.startsWith(`${frame} `)) { worlds.delete(k); worldFrame.delete(id); }
  main.delete(frame);
}

function answer(m: Msg, from: ServerWebSocket<undefined>) {
  const p = m.params || {}, reply = (result: object) => {
    const send = () => toClient({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }, from);
    if (delays[m.method!]) setTimeout(send, delays[m.method!]); else send();
  };
  const target = m.sessionId ? TARGETS[m.sessionId.slice(2)] : TARGETS.B;
  switch (m.method) {
    case 'Target.attachToTarget': {
      const t = TARGETS[p.targetId];
      bySession.set(`S-${p.targetId}`, from);
      toClient({ method: 'Target.attachedToTarget', params: { sessionId: `S-${p.targetId}`, targetInfo: { targetId: p.targetId, type: t.type, url: t.url }, waitingForDebugger: false } }, from);
      return reply({ sessionId: `S-${p.targetId}` });
    }
    case 'Page.getFrameTree': {
      const tree = (id: string): object => ({ frame: { id, parentId: target.frames![id].parent, securityOrigin: target.frames![id].origin },
        childFrames: Object.keys(target.frames!).filter((c) => target.frames![c].parent === id).map(tree) });
      return reply({ frameTree: tree(m.sessionId!.slice(2)) });
    }
    case 'Page.createIsolatedWorld': {
      const k = `${p.frameId} ${p.worldName ?? ''}`;
      if (!worlds.has(k)) { worlds.set(k, ++nextContext); worldFrame.set(nextContext, p.frameId); }
      return reply({ executionContextId: worlds.get(k)! });
    }
    case 'Runtime.evaluate':
      if (p.expression === 'self') return reply({ result: { type: 'object', objectId: '-7701.7.1' } });
      if (p.expression === 'document' && worldFrame.has(p.contextId)) return reply({ result: { type: 'object', objectId: `-7701.${p.contextId}.1` } });
      if (/^globalThis\["\w+"\]$/.test(p.expression) && stubHere) {
        return reply({ result: { type: 'function', className: 'Function', objectId: `-7701.${p.contextId}.9`,
          description: 'b(p) { if (p === k) return q.splice(0); if (q.length < 10000) q.push(String(p)); }' } });
      }
      return reply({ result: { type: 'undefined' } });
    case 'Page.addScriptToEvaluateOnNewDocument':
      return reply({ identifier: `script-${++nextScript}` });
    case 'DOM.describeNode': {
      const world = Number(/^-7701\.(\d+)\.1$/.exec(p.objectId)?.[1]);
      if (!worldFrame.has(world)) return toClient({ id: m.id, error: { code: -32000, message: 'Could not find object' }, sessionId: m.sessionId }, from);
      return reply({ node: { nodeType: 9, backendNodeId: 5000 + Object.keys(target.frames!).indexOf(worldFrame.get(world)!) } });
    }
    case 'DOM.resolveNode':
      return reply({ object: { type: 'object', objectId: `-7701.${mainOf(Object.keys(target.frames!)[p.backendNodeId - 5000])}.2` } });
    default:
      return reply({});
  }
}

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
    maxPayloadLength: 64 * 1024 * 1024,
    // The newest socket is taken for a client's relay until its first command shows it is a keeper's.
    open(ws) { opened.push(ws); chromium = ws; },
    message(ws, data) {
      const m = JSON.parse(String(data));
      if (!spoke.has(ws)) {
        spoke.add(ws);
        if (m.method === 'Target.setDiscoverTargets' && !m.sessionId) {
          keepers.add(ws);
          opened.splice(opened.indexOf(ws), 1);
          if (chromium === ws) chromium = opened.at(-1) ?? null;
        }
      }
      if (!keepers.has(ws)) seen.push(m);
      answer(m, ws);
    },
    close(ws) { const i = opened.indexOf(ws); if (i >= 0) opened.splice(i, 1); },
  },
});

// ── the proxy, as the guest runs it ─────────────────────────────────────────

const PORT = 21000 + Math.floor(Math.random() * 8000);
const proxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '' },
  stdout: 'ignore', stderr: 'inherit',
});
// The same proxy for a browser created with console_events (part 4 off).
const CONSOLE_PORT = PORT + 1;
const consoleProxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(CONSOLE_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '', PT_BROWSER_CONSOLE_EVENTS: '1' },
  stdout: 'ignore', stderr: 'inherit',
});
// And one whose console_events comes only from the file the create writes (no env).
const FILE_PORT = PORT + 2;
const markerDir = mkdtempSync(join(tmpdir(), 'pt-console-events-'));
const MARKER = join(markerDir, 'console-events');
const fileProxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(FILE_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_CDP_DOWNLOAD_DIR: '', PT_CONSOLE_EVENTS_FILE: MARKER,
    PT_PROXY_MAX_MESSAGE_DOWN: String(1024 * 1024) },
  stdout: 'ignore', stderr: 'inherit',
});
// And one of a browser created with camouflage wave 4 (PT_BROWSER_CAMO=4, browsers.camo_wave4).
const CAMO4_PORT = PORT + 4;
const camo4Proxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(CAMO4_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_BROWSER_CAMO: '4', PT_CDP_DOWNLOAD_DIR: '' },
  stdout: 'ignore', stderr: 'inherit',
});
// And one of a browser created with PT_BROWSER_HUMAN (browsers that read like a person's, part 6).
const HUMAN_PORT = PORT + 3;
const humanProxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(HUMAN_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_BROWSER_HUMAN: '1', PT_CDP_DOWNLOAD_DIR: '' },
  stdout: 'ignore', stderr: 'inherit',
});
// And one of a browser created with action speed (PT_BROWSER_ACTION_SPEED, flags.browser_action_speed, part 9).
const SPEED_PORT = PORT + 5;
const speedProxy = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
  env: { ...process.env, PT_PROXY_PORT: String(SPEED_PORT), PT_CHROMIUM_PORT: String(fake.port), PT_PROXY_HOST: '127.0.0.1', PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: '/nonexistent', PT_CDP_FILTER_FILE: '/nonexistent', PT_BROWSER_ACTION_SPEED: '1', PT_CDP_DOWNLOAD_DIR: '' },
  stdout: 'ignore', stderr: 'inherit',
});
afterAll(() => { proxy.kill(9); consoleProxy.kill(9); fileProxy.kill(9); humanProxy.kill(9); camo4Proxy.kill(9); speedProxy.kill(9); fake.stop(true); rmSync(markerDir, { recursive: true, force: true }); });

beforeEach(() => { seen = []; worlds.clear(); worldFrame.clear(); main.clear(); delays = {}; stubHere = false; });

/** A client on the proxy: every message it is sent, in order, and send() for its commands. */
async function client(port = PORT) {
  let w: WebSocket | null = null;
  for (let i = 0; i < 100 && !w; i++) {
    w = await new Promise<WebSocket | null>((r) => { const x = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/x`); x.onopen = () => r(x); x.onerror = () => r(null); });
    if (!w) await Bun.sleep(50);
  }
  const got: Msg[] = [];
  const pend = new Map<number, (m: Msg) => void>();
  let id = 0, closed = 0;
  w!.onmessage = (e) => { const m = JSON.parse(String(e.data)); got.push(m); if (m.id !== undefined) pend.get(m.id)?.(m); };
  w!.onclose = (e) => { closed = e.code; };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w!.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const created = () => got.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  return { got, send, created, raw: (o: Msg) => w!.send(JSON.stringify(o)), closed: () => closed, close: () => w!.close() };
}
const settle = () => Bun.sleep(150);
const until = async (f: () => boolean, ms = 1500) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(10); return f(); };
const sentToChromium = (method: string) => seen.filter((m) => m.method === method);

test("a page's Runtime.enable never reaches Chromium; the client hears of every frame's main world first", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  const r = await c.send('Runtime.enable', {}, sessionId);
  expect(r).toEqual({ id: 2, result: {}, sessionId });
  expect(sentToChromium('Runtime.enable')).toEqual([]);
  // Each frame's main world, with the id Chromium has for it, before the answer.
  const ids = Object.fromEntries(['T', 'F1', 'F2'].map((f) => [f, main.get(f)]));
  expect(c.created().sort((a, b) => a.id - b.id)).toEqual(['T', 'F1', 'F2'].map((f) => ({
    id: ids[f], origin: TARGETS.T.frames![f].origin, name: '', auxData: { isDefault: true, type: 'default', frameId: f },
  })).sort((a, b) => a.id! - b.id!));
  expect(c.got.findIndex((m) => m.id === 2)).toBeGreaterThan(c.got.findLastIndex((m) => m.method === 'Runtime.executionContextCreated'));
  // Read without the Runtime domain: a world of the proxy's own (the client named none yet).
  expect(sentToChromium('Page.createIsolatedWorld').map((m) => m.params.worldName)).toEqual(['__pt_world__', '__pt_world__', '__pt_world__']);
  // Enabled again: answered, nothing told twice.
  await c.send('Runtime.enable', {}, sessionId);
  expect(c.created()).toHaveLength(3);
  c.close();
});

test("a navigation clears the session's contexts before it is told, then tells the new document's worlds, each with the client's bindings", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: 'util' }, sessionId);
  await c.send('Runtime.addBinding', { name: 'everywhere' }, sessionId);
  await c.send('Runtime.addBinding', { name: 'utilOnly', executionContextName: 'util' }, sessionId);
  await c.send('Runtime.enable', {}, sessionId);
  await settle();
  const before = c.got.length;
  newDocument('T'); newDocument('F1'); newDocument('F2');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/next', securityOrigin: 'https://a.example' }, type: 'Navigation' }, sessionId });
  await settle();
  const after = c.got.slice(before);
  expect(after.slice(0, 2).map((m) => m.method)).toEqual(['Runtime.executionContextsCleared', 'Page.frameNavigated']);
  const told = after.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  const util = worlds.get('T util')!;
  expect(told).toEqual([
    { id: main.get('T'), origin: 'https://a.example', name: '', auxData: { isDefault: true, type: 'default', frameId: 'T' } },
    { id: util, origin: 'https://a.example', name: 'util', auxData: { isDefault: false, type: 'isolated', frameId: 'T' } },
  ]);
  // The bindings Chromium adds to new contexts only with Runtime on, added by the proxy first.
  const added = sentToChromium('Runtime.addBinding').filter((m) => m.params.executionContextId !== undefined).map((m) => [m.params.name, m.params.executionContextId]);
  expect(added).toContainEqual(['everywhere', main.get('T')]);
  expect(added).toContainEqual(['everywhere', util]);
  expect(added).toContainEqual(['utilOnly', util]);
  expect(added).not.toContainEqual(['utilOnly', main.get('T')]);
  const lastAdd = seen.findLastIndex((m) => m.method === 'Runtime.addBinding');
  expect(lastAdd).toBeGreaterThan(-1);
  c.close();
});

/** A page session with a named world (Playwright's utility world: addScriptToEvaluateOnNewDocument with a worldName)
 *  and Runtime on, its first document's contexts told; then a new document whose main world's reads Chromium answers
 *  `describeMs` late (a page still loading). Returns the contexts told for the new document, as they come. */
async function newDocumentWithBusyPage(port: number, describeMs: number) {
  const c = await client(port);
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: 'util' }, sessionId);
  await c.send('Runtime.enable', {}, sessionId);
  await settle();
  const before = c.got.length;
  newDocument('T'); newDocument('F1'); newDocument('F2');
  delays = { 'DOM.describeNode': describeMs };
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/next', securityOrigin: 'https://a.example' }, type: 'Navigation' }, sessionId });
  const told = () => c.got.slice(before).filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  return { c, sessionId, told };
}

test("action speed: a new document's named world is told once Chromium names it, while the main world's reads still wait on a busy page", async () => {
  const { c, told } = await newDocumentWithBusyPage(SPEED_PORT, 400);
  // The named world first, the main world once its reads are answered (held 400 ms), and nothing told twice.
  expect(await until(() => told().length > 1, 1500)).toBe(true);
  expect(told()).toEqual([
    { id: worlds.get('T util'), origin: 'https://a.example', name: 'util', auxData: { isDefault: false, type: 'isolated', frameId: 'T' } },
    { id: main.get('T'), origin: 'https://a.example', name: '', auxData: { isDefault: true, type: 'default', frameId: 'T' } },
  ]);
  await settle();
  expect(told()).toHaveLength(2);
  c.close();
});

test("without action speed a new document's worlds are all told after the main world's reads, the main world first", async () => {
  const { c, told } = await newDocumentWithBusyPage(PORT, 400);
  await Bun.sleep(250);
  expect(told()).toEqual([]);
  expect(await until(() => told().length > 1, 1500)).toBe(true);
  expect(told().map((x) => x.name)).toEqual(['', 'util']);
  c.close();
});

test("action speed: a named world is not told for a document already gone when Chromium names it", async () => {
  const c = await client(SPEED_PORT);
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Page.addScriptToEvaluateOnNewDocument', { source: '', worldName: 'util' }, sessionId);
  await c.send('Runtime.enable', {}, sessionId);
  await settle();
  const before = c.got.length;
  newDocument('T');
  delays = { 'Page.createIsolatedWorld': 200 };
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/1', securityOrigin: 'https://a.example' }, type: 'Navigation' }, sessionId });
  await Bun.sleep(50);
  // A second document before Chromium answered for the first one's world: only the second's worlds are told.
  newDocument('T');
  delays = {};
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/2', securityOrigin: 'https://a.example' }, type: 'Navigation' }, sessionId });
  await Bun.sleep(400);
  const told = c.got.slice(before).filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context);
  expect(told.filter((x) => x.name === 'util').map((x) => x.id)).toEqual([worlds.get('T util')]);
  expect(told.filter((x) => x.auxData.isDefault).map((x) => x.id)).toEqual([main.get('T')]);
  c.close();
});

test("the client's own Page.createIsolatedWorld is told as a context before its answer, and only once", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  const n = c.got.length;
  const r = await c.send('Page.createIsolatedWorld', { frameId: 'F1', worldName: 'mine', grantUniveralAccess: true }, sessionId);
  const id = r.result.executionContextId;
  const told = c.got.slice(n);
  expect(told.map((m) => m.method ?? 'answer')).toEqual(['Runtime.executionContextCreated', 'answer']);
  expect(told[0].params.context).toEqual({ id, origin: 'https://b.example', name: 'mine', auxData: { isDefault: false, type: 'isolated', frameId: 'F1' } });
  await c.send('Page.createIsolatedWorld', { frameId: 'F1', worldName: 'mine' }, sessionId);
  expect(c.created().filter((x) => x.id === id)).toHaveLength(1);
  c.close();
});

test("a frame's navigation and detach end the contexts of that frame and the frames under it, no others", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  const [t, f1, f2] = ['T', 'F1', 'F2'].map((f) => main.get(f)!);
  let n = c.got.length;
  newDocument('F1'); newDocument('F2');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'F1', parentId: 'T', url: 'https://b.example/2', securityOrigin: 'https://b.example' }, type: 'Navigation' }, sessionId });
  await settle();
  let after = c.got.slice(n);
  expect(after.filter((m) => m.method === 'Runtime.executionContextDestroyed').map((m) => m.params.executionContextId).sort()).toEqual([f1, f2].sort());
  expect(after.some((m) => m.method === 'Runtime.executionContextsCleared')).toBe(false);
  const f1New = main.get('F1')!;
  expect(after.filter((m) => m.method === 'Runtime.executionContextCreated').map((m) => m.params.context.id)).toEqual([f1New]);
  n = c.got.length;
  toClient({ method: 'Page.frameDetached', params: { frameId: 'F1', reason: 'remove' }, sessionId });
  await settle();
  after = c.got.slice(n);
  expect(after.map((m) => m.method)).toEqual(['Runtime.executionContextDestroyed', 'Page.frameDetached']);
  expect(after[0].params).toEqual({ executionContextId: f1New });
  expect(c.created().map((x) => x.id)).toContain(t);
  c.close();
});

test("a worker's context is its global's, with no frame", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'W', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(sentToChromium('Runtime.enable')).toEqual([]);
  expect(sentToChromium('Runtime.evaluate').map((m) => m.params.expression)).toEqual(['self']);
  expect(c.created()).toEqual([{ id: 7, origin: 'https://a.example/w.js', name: '' }]);
  c.close();
});

test('Runtime.disable is answered by the proxy too, and nothing more is told after it', async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(await c.send('Runtime.disable', {}, sessionId)).toEqual({ id: 3, result: {}, sessionId });
  expect(sentToChromium('Runtime.disable')).toEqual([]);
  const n = c.got.length;
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/3', securityOrigin: 'https://a.example' } }, sessionId });
  await settle();
  expect(c.got.slice(n).map((m) => m.method)).toEqual(['Page.frameNavigated']);
  c.close();
});

test("Runtime.enable on any other target, or on none, goes to Chromium; so does every other command, as the client sent it", async () => {
  const c = await client();
  await c.send('Runtime.enable');
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'B', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  expect(sentToChromium('Runtime.enable')).toEqual([{ id: 1, method: 'Runtime.enable', params: {} }, { id: 3, method: 'Runtime.enable', params: {}, sessionId }]);
  expect(c.created()).toEqual([]);
  c.close();
});

test("PT_BROWSER_HUMAN: a client's mouse event with no force reaches Chromium with a mouse's (0.5); a force, a pen, a touch or a key goes as sent; without it every one goes as sent", async () => {
  // Chromium's PointerEvent.pressure is the event's force while a button is held, and a CDP mouse
  // event's force defaults to 0: every client click read pressure 0 on pointerdown, a real mouse 0.5.
  const press = { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1 };
  const events = (sessionId: string) => [
    [press, sessionId], [{ type: 'mouseMoved', x: 11, y: 21, pointerType: 'mouse' }, sessionId],
    [{ type: 'mouseReleased', x: 11, y: 21, button: 'left', clickCount: 1 }, undefined],
    [{ ...press, force: 0.25 }, sessionId], [{ ...press, force: 0 }, sessionId], [{ ...press, pointerType: 'pen' }, sessionId],
  ] as [object, string | undefined][];
  const drive = async (port: number) => {
    seen = [];
    const c = await client(port);
    const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
    for (const [params, s] of events(sessionId)) await c.send('Input.dispatchMouseEvent', params, s);
    await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 1, y: 2 }] }, sessionId);
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' }, sessionId);
    c.close();
    return sessionId;
  };
  const on = await drive(HUMAN_PORT);
  expect(sentToChromium('Input.dispatchMouseEvent').map((m) => [m.params, m.sessionId])).toEqual([
    [{ ...press, force: 0.5 }, on],
    [{ type: 'mouseMoved', x: 11, y: 21, pointerType: 'mouse', force: 0.5 }, on],
    [{ type: 'mouseReleased', x: 11, y: 21, button: 'left', clickCount: 1, force: 0.5 }, undefined],
    [{ ...press, force: 0.25 }, on], [{ ...press, force: 0 }, on], [{ ...press, pointerType: 'pen' }, on],
  ]);
  // Each with the client's own id, answered as Chromium answers it.
  expect(sentToChromium('Input.dispatchMouseEvent').map((m) => m.id)).toEqual([2, 3, 4, 5, 6, 7]);
  expect(sentToChromium('Input.dispatchTouchEvent')[0].params).toEqual({ type: 'touchStart', touchPoints: [{ x: 1, y: 2 }] });
  expect(sentToChromium('Input.dispatchKeyEvent')[0].params).toEqual({ type: 'keyDown', key: 'a' });
  // Without PT_BROWSER_HUMAN: every event as the client sent it.
  const off = await drive(PORT);
  expect(sentToChromium('Input.dispatchMouseEvent').map((m) => [m.params, m.sessionId])).toEqual(events(off));
});

test('a browser created with console_events: Runtime.enable reaches Chromium as sent, and its console messages and page errors reach the client', async () => {
  const c = await client(CONSOLE_PORT);
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  await c.send('Runtime.disable', {}, sessionId);
  expect(seen.filter((m) => m.method?.startsWith('Runtime.'))).toEqual([
    { id: 2, method: 'Runtime.enable', params: {}, sessionId }, { id: 3, method: 'Runtime.disable', params: {}, sessionId }]);
  // The proxy reads nothing and tells nothing of its own.
  expect(seen.some((m) => ['Page.getFrameTree', 'Page.createIsolatedWorld', 'DOM.resolveNode'].includes(m.method!))).toBe(false);
  const consoleCall = { type: 'log', args: [{ type: 'string', value: 'hello' }], executionContextId: 1, timestamp: 1 };
  const pageError = { timestamp: 2, exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0 } };
  toClient({ method: 'Runtime.consoleAPICalled', params: consoleCall, sessionId });
  toClient({ method: 'Runtime.exceptionThrown', params: pageError, sessionId });
  await settle();
  expect(c.got.filter((m) => m.method?.startsWith('Runtime.'))).toEqual([
    { method: 'Runtime.consoleAPICalled', params: consoleCall, sessionId }, { method: 'Runtime.exceptionThrown', params: pageError, sessionId }]);
  c.close();
});

test("Playwright's setContent message is told by the proxy before its call runs, on a session whose Runtime it answers", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  const TAG = '--playwright--set--content--0123456789abcdef0123456789abcdef--';
  // As Playwright's frame.setContent sends it: in the utility world, the tag among the arguments.
  const setContent = (ctx: number) => ({ objectId: `-7701.${ctx}.3`, functionDeclaration: '(utilityScript, ...args) => {}', returnByValue: true,
    arguments: [{ objectId: `-7701.${ctx}.3` }, { value: { o: [{ k: 'html', v: { s: '<p>x</p>' } }, { k: 'tag', v: { s: TAG } }] } }] });
  // Without Runtime enabled the client hears nothing of it, as from Chromium.
  await c.send('Runtime.callFunctionOn', setContent(41), sessionId);
  expect(c.got.some((m) => m.method === 'Runtime.consoleAPICalled')).toBe(false);
  await c.send('Runtime.enable', {}, sessionId);
  const n = c.got.length;
  const r = await c.send('Runtime.callFunctionOn', setContent(41), sessionId);
  const after = c.got.slice(n);
  expect(after.map((m) => m.method ?? 'answer')).toEqual(['Runtime.consoleAPICalled', 'answer']);
  expect(after[0]).toMatchObject({ method: 'Runtime.consoleAPICalled', sessionId,
    params: { type: 'debug', args: [{ type: 'string', value: TAG }], executionContextId: 41 } });
  expect(r.id).toBe(after[1].id);
  // The call itself reaches Chromium as the client sent it.
  expect(seen.filter((m) => m.method === 'Runtime.callFunctionOn').map((m) => m.params)).toEqual([setContent(41), setContent(41)]);
  c.close();
});

test("Playwright 1.66's setContent, its tag a string literal in the code, is told as 1.65's, its tag an argument (#5370)", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Runtime.enable', {}, sessionId);
  // Both as captured from the two releases' frame.setContent over CDP (pw:protocol), html with
  // quoted tag-shaped strings of its own, one at its end: only the call's own tag is told.
  const html = '<h1 title="--playwright--set--content--not-mine--">hello</h1> "--playwright--set--content--nor-mine--';
  const fn = '({ html: html2, tag: tag2 }) => {\n  document.open();\n  console.debug(tag2);\n  document.write(html2);\n  document.close();\n}';
  const TAG165 = '--playwright--set--content--97744273912614a7e86fed1210c1b245--';
  const TAG166 = '--playwright--set--content--d0b0df4dc9f0d3e494dff27341718781--';
  const pw165 = { functionDeclaration: '(utilityScript, ...args) => utilityScript.evaluate(...args)', objectId: '-7701.42.1',
    arguments: [{ objectId: '-7701.42.1' }, { value: true }, { value: true }, { value: fn }, { value: 1 },
      { value: { o: [{ k: 'html', v: html }, { k: 'tag', v: TAG165 }], id: 1 } }],
    returnByValue: true, awaitPromise: true, userGesture: true };
  // 1.66 writes the serialized arguments into the code: on the wire the tag reads \"<tag>\".
  const pw166 = { functionDeclaration: `(utilityScript, ...handles) => utilityScript.evaluate(true, true, ${JSON.stringify(fn)}, [${JSON.stringify(['o', 'html', html, 'tag', TAG166])}], handles)`,
    objectId: '-7701.43.1', arguments: [{ objectId: '-7701.43.1' }], returnByValue: true, awaitPromise: true, userGesture: true };
  expect(JSON.stringify(pw166)).toContain(`\\"${TAG166}\\"`);
  for (const [params, tag, ctx] of [[pw165, TAG165, 42], [pw166, TAG166, 43]] as const) {
    const n = c.got.length;
    const r = await c.send('Runtime.callFunctionOn', params, sessionId);
    const after = c.got.slice(n);
    expect(after.map((m) => m.method ?? 'answer')).toEqual(['Runtime.consoleAPICalled', 'answer']);
    expect(after[0]).toMatchObject({ method: 'Runtime.consoleAPICalled', sessionId,
      params: { type: 'debug', args: [{ type: 'string', value: tag }], executionContextId: ctx } });
    expect(r.id).toBe(after[1].id);
  }
  // Each call reaches Chromium as the client sent it.
  expect(sentToChromium('Runtime.callFunctionOn').map((m) => m.params)).toEqual([pw165, pw166]);
  c.close();
});

test("a binding for every context has a stand-in from each new document's start, whose calls are made once the binding replaces it", async () => {
  const c = await client();
  const { result: { sessionId } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await c.send('Page.enable', {}, sessionId);
  await c.send('Runtime.enable', {}, sessionId);
  await c.send('Runtime.addBinding', { name: 'b' }, sessionId);
  await settle();
  const script = seen.find((m) => m.method === 'Page.addScriptToEvaluateOnNewDocument')!;
  expect(script.id).toBeGreaterThan(2e9);
  expect(script.params.source).toContain('n = "b"');
  expect(script.params.source).toContain('q.splice(0)');
  // A new document: the stand-in is read, the binding put in its place, then its queue flushed.
  stubHere = true;
  seen = [];
  newDocument('T'); newDocument('F1'); newDocument('F2');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/2', securityOrigin: 'https://a.example' } }, sessionId });
  await settle();
  const t = main.get('T')!;
  const steps = seen.filter((m) => m.params?.executionContextId === t || m.params?.contextId === t || m.params?.objectId === `-7701.${t}.9`)
    .map((m) => [m.method, m.params.expression ?? m.params.name ?? m.params.functionDeclaration?.slice(0, 13)]);
  expect(steps).toEqual([['Runtime.evaluate', 'globalThis["b"]'], ['Runtime.addBinding', 'b'], ['Runtime.callFunctionOn', 'function (k, ']]);
  const flush = seen.find((m) => m.method === 'Runtime.callFunctionOn')!;
  expect(flush.params.arguments[1]).toEqual({ value: 'b' });
  expect(flush.params.arguments[0].value).toMatch(/^[0-9a-f]{32}$/);
  // A document without the stand-in (the page had the name already): nothing is called on it.
  stubHere = false;
  seen = [];
  newDocument('T');
  toClient({ method: 'Page.frameNavigated', params: { frame: { id: 'T', url: 'https://a.example/3', securityOrigin: 'https://a.example' } }, sessionId });
  await settle();
  expect(seen.some((m) => m.method === 'Runtime.callFunctionOn')).toBe(false);
  expect(seen.filter((m) => m.method === 'Runtime.addBinding').map((m) => m.params)).toEqual([{ name: 'b', executionContextId: main.get('T') }]);
  // Removed: so is its stand-in.
  await c.send('Runtime.removeBinding', { name: 'b' }, sessionId);
  await settle();
  expect(seen.filter((m) => m.method === 'Page.removeScriptToEvaluateOnNewDocument').map((m) => m.params)).toEqual([{ identifier: `script-${nextScript}` }]);
  c.close();
});

test("the proxy's own answers are matched by session and id: a client's id in the proxy's range on another session is the client's", async () => {
  const c = await client();
  const { result: { sessionId: s } } = await c.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  const { result: { sessionId: w } } = await c.send('Target.attachToTarget', { targetId: 'W', flatten: true });
  // The proxy's first command on this connection (Page.getFrameTree, id 2000000001 on T) is
  // answered late; the client's own 2000000001 on W is answered at once, while it is pending.
  delays = { 'Page.getFrameTree': 300 };
  const enabled = c.send('Runtime.enable', {}, s);
  await Bun.sleep(50);
  c.raw({ id: 2000000001, method: 'Runtime.evaluate', params: { expression: 'x' }, sessionId: w });
  expect(await until(() => c.got.some((m) => m.id === 2000000001 && m.sessionId === w))).toBe(true);
  expect(c.got.find((m) => m.id === 2000000001)).toEqual({ id: 2000000001, result: { result: { type: 'undefined' } }, sessionId: w });
  // And the proxy got its own answer: every frame's main world is told.
  await enabled;
  expect(c.created().filter((x) => x.auxData?.isDefault)).toHaveLength(3);
  c.close();
});

// The stand-in itself (cdp-proxy.cjs stubFor), run from the proxy's own source in a fresh realm,
// with a binding put in its place as the proxy does: what the page sees and what the client gets.
test("the stand-in: its calls are made once; a reference the page kept forwards later calls to the binding; pagehide makes kept ones", () => {
  const src = readFileSync(join(import.meta.dir, 'cdp-proxy.cjs'), 'utf8');
  const stubFor = runInNewContext(`(${/const stubFor = (\(name, secret\) => `[\s\S]*?`);/.exec(src)![1]})`) as (n: string, k: string) => string;
  const page = () => {
    const listeners: Record<string, () => void> = {}, delivered: string[] = [];
    const g: any = runInNewContext('this');
    g.addEventListener = (type: string, f: () => void) => { listeners[type] = f; };
    runInNewContext(stubFor('report', 'secret'), g);
    const bind = () => { g.report = (p: string) => { delivered.push(p); }; };
    return { g, listeners, delivered, bind };
  };
  // Playwright before 1.53 keeps the function it finds at the document's start: the stand-in.
  const a = page();
  const held = a.g.report;
  held('early');
  a.bind();
  for (const p of held('secret')) a.g.report(p);           // the proxy's FLUSH
  held('after load');
  expect(a.delivered).toEqual(['early', 'after load']);
  // Not one string: the binding's own error, a plain Error (not a TypeError), nothing kept.
  for (const args of [[1], ['a', 'b'], []]) {
    let thrown: any = null;
    try { held(...args); } catch (e) { thrown = e; }
    expect([thrown?.constructor?.name, thrown?.name, thrown?.message]).toEqual(['Error', 'Error', 'Invalid arguments: should be exactly one string.']);
  }
  // The page leaves with the binding in place but before the flush: the kept calls are made then.
  const b = page();
  b.g.report('before leaving');
  b.bind();
  b.listeners.pagehide();
  expect(b.delivered).toEqual(['before leaving']);
  // Before the binding is in place, a later call is kept, not lost or forwarded to itself.
  const c = page();
  c.g.report('one'); c.g.report('two');
  c.listeners.pagehide();
  expect(c.g.report('secret')).toEqual(['one', 'two']);
});

test('a message from Chromium over the cap toward clients (the edge\'s 128 MiB; 1 MiB here) closes the connection with 1009; one under it passes', async () => {
  const c = await client(FILE_PORT);
  const params = { data: 'y'.repeat(512 * 1024) };
  toClient({ method: 'Page.screencastFrame', params });
  expect(await until(() => c.got.some((m) => m.method === 'Page.screencastFrame'))).toBe(true);
  toClient({ method: 'Page.screencastFrame', params: { data: 'z'.repeat(2 * 1024 * 1024) } });
  expect(await until(() => c.closed() !== 0, 3000)).toBe(true);
  expect(c.closed()).toBe(1009);
});

test('a client message over 256 MiB closes the connection with 1009', async () => {
  const sock = connect(PORT, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  const answered = new Promise((r) => sock.once('data', r));
  sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  expect(String(await answered)).toStartWith('HTTP/1.1 101 ');
  const got: Buffer[] = [];
  sock.on('data', (d: Buffer) => got.push(d));
  const closed = new Promise((r) => sock.on('close', r));
  // A text frame announcing 300 MiB (64-bit length, masked), then a little of it.
  const head = Buffer.alloc(14); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(300n * 1024n * 1024n, 2);
  sock.write(Buffer.concat([head, Buffer.alloc(1024)]));
  await Promise.race([closed, Bun.sleep(3000)]);
  expect(sock.destroyed || sock.readyState === 'closed').toBe(true);
  expect(Buffer.concat(got).subarray(0, 4)).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xf1]));
});

test('console_events from the file the create writes, read at each client: a restored guest whose env came late has it', async () => {
  const before = await client(FILE_PORT);
  const { result: { sessionId: s1 } } = await before.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await before.send('Runtime.enable', {}, s1);
  expect(seen.filter((m) => m.method === 'Runtime.enable')).toEqual([]);
  before.close();
  writeFileSync(MARKER, '');
  const after = await client(FILE_PORT);
  const { result: { sessionId: s2 } } = await after.send('Target.attachToTarget', { targetId: 'T', flatten: true });
  await after.send('Runtime.enable', {}, s2);
  expect(seen.filter((m) => m.method === 'Runtime.enable').map((m) => m.sessionId)).toEqual([s2]);
  after.close();
});

test('messages of every size pass both ways unchanged, and a fragmented client message is joined', async () => {
  const c = await client();
  for (const size of [100, 70_000, 300_000]) {
    const expression = 'x'.repeat(size);
    const r = await c.send('Runtime.evaluate', { expression });
    expect(seen.at(-1)).toEqual({ id: r.id, method: 'Runtime.evaluate', params: { expression } });
    const params = { data: 'y'.repeat(size) };
    toClient({ method: 'Page.screencastFrame', params });
    await settle();
    expect(c.got.at(-1)).toEqual({ method: 'Page.screencastFrame', params });
  }
  c.close();
  // A raw client: its own handshake, then (once answered, as every client waits) one message in
  // three masked fragments.
  const sock = connect(PORT, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  const answered = new Promise((r) => sock.once('data', r));
  sock.write(`GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  expect(String(await answered)).toStartWith('HTTP/1.1 101 ');
  const text = JSON.stringify({ id: 9, method: 'Browser.getVersion', params: {} });
  const key = Buffer.from([1, 2, 3, 4]);
  const part = (op: number, fin: boolean, s: string) => {
    const p = Buffer.from(s), h = Buffer.from([(fin ? 128 : 0) | op, 128 | p.length]);
    return Buffer.concat([h, key, Buffer.from(p.map((b, i) => b ^ key[i & 3]))]);
  };
  sock.write(Buffer.concat([part(1, false, text.slice(0, 10)), part(0, false, text.slice(10, 20)), part(0, true, text.slice(20))]));
  await settle();
  expect(seen.at(-1)).toEqual({ id: 9, method: 'Browser.getVersion', params: {} });
  sock.destroy();
});

// Camouflage wave 4: the names Playwright and Puppeteer give their own code (a page reads them in a
// stack: rebrowser's sourceUrlLeak) are out of the code a client has Chromium run; the code is
// otherwise as sent, and every other message, and every message without wave 4, is as sent.
test('wave 4: Playwright\'s UtilityScript gets a name of the proxy\'s and Puppeteer\'s pptr: script URLs go, only in code sent to run', async () => {
  const pw = '(() => { var UtilityScript = class { evaluate(f) { return f(); } }; return new UtilityScript(); })()';
  const pp = 'function () { return 1; }\n//# sourceURL=pptr:evaluate;file%3A%2F%2F%2Fagent.js%3A12%3A7';
  const old = 'function () { return 2; }\n//# sourceURL=__puppeteer_evaluation_script__';
  const text = { text: 'UtilityScript pptr:x' };
  for (const [port, wave4] of [[CAMO4_PORT, true], [PORT, false]] as const) {
    seen = [];
    const c = await client(port);
    await c.send('Runtime.evaluate', { expression: pw });
    await c.send('Runtime.callFunctionOn', { functionDeclaration: pp, objectId: 'o1' });
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: old });
    await c.send('Runtime.compileScript', { expression: pw, sourceURL: '', persistScript: false });
    await c.send('Input.insertText', text);
    const [ev, call, add, compile, input] = ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.addScriptToEvaluateOnNewDocument', 'Runtime.compileScript', 'Input.insertText'].map((m) => sentToChromium(m).at(-1)!.params);
    if (wave4) {
      const name = /var (\w+) = class/.exec(ev.expression)![1];
      expect(name).toMatch(/^U[0-9a-f]{10}$/);
      expect(ev.expression).toBe(pw.replaceAll('UtilityScript', name));
      expect(compile.expression).toBe(pw.replaceAll('UtilityScript', name));
      expect(call.functionDeclaration).toBe('function () { return 1; }\n');
      expect(add.source).toBe('function () { return 2; }\n');
    } else {
      expect([ev.expression, compile.expression, call.functionDeclaration, add.source]).toEqual([pw, pw, pp, old]);
    }
    // Not code: as sent, either way.
    expect(input).toEqual(text);
    c.close();
  }
});

// A client that writes its JSON with spaces (Python's json.dumps) gets the same: the rename keys on
// the method, not on how the message is spaced.
test('wave 4: a message spaced the way Python writes JSON is renamed too', async () => {
  seen = [];
  const c = await client(CAMO4_PORT);
  const w = new WebSocket(`ws://127.0.0.1:${CAMO4_PORT}/devtools/browser/y`);
  await new Promise((r) => { w.onopen = r; });
  w.send('{"id": 901, "method": "Runtime.evaluate", "params": {"expression": "class UtilityScript {}"}}');
  expect(await until(() => sentToChromium('Runtime.evaluate').length > 0)).toBe(true);
  expect(sentToChromium('Runtime.evaluate')[0].params.expression).toMatch(/^class U[0-9a-f]{10} \{\}$/);
  w.close(); c.close();
});
