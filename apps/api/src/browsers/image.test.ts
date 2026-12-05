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
import {
  BROWSER_KINDS, BROWSER_PORT, BROWSER_SUPERVISOR, BROWSER_TEMPLATE, BROWSER_TEMPLATE_BUILD, BROWSER_TEMPLATE_PREFIXES, CHROMIUM_FLAGS, CHROMIUM_START_URL,
  DESKTOP_FONT_PACKAGES, HEADFUL_FLAGS, HEADFUL_SUPERVISOR, HEADFUL_TEMPLATE, HEADFUL_TEMPLATE_BUILD, HEADFUL_TEMPLATE_PREFIXES, HEADFUL_WORK_AREA,
  cdpProbeCmd, cdpProbeOk, guestFiles, kindOfTemplate, proxyListeningCmd,
  UNBLOCK_PERMISSIONS,
} from './image';
import { SPEC_LINE_MAX_BYTES, TEMPLATE_ENTRYPOINT_MAX_GLOBAL, specCmdLineBytes, specSteps } from '../api/templateSpecSteps';
import { claimPorts } from '../test/ports';

// The headful supervisor sources its display and capture hold from the guest bundle (image.ts
// HEADFUL_FILES); this is the script it runs, those files put back where they are sourced.
/** A supervisor with the scripts it sources from the guest bundle put back where it sources them. */
const expanded = (sup: string, names: string[]) => {
  const f = guestFiles(sup);
  for (const n of names) expect(sup).toContain(`. $R/${n}\n`);
  return names.reduce((t, n) => t.replace(`. $R/${n}\n`, f[n]), sup);
};
const HEADFUL_EXPANDED = expanded(HEADFUL_SUPERVISOR, ['display.sh', 'hold.sh']);
const BROWSER_EXPANDED = expanded(BROWSER_SUPERVISOR, ['hold.sh']);

const dir = mkdtempSync(join(tmpdir(), 'browser-ep-'));

/** The program the guest's sh runs for a template build's entrypoint: written by the build's
 *  heredoc, then read back by sh -c with the program printed instead of run. */
function throughTheBuild(entrypoint: string, name: string): string {
  const ptApp = join(dir, name);
  // The build step, as template-from-docker.sh writes an explicit entrypoint.
  const build = Bun.spawnSync(['bash', '-c', `cat > "$OUT" << EOF\n#!/bin/sh\nexec sh -c "$ENTRYPOINT_MODE"\nEOF`], {
    env: { ...process.env, OUT: ptApp, ENTRYPOINT_MODE: entrypoint },
  });
  expect(build.exitCode).toBe(0);
  // The boot step, with the program sh -c would run printed instead of run.
  const printed = join(dir, `${name}.print`);
  writeFileSync(printed, readFileSync(ptApp, 'utf8').replace('exec sh -c ', 'printf %s '));
  return Bun.spawnSync(['sh', printed]).stdout.toString();
}

test('the supervisor reaches the guest unchanged through the build heredoc and sh -c', () => {
  expect(throughTheBuild(BROWSER_TEMPLATE_BUILD.entrypoint, 'pt-app')).toBe(BROWSER_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', BROWSER_SUPERVISOR]).exitCode).toBe(0);
  expect(Bun.spawnSync(['sh', '-n', '-c', BROWSER_EXPANDED]).exitCode).toBe(0);
  expect(BROWSER_TEMPLATE).toMatch(/^browser-3d8e0ae1-[0-9a-f]{8}$/);
});

test('every Chromium starts on about:blank, never its New Tab page, whatever the browser\'s CDP access', () => {
  // The New Tab page loaded start.duckduckgo.com (the image's policy); a first load cancelled left a
  // page on its empty document (URL ''), which Playwright's connectOverCDP waited on forever.
  expect(CHROMIUM_START_URL).toBe('about:blank');
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_EXPANDED]) {
    expect(sup).toContain(' /usr/bin/chromium $(cat $R/chromium.flags) about:blank ');
    expect(sup).not.toContain(':+about:blank}');
  }
});

