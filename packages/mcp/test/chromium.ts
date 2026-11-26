// Test scaffolding (not a test file): a real headless Chromium on loopback, a
// fake preview proxy in front of it that checks a `?t=` token the way the edge
// does, and a tiny site to drive. The browser tools reach Chromium only through
// the proxy, with a URL the fake /v1/browsers API mints, so the path a tool
// takes is the real one minus the network.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

/** A Chromium/Chrome binary, or null. CHROME_PATH wins. */
export function findChromium(): string | null {
  const home = process.env.HOME ?? '';
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const root of [join(home, 'Library/Caches/ms-playwright'), join(home, '.cache/ms-playwright')]) {
    try {
      for (const d of readdirSync(root)) {
        if (!d.startsWith('chromium')) continue;
        candidates.push(
          join(root, d, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'),
          join(root, d, 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium'),
          join(root, d, 'chrome-linux/chrome'),
          join(root, d, 'chrome-linux64/chrome'),
        );
      }
    } catch { /* no cache */ }
  }
  return candidates.find((c) => !!c && existsSync(c)) ?? null;
}

export interface Chromium { wsUrl: string; proc: ChildProcess; dir: string; stop(): Promise<void> }

/** Launch headless on loopback with a throwaway profile; resolves with the browser-level WebSocket URL. */
export async function launchChromium(bin: string): Promise<Chromium> {
  const dir = mkdtempSync(join(tmpdir(), 'pt-mcp-chromium-'));
  const args = [
    '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio',
    '--window-size=1280,800', '--password-store=basic', '--use-mock-keychain',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ];
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-4_000); });
  const stop = async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise((r) => proc.once('exit', r));
      proc.kill('SIGTERM');
      const t = setTimeout(() => proc.kill('SIGKILL'), 5_000);
      await exited;
      clearTimeout(t);
    }
    rmSync(dir, { recursive: true, force: true });
  };
  const portFile = join(dir, 'DevToolsActivePort');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) break;
    if (existsSync(portFile)) {
      const [port, path] = readFileSync(portFile, 'utf8').split('\n');
      if (port && path) return { wsUrl: `ws://127.0.0.1:${port.trim()}${path.trim()}`, proc, dir, stop };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  await stop();
  throw new Error(`Chromium did not start: ${stderr.slice(-500)}`);
}

/** The fake edge: upgrades only with a live token, then pipes to Chromium. */
export function startProxy(upstream: string) {
  const tokens = new Map<string, number>();   // token → expiry (ms)
  const sockets = new Set<any>();
  let connects = 0;
  let largest = 0;   // the largest message Chromium sent through the proxy
  let onConnect: (() => void) | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) {
      const t = new URL(req.url).searchParams.get('t') ?? '';
      const exp = tokens.get(t);
      if (!exp || exp < Date.now()) return new Response('invalid or expired token', { status: 401 });
      connects++;
      onConnect?.();
      if (srv.upgrade(req, { data: { up: null as WebSocket | null, queue: [] as any[] } })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    },
    websocket: {
      maxPayloadLength: 8 * 1024 * 1024,    // the real preview proxy's ceiling (apps/edge/src/guestWebSocket.ts)
      open(ws: any) {
        sockets.add(ws);
        const up = new WebSocket(upstream);
        ws.data.up = up;
        up.onopen = () => { for (const m of ws.data.queue) up.send(m); ws.data.queue = []; };
        up.onmessage = (m) => {
          largest = Math.max(largest, typeof m.data === 'string' ? m.data.length : (m.data as ArrayBuffer).byteLength);
          try { ws.send(m.data as string); } catch { /* client gone */ }
        };
        up.onclose = () => { try { ws.close(); } catch { /* already */ } };
      },
      message(ws: any, msg: any) {
        const up: WebSocket = ws.data.up;
        if (up.readyState === WebSocket.OPEN) up.send(msg); else ws.data.queue.push(msg);
      },
      close(ws: any) { sockets.delete(ws); try { ws.data.up?.close(); } catch { /* already */ } },
    },
  });
  return {
    port: server.port,
    /** Mint a URL valid for ttlMs (negative = already expired). */
    mint(ttlMs = 600_000): { url: string; token: string; expires_at: string } {
      const token = `tok${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      tokens.set(token, Date.now() + ttlMs);
      return { url: `ws://127.0.0.1:${server.port}/?t=${token}`, token, expires_at: new Date(Date.now() + Math.max(ttlMs, 0)).toISOString() };
    },
    /** Drop every open client socket (a network cut / pause). */
    killAll() { for (const ws of sockets) { try { ws.close(1006); } catch { try { ws.terminate?.(); } catch { /* */ } } } },
    get connects() { return connects; },
    /** The largest message Chromium sent since the last resetLargest(). */
    get largest() { return largest; },
    resetLargest() { largest = 0; },
    set onConnect(fn: (() => void) | undefined) { onConnect = fn; },
    get openSockets() { return sockets.size; },
    stop() { server.stop(true); },
  };
}

