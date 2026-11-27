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

/** The watch script as the supervisor writes it into the guest. */
const watchSh = () => {
  const m = BROWSER_SUPERVISOR.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d >\$R\/watch\.sh/);
  if (!m) throw new Error('no watch in the supervisor');
  return Buffer.from(m[1], 'base64').toString();
};

test('the supervisor runs the watch with bash beside each Chromium, and the log cap too', () => {
  expect(BROWSER_SUPERVISOR).toContain('bash $R/watch.sh $c &');
  expect(BROWSER_SUPERVISOR).toContain('bash $R/watch.sh logs &');
  expect(BROWSER_SUPERVISOR).toContain('mkfifo $R/tick');
  // The run directory stays root's: root executes the watch from it.
  expect(BROWSER_SUPERVISOR).toMatch(/chown -h kernel:kernel \/var\/lib\/platinum-browser \/var\/lib\/platinum-browser\/profile \|\| exit 1/);
  const w = watchSh();
  expect(Bun.spawnSync(['bash', '-n', '-c', w]).exitCode).toBe(0);
  expect(w).toContain(`websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/`);
  expect(w).toContain(`echo '{"id":1,"method":"Browser.getVersion"}' | timeout 5 websocat`);
  // Once Chromium's own port still answers, only the proxy goes, once; else both.
  expect(w).toContain("pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'; soft= n=0");
  expect(w).toContain(`pkill -9 -u kernel -f '^node /run/pt-browser/cdp-proxy.js'; kill -9 "$c" 2>/dev/null; exit`);
  // No sleep, date or awk: between asks the watch starts no process.
  expect(w).not.toMatch(/\b(sleep|date|awk)\b/);
});

// The watch, run for real with its probe and pressure file replaced: under memory pressure it
// starts no probe and acts on nothing; without it, it asks every second until an answer and acts
// on a browser that never answers once armed.
async function runWatch(psiFull: string, probeAnswers: boolean, seconds: number, boot = 90) {
  const d = mkdtempSync(join(tmpdir(), 'browser-watch-'));
  writeFileSync(join(d, 'psi'), `some avg10=60.00 avg60=1.00 avg300=0.00 total=1\nfull avg10=${psiFull} avg60=0.50 avg300=0.00 total=1\n`);
  Bun.spawnSync(['mkfifo', join(d, 'tick')]);
  // The probe counts its runs and answers (or not) as Chromium would.
  writeFileSync(join(d, 'websocat'), `#!/bin/sh\necho x >> ${d}/asked\n${probeAnswers ? `echo '{"id":1,"result":{"product":"Chrome/155"}}'` : 'exit 1'}\n`, { mode: 0o755 });
  for (const t of ['curl', 'pkill']) writeFileSync(join(d, t), `#!/bin/sh\necho ${t} >> ${d}/acted\nexit 1\n`, { mode: 0o755 });
  const script = watchSh().replaceAll('/proc/pressure/memory', join(d, 'psi')).replaceAll('/run/pt-browser/tick', join(d, 'tick'))
    .replace(/-ge 90 \]/, `-ge ${boot} ]`);
  writeFileSync(join(d, 'watch.sh'), script);
  const victim = Bun.spawn(['sleep', '60']);
  const w = Bun.spawn(['bash', join(d, 'watch.sh'), String(victim.pid)], { env: { ...process.env, PATH: `${d}:${process.env.PATH}` }, stdout: 'pipe' });
  await Bun.sleep(seconds * 1000);
  w.kill(); victim.kill();
  const count = (f: string) => { try { return readFileSync(join(d, f), 'utf8').trim().split('\n').filter(Boolean).length; } catch { return 0; } };
  return { asked: count('asked'), acted: count('acted') };
}

test('under memory pressure the watch starts no probe and acts on nothing', async () => {
  const r = await runWatch('55.23', false, 4, 0);
  expect(r.asked).toBe(0);
  expect(r.acted).toBe(0);
}, 10_000);

test('without pressure the watch asks every second until the first answer', async () => {
  const r = await runWatch('0.00', true, 3.5);
  expect(r.asked).toBeGreaterThanOrEqual(1);
  expect(r.acted).toBe(0);
  const silent = await runWatch('0.00', false, 3.5);
  expect(silent.asked).toBeGreaterThanOrEqual(3);
}, 10_000);

test('root never writes through a path the browser user could have redirected', () => {
  expect(BROWSER_SUPERVISOR).toContain('rm -rf $R; [ -L /var/lib/platinum-browser/profile ] && rm -f /var/lib/platinum-browser/profile');
  expect(BROWSER_SUPERVISOR).toContain('chown -h kernel:kernel');
  expect(BROWSER_SUPERVISOR).not.toMatch(/chown (?!-h)/);
});