test('each of the proxy\'s own CDP sessions forgets an answer once it arrives', () => {
  // A session that kept every answer grew for the life of the proxy (the keeper: +25.6 MB per 3,000
  // connections with 11 tabs, review of #3993). Each session's map is cleared answer by answer.
  const src = readFileSync(join(import.meta.dir, 'guest/cdp-proxy.cjs'), 'utf8');
  const sessions = src.match(/const pending = new Map\(\);/g) ?? [];
  expect(sessions.length).toBe(2);   // the fingerprint injector and the page keeper
  expect((src.match(/pending\.delete\(msg\.id\)/g) ?? []).length).toBe(sessions.length);
});

test('the guest starts Chromium as the unprivileged user and nothing of the image entrypoint', () => {
  expect(BROWSER_TEMPLATE_BUILD.base_image).toContain('@sha256:');
  expect(BROWSER_SUPERVISOR).toContain('setpriv --reuid=kernel --regid=kernel --init-groups -- /usr/bin/chromium $(cat $R/chromium.flags) ');
  expect(guestFiles(BROWSER_SUPERVISOR)['chromium.flags']).toStartWith('--headless=new --remote-debugging-port=9222 ');
  expect(BROWSER_SUPERVISOR).not.toContain('--remote-allow-origins');
  expect(BROWSER_SUPERVISOR).not.toMatch(/\/wrapper|supervisord|kernel-images-api|Xvfb|chromedriver|pulseaudio/);
});

test('the headless template is the pinned image with the headful image\'s fonts installed by its build, not at boot', () => {
  // A spec build, whose one step the templates route takes as it is; the headful one stays an image build.
  expect([BROWSER_KINDS.headless.route, BROWSER_KINDS.headful.route]).toEqual(['/from-spec', '/from-image']);
  expect<unknown>(specSteps.parse(BROWSER_TEMPLATE_BUILD.steps)).toEqual(BROWSER_TEMPLATE_BUILD.steps);
  expect(BROWSER_TEMPLATE_BUILD).not.toHaveProperty('image');
  expect(HEADFUL_TEMPLATE_BUILD).not.toHaveProperty('steps');
  // from-spec reads the capture condition by this name alone: under the other, the template
  // would be captured the moment its builder booted.
  expect(BROWSER_TEMPLATE_BUILD).not.toHaveProperty('captureCondition');
  // Every package once, the four the headless image already has among them, on one RUN line.
  expect(new Set(DESKTOP_FONT_PACKAGES).size).toBe(32);
  for (const p of ['fonts-noto-cjk', 'fonts-noto-color-emoji', 'fonts-noto-mono', 'fonts-nanum'] as const) expect(DESKTOP_FONT_PACKAGES).toContain(p);
  const [step] = BROWSER_TEMPLATE_BUILD.steps;
  expect(step.op).toBe('run');
  expect(step.cmd).not.toContain('\n');
  expect(Bun.spawnSync(['sh', '-n', '-c', step.cmd]).exitCode).toBe(0);
  // From one dated Ubuntu snapshot and no other source, failing on any fetch that fails.
  expect(step.cmd).toMatch(/^export DEBIAN_FRONTEND=noninteractive S=https:\/\/snapshot\.ubuntu\.com\/ubuntu\/\d{8}T\d{6}Z && /);
  expect(step.cmd).toContain("A='-o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=/tmp/pt-fonts -o Acquire::Retries=5'");
  expect(step.cmd).toContain(`apt-get $A update --error-on=any && apt-get $A install -y --no-install-recommends ${DESKTOP_FONT_PACKAGES.join(' ')} && `);
  // The sources list, the fetched packages and the lists go (the image's apt keeps every package it fetches), then fc-cache.
  expect(step.cmd).toEndWith(' && rm -r /tmp/pt-fonts && apt-get clean && rm -rf /var/lib/apt/lists/* && fc-cache -f');
  // Nothing is fetched at boot, and the entrypoint holds no font package.
  expect(BROWSER_TEMPLATE_BUILD.entrypoint).not.toMatch(/apt-get|fonts-/);
});

