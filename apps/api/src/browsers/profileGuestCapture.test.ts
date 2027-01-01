// The guest's profile capture (profileGuest.ts) run as the guest runs it, `node -e` with stdout a
// pipe, against a stand-in DevTools endpoint that plays Chromium: tabs, their history, cookies, and
// the scratch tab's empty pages with each origin's localStorage.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MAX_PROFILE_ORIGINS, PROFILE_GUEST_SCRIPT } from './profileGuest';

const hasNode = Bun.spawnSync(['node', '--version']).exitCode === 0;
const scratch = mkdtempSync(join(tmpdir(), 'pgc-'));

// The script asks Chromium's fixed address, 127.0.0.1:9222. This preload points it at the stand-in,
// so the test needs no fixed port.
const PRELOAD = join(scratch, 'devtools-port.cjs');
writeFileSync(PRELOAD, `
const to = (u) => String(u).replace('127.0.0.1:9222', '127.0.0.1:' + process.env.PT_TEST_DEVTOOLS_PORT);
const realFetch = globalThis.fetch;
globalThis.fetch = (u, o) => realFetch(to(u), o);
const RealWebSocket = globalThis.WebSocket;
globalThis.WebSocket = class extends RealWebSocket { constructor(u, p) { super(to(u), p); } };
`);

type Item = { name: string; value: string };
type Browser = {
  cookies?: { domain: string }[];
  targets?: { targetId: string; type: string; url: string }[];
  history?: Record<string, string[]>;         // targetId -> URLs, oldest first
  storage?: Record<string, Item[]>;            // origin -> localStorage
};

const servers: { stop: (force?: boolean) => void }[] = [];
afterAll(() => { for (const s of servers) s.stop(true); });

function devtools(b: Browser) {
  const visited: string[] = [];
  const methods: string[] = [];
  let shown = '';
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req, server) {
      if (new URL(req.url).pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/x' });
      if (server.upgrade(req, { data: undefined })) return undefined;
      return new Response('no', { status: 404 });
    },
    websocket: {
      message(ws, data) {
        const { id, method, params = {}, sessionId } = JSON.parse(String(data));
        methods.push(method);
        const answer = (): unknown => {
          switch (method) {
            case 'Storage.getCookies':
              return { cookies: (b.cookies ?? []).map((c) => ({ name: 'c', value: 'v', path: '/', expires: -1, session: true, ...c })) };
            case 'Target.getTargets': return { targetInfos: b.targets ?? [] };
            case 'Target.createTarget': return { targetId: 'scratch' };
            case 'Target.attachToTarget': return { sessionId: `s-${params.targetId}` };
            case 'Page.getNavigationHistory': {
              const urls = b.history?.[String(sessionId).slice(2)] ?? [];
              return { currentIndex: urls.length - 1, entries: urls.map((url, i) => ({ id: i, url, userTypedURL: url, title: '', transitionType: 'link' })) };
            }
            case 'Page.navigate':
              shown = new URL(params.url).origin;
              visited.push(shown);
              return { frameId: 'f' };
            case 'Runtime.evaluate':
              if (params.expression === 'location.origin') return { result: { type: 'string', value: shown } };
              if (String(params.expression).includes('localStorage.setItem')) return { result: { type: 'boolean', value: true } };
              return { result: { type: 'object', value: b.storage?.[shown] ?? [] } };
            default: return {};
          }
        };
        ws.send(JSON.stringify({ id, result: answer() }));
        if (method === 'Page.navigate') ws.send(JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 0 }, sessionId }));
      },
    },
  });
  servers.push(srv);
  return { port: srv.port ?? 0, visited, methods };
}

async function run(port: number, mode: 'capture' | 'load', arg: string) {
  const p = Bun.spawn(['node', '--require', PRELOAD, '-e', PROFILE_GUEST_SCRIPT, mode, arg], {
    env: { ...process.env, PT_TEST_DEVTOOLS_PORT: String(port) }, stdout: 'pipe', stderr: 'pipe',
  });
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out };
}

const userDataDir = (diskOrigins: string[] = []) => {
  const dir = mkdtempSync(join(scratch, 'udd-'));
  const ldb = join(dir, 'Default', 'Local Storage', 'leveldb');
  mkdirSync(ldb, { recursive: true });
  writeFileSync(join(ldb, '000003.log'), Buffer.from(diskOrigins.map((o) => `\x00META:${o}\x01junk`).join(''), 'latin1'));
  return dir;
};