test('the image\'s proxy CA leaves the system bundle and nothing else is dropped', () => {
  const m = BROWSER_SUPERVISOR.match(/awk -v k="\$k" '([^']+)'/);
  expect(m).not.toBeNull();
  const pem = (body: string) => `-----BEGIN CERTIFICATE-----\n${body}\nMORE\n-----END CERTIFICATE-----\n`;
  const bundle = pem('AAA') + pem('IMAGECA') + pem('BBB');
  const r = Bun.spawnSync(['awk', '-v', 'k=IMAGECA', m![1]], { stdin: Buffer.from(bundle) });
  expect(r.stdout.toString()).toBe(pem('AAA') + pem('BBB'));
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
  proxy = Bun.spawn(['node', join(dir, 'cdp-proxy.js')], { stdout: 'ignore', stderr: 'inherit' });
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((ok) => {
      const s = net.connect(PROXY, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
    });
    if (up) break;
    await Bun.sleep(50);
  }

  const ok = await upgrade('/?t=abc.def', { ...ws, Cookie: 'x=1', 'X-Pt-Token': 'abc' });
  expect(ok).toStartWith('HTTP/1.1 101');
  expect(seen.at(-1)).toStartWith(`GET /devtools/browser/0b5c1c1e-1111-2222-3333-444455556666 HTTP/1.1\r\nHost: 127.0.0.1:${CHROME}\r\n`);
  expect(seen.at(-1)).toContain('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==');
  expect(seen.at(-1)).not.toMatch(/cookie|x-pt-token|origin/i);

  // A page in the browser reaching for its own controls carries an Origin from inside the guest.
  const n = seen.length;
  expect(await upgrade('/', { ...ws, Origin: 'https://evil.example' })).toStartWith('HTTP/1.1 403');
  expect(seen.length).toBe(n);
  // An Upgrade that is not a WebSocket handshake is not joined to Chromium.
  expect(await upgrade('/', { Upgrade: 'h2c', Connection: 'Upgrade' })).toStartWith('HTTP/1.1 400');
  expect(await upgrade('/', { Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13' })).toStartWith('HTTP/1.1 400');
  expect(seen.length).toBe(n);
  // Plain HTTP gets nothing.
  expect(await upgrade('/json/version', {})).toStartWith('HTTP/1.1 404');
});

/** The wait a captured guest holds in, as the supervisor runs it, on paths under a temp dir. */
function holdWait(d: string): string[] {
  const line = BROWSER_SUPERVISOR.split('\n').find((l) => l.includes("bash -c 'exec 4<>"))!;
  const cmd = /bash -c '([^']*)'/.exec(line)![1];
  return ['bash', '-c', cmd.replaceAll('/run/pt-browser/go', join(d, 'go')).replaceAll('/etc/pt-env', join(d, 'pt-env'))];
}
const exited = (p: ReturnType<typeof Bun.spawn>, ms: number) =>
  Promise.race([p.exited.then(() => true), Bun.sleep(ms).then(() => false)]);

test('the template is captured held before Chromium, with the builder env, never with a running Chromium', () => {
  expect(BROWSER_TEMPLATE_BUILD.capture).toBe('stateful');
  expect(BROWSER_TEMPLATE_BUILD.capture_env).toEqual({ PT_BROWSER_CAPTURE: '1' });
  expect(BROWSER_TEMPLATE_BUILD.captureCondition.cmd).toBe('test -f /run/pt-browser/warm');
  const hold = BROWSER_SUPERVISOR.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const ready = BROWSER_SUPERVISOR.indexOf(': >/run/pt-browser/warm');
  const killAll = BROWSER_SUPERVISOR.indexOf('kill -9', hold);
  const loop = BROWSER_SUPERVISOR.indexOf('while :; do\n  for d in /proc');
  // The builder's Chromium is killed before the capture condition can pass, and the
  // customer-facing Chromium loop starts only after the hold.
  expect(hold).toBeGreaterThan(0);
  expect(killAll).toBeGreaterThan(hold);
  expect(ready).toBeGreaterThan(killAll);
  expect(loop).toBeGreaterThan(ready);
  // The warm-up never touches the customer's profile.
  const warm = BROWSER_SUPERVISOR.slice(hold, ready);
  expect(warm).toContain('--user-data-dir=/run/pt-browser/warm-profile');
  expect(warm).not.toContain('--user-data-dir=/var/lib/platinum-browser/profile');
});

// The guest's bash is 5.x; the wait's fractional `read -t` needs bash 4 or later (macOS ships 3.2).
const bashMajor = Number(/version (\d+)/.exec(Bun.spawnSync(['bash', '--version']).stdout.toString())?.[1] ?? 0);

test.skipIf(bashMajor < 4)('a held guest waits through the builder env and starts on the create env or a probe', async () => {
  // One waiter per FIFO, as in the guest: two bash readers on one FIFO race for its line, and
  // the one that loses blocks in read() for good (bash 5.2 polls, then reads blocking).
  const held = () => {
    const d = mkdtempSync(join(tmpdir(), 'browser-hold-'));
    writeFileSync(join(d, 'pt-env'), 'PT_BROWSER_CAPTURE=1\n');
    expect(Bun.spawnSync(['mkfifo', join(d, 'go')]).exitCode).toBe(0);
    return { d, p: Bun.spawn(holdWait(d), { stdout: 'ignore', stderr: 'ignore' }) };
  };
  const a = held();
  const b = held();
  try {
    // Neither the builder's env nor time alone starts it.
    expect(await exited(a.p, 300)).toBe(false);
    expect(await exited(b.p, 1)).toBe(false);
    // Started by a CDP probe when no env arrives.
    const probe = cdpProbeCmd(1)[2].split('; exec node')[0].replaceAll('/run/pt-browser/go', join(a.d, 'go'));
    expect(Bun.spawnSync(['sh', '-c', probe]).exitCode).toBe(0);
    expect(await exited(a.p, 2000)).toBe(true);
    // Started by the create's env, which the host writes after it reseeds the guest.
    expect(await exited(b.p, 1)).toBe(false);
    writeFileSync(join(b.d, 'pt-env'), 'PT_BROWSER_START=1\n');
    expect(await exited(b.p, 2000)).toBe(true);
  } finally { a.p.kill(9); b.p.kill(9); }
  const d = a.d;
  // A probe of a browser that is not held (no FIFO) neither blocks nor fails.
  const none = cdpProbeCmd(1)[2].split('; exec node')[0].replaceAll('/run/pt-browser/go', join(d, 'absent'));
  expect(Bun.spawnSync(['sh', '-c', `${none}; true`]).exitCode).toBe(0);
});