/** The watch script as the supervisor writes it into the guest. */
const watchSh = () => guestFiles(BROWSER_SUPERVISOR)['watch.sh'];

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

test('the image\'s policy stops blocking notifications and geolocation, and stays valid JSON', () => {
  const line = guestFiles(BROWSER_SUPERVISOR)['policy.sh'];
  expect(BROWSER_SUPERVISOR).toContain('sh $R/policy.sh');
  const f = join(dir, 'policy.json');
  writeFileSync(f, '{\n  "PasswordManagerEnabled": false,\n  "DefaultNotificationsSetting": 2,\n  "DefaultGeolocationSetting": 2,\n  "TranslateEnabled": false\n}\n');
  expect(Bun.spawnSync(['sh', '-c', line.replaceAll('/etc/chromium/policies/managed/policy.json', f)]).exitCode).toBe(0);
  expect(JSON.parse(readFileSync(f, 'utf8'))).toEqual({ AllowFileSelectionDialogs: false, SpellcheckEnabled: false, PasswordManagerEnabled: false, TranslateEnabled: false });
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
const guestJs = (name: string) => guestFiles(BROWSER_SUPERVISOR)[name];
const proxyJs = () => guestJs('cdp-proxy.js');

// The stand-in listens where Chromium does (9222) and records each request head it gets.
const seen: string[] = [];
let chromium: net.Server | null = null;
let proxy: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { proxy?.kill(); chromium?.close(); });

// Ports of our own here: the program's 3000 and 9222 may be taken on the machine running the test.
// Claimed across the parallel test files (test/ports.ts), below Linux's ephemeral range: the
// browser e2e files beside this one start proxies and Chromiums on ports of their own.
const PROXY = await claimPorts(2);
const CHROME = await claimPorts(2);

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
  // Its own ports are the image's, unless the env (a test, a local run) says otherwise.
  expect(js).toContain(`Number(process.env.PT_PROXY_PORT||${BROWSER_PORT})`);
  expect(js).toContain('Number(process.env.PT_CHROMIUM_PORT||9222)');
  writeFileSync(join(dir, 'cdp-proxy.js'), js);
  writeFileSync(join(dir, 'stealth.cjs'), guestJs('stealth.cjs'));
  // What Chromium answers: its version (naming the browser target) over HTTP, and the upgrade.
  const version = JSON.stringify({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${CHROME}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
  chromium = net.createServer((s) => {
    let head = '';
    s.on('data', (d) => {
      head += d;
      if (!head.includes('\r\n\r\n')) return;
      if (head.startsWith('GET /json/version ')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${version.length}\r\nConnection: close\r\n\r\n${version}`);
      // The proxy's own session (its page keeper, node's WebSocket) is not a client's upgrade.
      if (/^user-agent: node\r$/im.test(head)) return void s.destroy();
      seen.push(head);
      s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
  }).listen(CHROME, '127.0.0.1');
  // No fingerprint in the env: the proxy only joins sockets (the stand-in speaks no CDP).
  proxy = Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'inherit', env: { ...process.env, PT_PROXY_PORT: String(PROXY), PT_CHROMIUM_PORT: String(CHROME), PT_BROWSER_FP: '' },
  });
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

test('an upgrade waits for a Chromium that is still starting instead of answering 503', async () => {
  // A restored browser is handed out once the proxy listens, with its Chromium still starting.
  const port = PROXY + 1, chrome = CHROME + 1;
  writeFileSync(join(dir, 'cdp-proxy.js'), proxyJs());
  writeFileSync(join(dir, 'stealth.cjs'), guestJs('stealth.cjs'));
  const late = Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'inherit', env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(chrome), PT_BROWSER_FP: '' },
  });
  let stand: net.Server | null = null;
  try {
    for (let i = 0; i < 100; i++) {
      const up = await new Promise<boolean>((ok) => {
        const s = net.connect(port, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
      });
      if (up) break;
      await Bun.sleep(50);
    }
    const answer = new Promise<string>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.write(`GET / HTTP/1.1\r\nHost: 3000-x.example\r\n` + Object.entries(ws).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
      });
      let got = '';
      s.on('data', (d) => { got += d; if (got.includes('\r\n\r\n')) { s.destroy(); resolve(got); } });
      s.on('error', reject);
      s.on('close', () => resolve(got));
    });
    await Bun.sleep(700);
    const version = JSON.stringify({ Browser: 'Chrome/155.0.8059.84', webSocketDebuggerUrl: `ws://127.0.0.1:${chrome}/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666` });
    stand = net.createServer((s) => {
      let head = '';
      s.on('data', (d) => {
        head += d;
        if (!head.includes('\r\n\r\n')) return;
        if (head.startsWith('GET /json/version ')) return void s.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${version.length}\r\nConnection: close\r\n\r\n${version}`);
        s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
    }).listen(chrome, '127.0.0.1');
    expect(await answer).toStartWith('HTTP/1.1 101');
  } finally { late.kill(); stand?.close(); }
}, 20_000);

// ── headful ─────────────────────────────────────────────────────────────────

test('the headful supervisor reaches the guest unchanged and starts its display before Chromium', () => {
  expect(throughTheBuild(HEADFUL_TEMPLATE_BUILD.entrypoint, 'pt-app-headful')).toBe(HEADFUL_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', HEADFUL_SUPERVISOR]).exitCode).toBe(0);
  expect(Bun.spawnSync(['sh', '-n', '-c', HEADFUL_EXPANDED]).exitCode).toBe(0);
  expect(HEADFUL_TEMPLATE).toMatch(/^headful-browser-de0a4992-[0-9a-f]{8}$/);
  expect(HEADFUL_TEMPLATE_BUILD.image).toContain('onkernel/chromium-headful@sha256:');
  const asBrowser = 'HOME=/var/lib/platinum-browser setpriv --reuid=kernel --regid=kernel --init-groups --';
  const xvfb = HEADFUL_EXPANDED.indexOf(`${asBrowser} Xvfb :1 -screen 0 1920x1080x24 -dpi 96 -ac -nolisten tcp`);
  const wm = HEADFUL_EXPANDED.indexOf(`DISPLAY=:1 ${asBrowser} openbox --sm-disable`);
  const chromium = HEADFUL_EXPANDED.indexOf(`DISPLAY=:1 TZ="\${PT_BROWSER_TZ:-UTC}" env $e ${asBrowser} /usr/bin/chromium $(cat $R/chromium.flags)`);
  expect(xvfb).toBeGreaterThan(0);
  expect(wm).toBeGreaterThan(xvfb);
  expect(chromium).toBeGreaterThan(wm);
  // Each Chromium start waits (bounded) for the window manager to own the display.
  expect(HEADFUL_EXPANDED).toContain("xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]");
  // The rest is the headless supervisor's: the same watch, proxy, log cap and restart loop.
  const watchOf = (sup: string) => sup.match(/echo ([A-Za-z0-9+/=]+) \| base64 -d >\$R\/watch\.sh/)?.[1];
  expect(watchOf(HEADFUL_EXPANDED)).toBe(watchOf(BROWSER_SUPERVISOR)!);
  for (const line of ['bash $R/watch.sh $c &', 'bash $R/watch.sh logs &', 'node $R/cdp-proxy.js']) expect(HEADFUL_EXPANDED).toContain(line);
  expect(BROWSER_SUPERVISOR).not.toMatch(/DISPLAY=|openbox/);
});

test('headful Chromium draws a maximized X11 window with WebGL, and keeps every other headless flag', () => {
  const dropped = ['--headless=new', '--ozone-platform=headless', '--hide-scrollbars'];
  for (const f of [...dropped, '--window-size=1920,1080', '--disable-software-rasterizer']) expect(HEADFUL_FLAGS).not.toContain(f);
  for (const f of ['--ozone-platform=x11', '--start-maximized', '--enable-unsafe-swiftshader']) expect(HEADFUL_FLAGS).toContain(f);
  expect(HEADFUL_FLAGS.filter((f) => !CHROMIUM_FLAGS.includes(f)).sort()).toEqual(['--ozone-platform=x11', '--start-maximized']);
  expect(CHROMIUM_FLAGS.filter((f) => !HEADFUL_FLAGS.includes(f)).sort()).toEqual([...dropped].sort());
  // The fingerprint's window size and headless-only screen switch stay out: the display and the
  // window manager set both.
  expect(HEADFUL_EXPANDED).not.toContain('--window-size=');
  expect(HEADFUL_EXPANDED).not.toContain('--screen-info=');
  expect(HEADFUL_EXPANDED).toContain('"--user-agent=$PT_BROWSER_UA"');
});

test('headful openbox keeps a top bar out of the maximized window: the image config plus margins, else a minimal one, said', () => {
  const display = guestFiles(HEADFUL_SUPERVISOR)['display.sh'];
  const lines = display.split('\n');
  const conf = [lines.find((l) => l.startsWith("m='"))!, lines.find((l) => l.startsWith('sed '))!].join('\n');
  expect(conf).toContain('/etc/xdg/openbox/rc.xml');
  expect(display).toContain('openbox --sm-disable --config-file $o\n');
  expect(conf).toContain(' o=$R/openbox.xml\n');
  const run = (rc: string | null) => {
    const d = mkdtempSync(join(tmpdir(), 'openbox-'));
    if (rc !== null) writeFileSync(join(d, 'rc.xml'), rc);
    const r = Bun.spawnSync(['sh', '-c', `R=${d}\n${conf.replaceAll('/etc/xdg/openbox/rc.xml', join(d, 'rc.xml'))}`]);
    return { log: r.stdout.toString() + r.stderr.toString(), xml: readFileSync(join(d, 'openbox.xml'), 'utf8') };
  };
  const margins = '<margins><top>32</top></margins>';
  expect(HEADFUL_WORK_AREA).toEqual({ top: 32, bottom: 0 });
  // The image's config, shaped as the pinned one (its mouse bindings matter): kept, the margins added last.
  const image = '<?xml version="1.0"?>\n<openbox_config xmlns="http://openbox.org/3.4/rc">\n  <theme><name>kernel-light</name></theme>\n  <mouse/>\n</openbox_config>\n';
  expect(run(image)).toEqual({ log: '', xml: image.replace('</openbox_config>', `${margins}</openbox_config>`) });
  // None in the image (sed says so in the log), or one with nowhere to put them: a minimal config that still has the bar.
  const minimal = `<openbox_config>${margins}</openbox_config>\n`;
  expect(run(null)).toMatchObject({ xml: minimal, log: expect.stringContaining('rc.xml') });
  expect(run('<openbox_config/>').xml).toBe(minimal);
});

test('a headful template never serves a headless create, nor the other way round', () => {
  expect(kindOfTemplate(HEADFUL_TEMPLATE)).toBe('headful');
  expect(kindOfTemplate(BROWSER_TEMPLATE)).toBe('headless');
  expect(kindOfTemplate(null)).toBe('headless');
  for (const p of BROWSER_TEMPLATE_PREFIXES) expect(HEADFUL_TEMPLATE.startsWith(p)).toBe(false);
  for (const p of HEADFUL_TEMPLATE_PREFIXES) expect(BROWSER_TEMPLATE.startsWith(p)).toBe(false);
});

/** The wait a captured guest holds in, as the supervisor runs it, on paths under a temp dir. */
function holdWait(d: string): string[] {
  const line = BROWSER_EXPANDED.split('\n').find((l) => l.includes("bash -c 'exec 4<>"))!;
  const cmd = /bash -c '([^']*)'/.exec(line)![1];
  return ['bash', '-c', cmd.replaceAll('/run/pt-browser/go', join(d, 'go')).replaceAll('/etc/pt-env', join(d, 'pt-env'))];
}
const exited = (p: ReturnType<typeof Bun.spawn>, ms: number) =>
  Promise.race([p.exited.then(() => true), Bun.sleep(ms).then(() => false)]);

test('the template is captured held before Chromium, with the builder env, never with a running Chromium', () => {
  expect(BROWSER_TEMPLATE_BUILD.capture).toBe('stateful');
  expect(BROWSER_TEMPLATE_BUILD.capture_env).toEqual({ PT_BROWSER_CAPTURE: '1' });
  expect(BROWSER_TEMPLATE_BUILD.capture_condition.cmd).toBe('test -f /run/pt-browser/warm');
  const hold = BROWSER_EXPANDED.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const ready = BROWSER_EXPANDED.indexOf(': >/run/pt-browser/warm');
  const killAll = BROWSER_EXPANDED.indexOf('kill -9', hold);
  const loop = BROWSER_EXPANDED.indexOf('while :; do\n  for d in /proc');
  const proxy = BROWSER_EXPANDED.indexOf('node $R/cdp-proxy.js');
  const exported = BROWSER_EXPANDED.indexOf('export "$l"');
  // The builder's Chromium is killed before the capture condition can pass, and the CDP proxy
  // and the customer-facing Chromium loop start only after the hold, with the create's env.
  expect(hold).toBeGreaterThan(0);
  expect(killAll).toBeGreaterThan(hold);
  expect(ready).toBeGreaterThan(killAll);
  expect(exported).toBeGreaterThan(ready);
  expect(proxy).toBeGreaterThan(exported);
  expect(loop).toBeGreaterThan(proxy);
  // The warm-up never touches the customer's profile.
  const warm = BROWSER_EXPANDED.slice(hold, ready);
  expect(warm).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile about:blank &');
  // The headful template is captured the same way, with its display up before the hold: the
  // image keeps the display server and window manager, and a restore starts only Chromium.
  expect(HEADFUL_TEMPLATE_BUILD).toMatchObject({ capture: 'stateful', capture_condition: BROWSER_TEMPLATE_BUILD.capture_condition,
    capture_env: BROWSER_TEMPLATE_BUILD.capture_env });
  const hHold = HEADFUL_EXPANDED.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]');
  const hReady = HEADFUL_EXPANDED.indexOf(': >/run/pt-browser/warm');
  const hDisplay = HEADFUL_EXPANDED.indexOf(' Xvfb :1 ');
  const hWm = HEADFUL_EXPANDED.indexOf('openbox --sm-disable');
  const hProxy = HEADFUL_EXPANDED.indexOf('node $R/cdp-proxy.js');
  const hExported = HEADFUL_EXPANDED.indexOf('export "$l"');
  expect(hDisplay).toBeGreaterThan(0);
  expect(hWm).toBeGreaterThan(hDisplay);
  expect(hHold).toBeGreaterThan(hWm);
  expect(hReady).toBeGreaterThan(hHold);
  expect(hExported).toBeGreaterThan(hReady);
  expect(hProxy).toBeGreaterThan(hExported);
  // Its warm-up Chromium waits for the display and draws on it, never on the customer's profile.
  const hWarm = HEADFUL_EXPANDED.slice(hHold, hReady);
  expect(hWarm).toContain('xprop -root _NET_SUPPORTING_WM_CHECK');
  expect(hWarm).toContain('DISPLAY=:1 ');
  expect(hWarm).toContain('/usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=/run/pt-browser/warm-profile about:blank &');
  // A warm-up that died (no display) ends the wait at once.
  expect(hWarm).toContain('|| ! kill -0 $c 2>/dev/null ||');
  // It is marked ready either way, loudly when the warm-up never answered: refusing would abort
  // the capture, and three aborts turn warm starts off for the shared template (seedBaker.ts).
  expect(HEADFUL_EXPANDED).toContain('[ -n "$w" ] || echo "[pt-browser] WARNING: warm-up never answered"');
  // boot_id is read before the image is taken, so every copy of one image shares it.
  expect(HEADFUL_EXPANDED.slice(HEADFUL_EXPANDED.indexOf('[ -n "$w" ] ||'))).toMatch(/^[^\n]*\n  cat \/proc\/sys\/kernel\/random\/boot_id >\/dev\/null\n  : >\/run\/pt-browser\/warm\n/);
  expect(BROWSER_EXPANDED).not.toContain('kill -0 $c');
  // The headless supervisor has no display.
  expect(BROWSER_EXPANDED).not.toContain('Xvfb');
  // Both still fit a global template's entrypoint cap (both templates are global), as a
  // from-image build takes it and as a from-spec build's Dockerfile line.
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) {
    expect(b.global).toBe(true);
    expect(Buffer.byteLength(b.entrypoint, 'utf8')).toBeLessThanOrEqual(TEMPLATE_ENTRYPOINT_MAX_GLOBAL);
    expect(specCmdLineBytes(b.entrypoint)).toBeLessThanOrEqual(SPEC_LINE_MAX_BYTES);
  }
  // The headless template is a spec build, which writes its entrypoint as one Containerfile line
  // (hosts specToDockerfile): the SPEC_LINE_MAX_BYTES bound above is the one it must keep.
  expect(BROWSER_KINDS.headless.route).toBe('/from-spec');
  // Each supervisor holds before Chromium from the guest bundle's hold.sh, not inline.
  for (const sup of [BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR]) expect(sup).not.toContain('if [ -n "$PT_BROWSER_CAPTURE" ]');
});

test('a released guest takes its fingerprint from the create env, each value literal', () => {
  // The builder's env has no fingerprint; the proxy and Chromium read it from their env.
  // The export reads the snapshot the hold checked (ENV_COMPLETE_WAIT), through a here-document:
  // its expansion of $pt_env is never expanded again, so a value stays literal.
  const all = BROWSER_EXPANDED.split('\n');
  const at = all.findIndex((l) => l.includes('export "$l"'));
  const line = `pt_env=$(cat /etc/pt-env)\n${all.slice(at, at + 3).join('\n')}`;
  const d = mkdtempSync(join(tmpdir(), 'browser-env-'));
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  writeFileSync(join(d, 'pt-env'), [
    'PT_BROWSER_START=1', `PT_BROWSER_UA=${ua}`, 'PT_BROWSER_FP=eyJhIjoxfQ==', 'PT_BROWSER_LANG=$(touch pwned)',
    'PT_BROWSER_SCREEN={0,0 1920x1080 workAreaTop=0 workAreaBottom=40}', 'OTHER=no', '',
  ].join('\n'));
  const r = Bun.spawnSync(['sh', '-c', `${line.replaceAll('/etc/pt-env', join(d, 'pt-env'))}
printf '%s\n' "$PT_BROWSER_UA" "$PT_BROWSER_FP" "$PT_BROWSER_LANG" "$PT_BROWSER_SCREEN" "\${OTHER-unset}"`], { cwd: d });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString().split('\n').slice(0, 5)).toEqual([
    ua, 'eyJhIjoxfQ==', '$(touch pwned)', '{0,0 1920x1080 workAreaTop=0 workAreaBottom=40}', 'unset',
  ]);
  expect(Bun.spawnSync(['test', '-e', join(d, 'pwned')]).exitCode).toBe(1);
});

test('the listener check releases a held guest and answers once the CDP proxy listens', () => {
  const d = mkdtempSync(join(tmpdir(), 'browser-listen-'));
  const tcp = join(d, 'tcp');
  const cmd = proxyListeningCmd(0.1)[2].replaceAll('/run/pt-browser/go', join(d, 'go')).replaceAll('/proc/net/tcp', tcp);
  const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
  // Only Chromium's own port (9222, 240E) listens, and port 3000 as a client's connection: no.
  writeFileSync(tcp, head
    + '   0: 0100007F:240E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0\n'
    + '   1: 0100007F:9C40 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000     0        0 2 1 0 20 4 30 10 -1\n');
  expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(1);
  writeFileSync(tcp, head + '   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3 1 0 100 0 0 10 0\n');
  expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(0);
  // It writes the release FIFO first, as the CDP probe does.
  expect(proxyListeningCmd(1)[2]).toStartWith(cdpProbeCmd(1)[2].split('exec node')[0]);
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
    // A generous ceiling for what must happen (it returns as soon as it does): on a loaded CI
    // runner 2 s was not enough and this failed main's deploy (2026-12-03, 862975888).
    expect(await exited(a.p, 10_000)).toBe(true);
    // Started by the create's env, which the host writes after it reseeds the guest.
    expect(await exited(b.p, 1)).toBe(false);
    writeFileSync(join(b.d, 'pt-env'), 'PT_BROWSER_START=1\n');
    expect(await exited(b.p, 10_000)).toBe(true);
  } finally { a.p.kill(9); b.p.kill(9); }
  const d = a.d;
  // A probe of a browser that is not held (no FIFO) neither blocks nor fails.
  const none = cdpProbeCmd(1)[2].split('; exec node')[0].replaceAll('/run/pt-browser/go', join(d, 'absent'));
  expect(Bun.spawnSync(['sh', '-c', `${none}; true`]).exitCode).toBe(0);
}, 30_000);

// The image's own policy (Dev guest, 2026-12-03) with the two permission lines the image ships.
const IMAGE_POLICY = `{
  "PasswordManagerEnabled": false,
  "DefaultNotificationsSetting": 2,
  "DefaultGeolocationSetting": 2,
  "DefaultSearchProviderEnabled": true,
  "NewTabPageLocation": "https://start.duckduckgo.com/",
  "ExtensionSettings": {
    "*": {
      "allowed_types": ["extension"],
      "install_sources": ["*"]
    }
  }
}
`;

test('the boot policy edit: permissions at their defaults, new tabs blank, no file dialog, valid JSON, idempotent', () => {
  const d = mkdtempSync(join(tmpdir(), 'browser-policy-'));
  const f = join(d, 'policy.json');
  writeFileSync(f, IMAGE_POLICY);
  const cmd = guestFiles(BROWSER_SUPERVISOR)['policy.sh'].replaceAll('/etc/chromium/policies/managed/policy.json', f);
  expect(cmd).toContain(f);
  expect(UNBLOCK_PERMISSIONS).toContain('NewTabPageLocation');
  for (let run = 0; run < 2; run++) {           // a cold boot runs it again on the same file
    expect(Bun.spawnSync(['sh', '-c', cmd]).exitCode).toBe(0);
    const p = JSON.parse(readFileSync(f, 'utf8'));
    expect(p.NewTabPageLocation).toBe('about:blank');
    expect(p.AllowFileSelectionDialogs).toBe(false);
    expect(p.SpellcheckEnabled).toBe(false);
    expect(p.DefaultNotificationsSetting).toBeUndefined();
    expect(p.DefaultGeolocationSetting).toBeUndefined();
    expect(p.PasswordManagerEnabled).toBe(false);
    expect(readFileSync(f, 'utf8').match(/AllowFileSelectionDialogs/g)).toHaveLength(1);
  }
});
