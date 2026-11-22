// The browser template's entrypoint reaches the guest through two shells: the
// build writes it into /sbin/pt-app inside an unquoted heredoc, as
// `exec sh -c "<entrypoint>"` (infra/scripts/template-from-docker.sh), and the
// guest's sh reads that line at boot. This replays both steps and checks that
// the supervisor script arrives byte for byte and parses; then runs the CDP
// proxy it writes against a stand-in for Chromium's DevTools endpoint.

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { BROWSER_PORT, BROWSER_SUPERVISOR, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, cdpProbeCmd, cdpProbeOk } from './image';

const dir = mkdtempSync(join(tmpdir(), 'browser-ep-'));

test('the supervisor reaches the guest unchanged through the build heredoc and sh -c', () => {
  const ptApp = join(dir, 'pt-app');
  // The build step, as template-from-docker.sh writes an explicit entrypoint.
  const build = Bun.spawnSync(['bash', '-c', `cat > "$OUT" << EOF\n#!/bin/sh\nexec sh -c "$ENTRYPOINT_MODE"\nEOF`], {
    env: { ...process.env, OUT: ptApp, ENTRYPOINT_MODE: BROWSER_TEMPLATE_BUILD.entrypoint },
  });
  expect(build.exitCode).toBe(0);
  // The boot step, with the program sh -c would run printed instead of run.
  const printed = join(dir, 'pt-app.print');
  writeFileSync(printed, readFileSync(ptApp, 'utf8').replace('exec sh -c ', 'printf %s '));
  const boot = Bun.spawnSync(['sh', printed]);
  expect(boot.stdout.toString()).toBe(BROWSER_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', BROWSER_SUPERVISOR]).exitCode).toBe(0);
  expect(BROWSER_TEMPLATE).toMatch(/^browser-3d8e0ae1-[0-9a-f]{8}$/);
});

test('the guest starts Chromium as the unprivileged user and nothing of the image entrypoint', () => {
  expect(BROWSER_TEMPLATE_BUILD.image).toContain('@sha256:');
  expect(BROWSER_SUPERVISOR).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- /usr/bin/chromium --headless=new --remote-debugging-port=9222');
  expect(BROWSER_SUPERVISOR).not.toContain('--remote-allow-origins');
  expect(BROWSER_SUPERVISOR).not.toMatch(/\/wrapper|supervisord|kernel-images-api|Xvfb|chromedriver|pulseaudio/);
});

test('the supervisor watches CDP on the port clients use and kills a browser that stops answering', () => {
  expect(BROWSER_SUPERVISOR).toContain(`websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/`);
  expect(BROWSER_SUPERVISOR).toContain(`echo '{"id":1,"method":"Browser.getVersion"}' | timeout 5 websocat`);
  expect(BROWSER_SUPERVISOR).toContain('kill -9 $c $(cat $R/proxy.pid 2>/dev/null)');
  expect(BROWSER_SUPERVISOR).toMatch(/most=12 n=0[\s\S]*then most=6 n=0; else n=\$\(\(n \+ 1\)\); fi/);
});

test('the readiness probe is a CDP WebSocket through the port clients use, and parses', () => {
  const [sh, c, script] = cdpProbeCmd(15);
  expect([sh, c]).toEqual(['sh', '-c']);
  // What node is handed once sh has removed its quoting.
  const js = Bun.spawnSync(['sh', '-c', script.replace('exec node -e ', 'printf %s ')]).stdout.toString();
  expect(js).toContain(`new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/')`);
  expect(js).toContain("method:'Browser.getVersion'");
  expect(() => new Function(js)).not.toThrow();
  expect(cdpProbeOk({ exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n' })).toBe(true);
  expect(cdpProbeOk({ exit_code: 1, stdout: '' })).toBe(false);
});

// ── the CDP proxy, run for real against a stand-in Chromium ─────────────────

/** The proxy program as the supervisor writes it into the guest. */
const proxyJs = () => {
  const m = BROWSER_SUPERVISOR.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d >\$R\/cdp-proxy\.js/);
  if (!m) throw new Error('no proxy in the supervisor');
  return Buffer.from(m[1], 'base64').toString();
};

// The stand-in listens where Chromium does (9222) and records each request head it gets.
const seen: string[] = [];
let chromium: net.Server | null = null;
let proxy: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { proxy?.kill(); chromium?.close(); });

// Ports of our own here: the program's 3000 and 9222 may be taken on the machine running the test.
const PROXY = 39300 + Math.floor(Math.random() * 500);
const CHROME = PROXY + 600;

async function upgrade(path: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(PROXY, '127.0.0.1', () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: 3000-x.example\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    });
    let got = '';
    s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { s.destroy(); resolve(got); } });
    s.on('error', reject);
    s.on('close', () => resolve(got));
  });
}

const ws = { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' };

test('the proxy joins any path to Chromium\'s browser target and refuses a page in the guest', async () => {
  const js = proxyJs();
  expect(js).toContain(`srv.listen(${BROWSER_PORT}, '0.0.0.0'`);
  writeFileSync(join(dir, 'cdp-proxy.js'), js.replaceAll('9222', String(CHROME)).replace(`srv.listen(${BROWSER_PORT},`, `srv.listen(${PROXY},`));
  // What Chromium answers: its version (naming the browser target) over HTTP, and the upgrade.
  const version = JSON.stringify({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${CHROME}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
  chromium = net.createServer((s) => {
    let head = '';
    s.on('data', (d) => {
      head += d;
      if (!head.includes('\r\n\r\n')) return;
      if (head.startsWith('GET /json/version ')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${version.length}\r\nConnection: close\r\n\r\n${version}`);
      seen.push(head);
      s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
  }).listen(CHROME, '127.0.0.1');
  proxy = Bun.spawn(['node', join(dir, 'cdp-proxy.js'), join(dir, 'proxy.pid')], { stdout: 'ignore', stderr: 'inherit' });
  for (let i = 0; i < 100 && !(await Bun.file(join(dir, 'proxy.pid')).exists()); i++) await Bun.sleep(50);

  const ok = await upgrade('/?t=abc.def', { ...ws, Cookie: 'x=1', 'X-Pt-Token': 'abc' });
  expect(ok).toStartWith('HTTP/1.1 101');
  expect(seen.at(-1)).toStartWith(`GET /devtools/browser/0b5c1c1e-1111-2222-3333-444455556666 HTTP/1.1\r\nHost: 127.0.0.1:${CHROME}\r\n`);
  expect(seen.at(-1)).toContain('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==');
  expect(seen.at(-1)).not.toMatch(/cookie|x-pt-token|origin/i);

  // A page in the browser reaching for its own controls carries an Origin from inside the guest.
  const n = seen.length;
  expect(await upgrade('/', { ...ws, Origin: 'https://evil.example' })).toStartWith('HTTP/1.1 403');
  expect(seen.length).toBe(n);
  // Plain HTTP gets nothing.
  expect(await upgrade('/json/version', {})).toStartWith('HTTP/1.1 404');
});