const LONG_LINES = Array.from({ length: 4_000 }, (_, i) => `line ${String(i).padStart(5, '0')} the quick brown fox jumps over the lazy dog`);
export const LONG_TEXT = LONG_LINES.join('\n');

/** The site the tools drive. */
export function startSite() {
  const html = (title: string, body: string, headers: Record<string, string> = {}, status = 200) =>
    new Response(`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`,
      { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      switch (u.pathname) {
        case '/':
          return html('Test home', `
            <h1>Platinum test site</h1>
            <p>Hello from the test site.</p>
            <p style="display:none">hidden paragraph text</p>
            <a id="to-next" href="/next">Go to next</a>
            <a href="/long">Long page</a>
            <a id="popup" href="/next" target="_blank">Open in new tab</a>
            <form action="/submit" method="get"><input id="q" name="q" value=""><button id="go" type="submit">Search</button></form>
            <button id="btn" onclick="window.__n=(window.__n||0)+1;document.getElementById('out').textContent='clicked '+window.__n">Click me</button>
            <div id="out">not clicked</div>
            <button id="later" onclick="setTimeout(()=>{const d=document.createElement('div');d.id='late';d.textContent='arrived late';document.body.appendChild(d)},500)">Later</button>
            <span id="nobox" style="display:contents" onclick="document.getElementById('out').textContent='nobox clicked'"></span>
            <div id="ed" contenteditable="true">edit me</div>`);
        case '/next': return html('Next page', '<h1>Next</h1><p>You arrived.</p>');
        case '/submit': return html('Submitted', `<p id="got">got ${(u.searchParams.get('q') ?? '').replace(/[<>&]/g, '')}</p>`);
        case '/long': return html('Long', `<pre>${LONG_TEXT}</pre>`);
        case '/missing': return html('Not here', '<p>404 page</p>', {}, 404);
        case '/noise': return html('Noise', `<canvas id="c" width="1280" height="12000"></canvas><script>
          const c=document.getElementById('c').getContext('2d');const img=c.createImageData(1280,12000);
          for(let i=0;i<img.data.length;i++)img.data[i]=(Math.random()*256)|0;c.putImageData(img,0,0);</script>`);
        case '/csp': return html('Strict', '<p>strict page</p>', { 'content-security-policy': "script-src 'none'" });
        case '/huge': return html('Huge', `<p>huge</p><button id="${'i'.repeat(300_000)}" class="${'c'.repeat(300_000)}">Go</button><script>
          document.title = 't'.repeat(5000000); history.replaceState(null, '', '/huge?' + 'q'.repeat(20000));</script>`);
        case '/slow-body': {
          const stream = new ReadableStream({
            async start(ctl) {
              ctl.enqueue(new TextEncoder().encode('<!doctype html><html><head><title>Slow</title></head><body><p>first part</p>'));
              await Bun.sleep(4_000);
              try { ctl.enqueue(new TextEncoder().encode('<p>rest</p></body></html>')); ctl.close(); } catch { /* client gone */ }
            },
          });
          return new Response(stream, { headers: { 'content-type': 'text/html' } });
        }
        case '/slow-headers':
          await Bun.sleep(4_000);
          return html('Late', '<p>late</p>');
      }
      return new Response('nope', { status: 404 });
    },
  });
  return { origin: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