test('the script caps a capture at MAX_PROFILE_ORIGINS, the limit an upload is held to', () => {
  expect(PROFILE_GUEST_SCRIPT).toContain(`const MAX_ORIGINS = ${MAX_PROFILE_ORIGINS};`);
});

test.skipIf(!hasNode)('a capture answer over 1 MiB comes out whole through a pipe', async () => {
  const big = [{ name: 'a', value: 'x'.repeat(700_000) }, { name: 'b', value: 'y'.repeat(700_000) }];
  const d = devtools({ targets: [{ targetId: 't1', type: 'page', url: 'https://big.example/app' }], storage: { 'https://big.example': big } });
  const r = await run(d.port, 'capture', userDataDir());
  expect(r.code).toBe(0);
  expect(Buffer.byteLength(r.out)).toBeGreaterThan(1024 * 1024);
  expect(r.out.endsWith('\n')).toBe(true);
  const answer = JSON.parse(r.out.trim());
  expect(answer.ok).toBe(true);
  expect(answer.state.origins).toEqual([{ origin: 'https://big.example', localStorage: big }]);
}, 30_000);

test.skipIf(!hasNode)('a load answers and exits once its answer is written', async () => {
  const d = devtools({});
  const state = join(mkdtempSync(join(scratch, 'load-')), 'state.json');
  writeFileSync(state, JSON.stringify({
    cookies: [{ name: 'sid', value: 'v', domain: 'example.com', path: '/' }],
    origins: [{ origin: 'https://example.com', localStorage: [{ name: 'k', value: 'v' }] }],
  }));
  const r = await run(d.port, 'load', state);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toEqual({ ok: true, cookies: 1, origins: 1 });
  expect(d.methods).toContain('Storage.setCookies');
}, 30_000);

test.skipIf(!hasNode)('a site a tab left just before the save is found through the tab\'s history', async () => {
  // Not open, no cookie, not on disk yet: only the tab's history names it.
  const d = devtools({
    targets: [{ targetId: 't1', type: 'page', url: 'https://now.example/' }],
    history: { t1: ['https://left.example/login', 'https://now.example/'] },
    storage: { 'https://left.example': [{ name: 'token', value: 't' }] },
  });
  const r = await run(d.port, 'capture', userDataDir());
  expect(r.code).toBe(0);
  expect(d.visited).toEqual(['https://now.example', 'https://left.example']);
  expect(JSON.parse(r.out).state.origins).toEqual([{ origin: 'https://left.example', localStorage: [{ name: 'token', value: 't' }] }]);
  // The tab is let go once its history is read.
  expect(d.methods).toContain('Target.detachFromTarget');
}, 30_000);

test.skipIf(!hasNode)('tabs, history and disk come before cookie guesses, deduplicated, so the cap drops only guesses', async () => {
  const guesses = Array.from({ length: 450 }, (_, i) => ({ domain: `.c${i}.example` }));
  const d = devtools({
    targets: [
      { targetId: 't1', type: 'page', url: 'https://tab.example/x' },
      { targetId: 't2', type: 'iframe', url: 'https://frame.example/' },
    ],
    history: { t1: ['https://hist.example/', 'https://tab.example/x'] },
    cookies: [{ domain: '.tab.example' }, ...guesses],
  });
  const r = await run(d.port, 'capture', userDataDir(['https://disk.example', 'https://tab.example']));
  expect(r.code).toBe(0);
  expect(d.visited.length).toBe(MAX_PROFILE_ORIGINS);
  expect(new Set(d.visited).size).toBe(d.visited.length);
  expect(d.visited.slice(0, 6)).toEqual([
    'https://tab.example', 'https://frame.example',      // open tabs and frames
    'https://hist.example',                              // a tab's history
    'https://disk.example',                              // on disk
    'http://tab.example', 'https://www.tab.example',     // cookie guesses (https://tab.example already in)
  ]);
  expect(d.visited.slice(6, 9)).toEqual(['https://c0.example', 'http://c0.example', 'https://www.c0.example']);
  expect(d.visited).not.toContain('https://c449.example');
}, 60_000);
