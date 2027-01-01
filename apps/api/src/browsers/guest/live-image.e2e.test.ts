// A live image's restore (image.ts LIVE_SH, guest/cdp-proxy.cjs liveApply), run for real against a
// local Chromium. The "guest" is a user, mount and PID namespace: /etc is a copy (so the restore
// renames /etc/localtime as in the guest, and the live policy is in Chromium's managed policy
// directory) and /proc shows only this test's processes (so the restore's kills reach only this
// Chromium). Chromium starts as the builder starts it: the class's launch identity, no TZ. The
// "restore" then runs the supervisor's own snippets (LIVE_ZONE, KILL_RESEEDED) and writes the
// release; the CDP proxy, started in live mode before it as in the builder, applies the identity.
// Skipped where no Chromium is found (PT_TEST_CHROME, or playwright's cache) or where this user may
// not make a user namespace.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS, KILL_NETWORK, KILL_RESEEDED, LIVE_POLICY, LIVE_POLICY_FILE, LIVE_RESEED, LIVE_ZONE, liveProfileWait } from '../image';
import { liveClassEnv } from '../liveImage';
import { type Fingerprint, fingerprintFor } from '../fingerprint';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  const cache = join(homedir(), '.cache/ms-playwright');
  if (!existsSync(cache)) return null;
  for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    const p = join(cache, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  return null;
}
const chrome = findChrome();
const userns = process.platform === 'linux' && Bun.spawnSync(['unshare', '-rmpf', '--mount-proc', 'true']).exitCode === 0;
const ok = !!chrome && userns;
// Two addresses of this machine that are not loopback, [to, from]: a client bound to `from` that
// connects to `to` is a client from outside for the proxy (the remote address it sees is neither
// 127.x nor its own). Found by trying each pair against a listener (node's: bun's net ignores a
// bound source), since a NAT rule may rewrite a source (Docker masquerades 172.x on this box).
const addrs = [...new Set(Object.values(networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a!.address))];
const outside: string[] = (() => {
  if (addrs.length < 2) return [];
  const js = `const net=require('net');const pairs=${JSON.stringify(addrs.flatMap((t) => addrs.filter((f) => f !== t).map((f) => [t, f])))};`
    + `(async()=>{for(const [to,from] of pairs){const r=await new Promise((res)=>{const srv=net.createServer((s)=>{res(s.remoteAddress!==s.localAddress&&!/^(::ffff:)?127\\./.test(s.remoteAddress));s.destroy();srv.close();});`
    + `srv.listen(0,'0.0.0.0',()=>{const c=net.connect({port:srv.address().port,host:to,localAddress:from});c.on('error',()=>{srv.close();res(false);});});setTimeout(()=>res(false),2000);});`
    + `if(r){console.log(JSON.stringify([to,from]));process.exit(0)}}console.log('[]');process.exit(0)})()`;
  try { return JSON.parse(Bun.spawnSync(['node', '-e', js], { timeout: 20_000 }).stdout.toString().trim() || '[]'); } catch { return []; }
})();
const chromeVersion = () => /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
afterAll(() => { for (const p of procs) p.kill(9); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function cdp(url: string) {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, (x) => r(x.result ?? x)); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}
const until = async (f: () => boolean | Promise<boolean>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(50); }
  return false;
};
const answers = async (port: number) => !!(await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null));

const triples = (t: string) => t.trim().split('\n').filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number));
/** The builder: Chromium on the class's identity, no TZ, in its namespace, and the CDP proxy in live
 *  mode in front of it. `restore(zone)` runs the supervisor's zone switch and kills, as at a restore,
 *  and lists the namespace's Chromium processes before and after. */
async function builder(port: number, host = '127.0.0.1') {
  const T = mkdtempSync(join(tmpdir(), 'pt-live-'));
  dirs.push(T);
  for (const d of ['etc', 'run', 'run/live', 'launch', 'profile']) mkdirSync(join(T, d));
  // The guest bundle's profile tool, where the supervisor's snippets run it ($R/live-profile.js).
  writeFileSync(join(T, 'run', 'live-profile.js'), readFileSync(join(import.meta.dir, 'live-profile.cjs')));
  Bun.spawnSync(['cp', '-a', '/etc/.', join(T, 'etc')]);
  const pol = join(T, 'etc', LIVE_POLICY_FILE.replace(/^\/etc\//, ''));
  mkdirSync(pol.replace(/\/[^/]+$/, ''), { recursive: true });
  writeFileSync(pol, JSON.stringify(LIVE_POLICY));
  const flags = CHROMIUM_FLAGS.filter((f) => f !== '--metrics-recording-only')
    .map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}` : f.startsWith('--user-data-dir=') ? `--user-data-dir=${T}/profile` : f)
    .map((f) => `'${f}'`).join(' ');
  const list = `for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium*|chrome*|exe) t=$(tr '\\0' ' ' <$d/cmdline | grep -o -e '--type=[a-z-]*' -e 'utility-sub-type=[a-zA-Z.]*' | tr '\\n' ' '); echo "\${d#/proc/} \${t:-browser}";; esac; done`;
  // The builder as LIVE_SH runs it: Chromium on the class's identity with no TZ, settled (it watches
  // /etc/localtime only from about 3 s after its start: an after-startup task; local Chromium 159,
  // 2026-12-04: a swap at 2 s was never seen, at 4 s always), its tabs closed, its network state
  // cleared and its network service killed, its profile audited; then held until the restore. For
  // the test only, the pages holding a fork-detection flag are listed (flags-built). Granted any CPU
  // (the file anycpu), the restore reseeds as LIVE_SH does, with every Chromium process stopped
  // meanwhile so that what the reseed left can be read before Chromium draws again; once the test
  // has drawn, the browser process's flags are read again.
  const tool = `node ${join(import.meta.dir, 'live-profile.cjs')}`;
  const pagesOf = (filter: string) => `node -e 'for(const p of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")))if(${filter})for(const a of p.pages)console.log(p.pid,a)' ${T}/flags-built`;
  const read = (filter: string) => `${pagesOf(filter)} | while read -r p a; do printf '%s %s ' $p $a; dd if=/proc/$p/mem bs=4 count=1 skip=$a iflag=skip_bytes status=none | od -An -tu4; done`;
  const chromiumPids = `for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium*|chrome*) echo \${d#/proc/};; esac; done`;
  const script = `R=${T}/run
mount --bind ${T}/etc /etc || exit 9
'${chrome}' ${flags} about:blank ${FINGERPRINT_FLAGS} >/dev/null 2>&1 &
echo $! >${T}/chrome.pid
i=0; until curl -sf -m 1 http://127.0.0.1:${port + 1}/json/version >/dev/null 2>&1 || [ $i -ge 200 ]; do sleep 0.1; i=$((i + 1)); done
sleep 5
${tool} close ${port + 1}
${tool} clean ${port + 1}
${KILL_NETWORK}
sleep 2
${liveProfileWait(`${T}/profile`)}
${tool} audit ${T}/profile >${T}/audit 2>&1; echo $? >${T}/built.code
${tool} flags >${T}/flags-built
mv ${T}/built.code ${T}/built
until [ -f ${T}/swap ]; do sleep 0.02; done
R=${T}/run PT_BROWSER_TZ=$(cat ${T}/swap)
(${list}) >${T}/before
${LIVE_ZONE}
if [ -f ${T}/anycpu ]; then
  export PT_BROWSER_LIVE_ANY_CPU=1
  cs=$(${chromiumPids}); kill -STOP $cs
  { ${LIVE_RESEED}; } >${T}/reseed.log 2>&1
  echo "rs=$rs" >>${T}/reseed.log
  (${read('true')}) >${T}/flags-reseeded
  kill -CONT $cs
fi
${KILL_RESEEDED}
: >${T}/swapped
sleep 1.5; (${list}) >${T}/after; : >${T}/listed
if [ -f ${T}/anycpu ]; then
  i=0; until [ -f ${T}/drawn ] || [ $i -ge 600 ]; do sleep 0.05; i=$((i + 1)); done
  (${read('p.kind==="browser"')}) >${T}/flags-drawn.new && mv ${T}/flags-drawn.new ${T}/flags-drawn
fi
while kill -0 $(cat ${T}/chrome.pid) 2>/dev/null; do sleep 0.1; done
: >${T}/chrome-exited
sleep 600`;
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: T, ...liveClassEnv('us-en-bare') };
  const ns = Bun.spawn(['unshare', '-rmpf', '--mount-proc', '--kill-child', 'sh', '-c', script], { env, stdout: 'ignore', stderr: 'inherit' });
  procs.push(ns);
  let log = '';
  let proxy: ReturnType<typeof Bun.spawn> | null = null;
  // The CDP proxy, in live mode from the builder on; started again as the supervisor's loop does.
  const startProxy = () => {
    const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
      env: { PATH: env.PATH, ...liveClassEnv('us-en-bare'), PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: host,
        PT_RUN_DIR: join(T, 'run'), PT_BROWSER_FP_FILE: join(T, 'launch', 'fp'), PT_CONSOLE_EVENTS_FILE: join(T, 'launch', 'console-events'),
        PT_CDP_FILTER_FILE: join(T, 'launch', 'cdp-filter.cjs') },
      stdout: 'pipe', stderr: 'inherit',
    });
    procs.push(p);
    (async () => { for await (const b of p.stdout as any) log += Buffer.from(b).toString(); })();
    return p;
  };
  proxy = startProxy();
  // The settle, a cookie store's write (31 s, when the builder's startup requests set a cookie) and
  // the profile's first write: up to a minute and a half on a loaded box.
  expect(await until(() => existsSync(join(T, 'built')), 90_000)).toBe(true);
  return {
    T, log: () => log,
    audit: () => ({ exit: readFileSync(join(T, 'built'), 'utf8').trim(), out: readFileSync(join(T, 'audit'), 'utf8').trim() }),
    async restore(zone: string, fp: Fingerprint, mode: 'live' | 'restart', opts = '', afterKills?: () => void) {
      writeFileSync(join(T, 'swap'), zone);
      expect(await until(() => existsSync(join(T, 'swapped')), 10_000)).toBe(true);
      afterKills?.();
      writeFileSync(join(T, 'launch', 'fp'), Buffer.from(JSON.stringify(fp)).toString('base64') + '\n');
      writeFileSync(join(T, 'run', 'live-opts'), opts);
      writeFileSync(join(T, 'run', 'live-mode'), `${mode}\n`);
      writeFileSync(join(T, 'run', 'released'), '');
    },
    async restartProxy() { proxy!.kill(9); await proxy!.exited; log = ''; proxy = startProxy(); },
    procs: async () => {
      expect(await until(() => existsSync(join(T, 'listed')), 10_000)).toBe(true);
      const parse = (f: string) => readFileSync(join(T, f), 'utf8').trim().split('\n').map((l) => { const [pid, ...t] = l.trim().split(/\s+/); return { pid, type: t.join(' ') }; });
      return { before: parse('before'), after: parse('after') };
    },
    chromeExited: () => existsSync(join(T, 'chrome-exited')),
    /** Before the restore: as a create granted any CPU (LIVE_ANY_CPU_ENV). */
    anyCpu: () => writeFileSync(join(T, 'anycpu'), ''),
    /** The reseed's log and $rs, and each listed flag page as the reseed left it: [pid, address, value]. */
    reseeded: () => {
      const log = readFileSync(join(T, 'reseed.log'), 'utf8');
      return { log, rs: /^rs=(.*)$/m.exec(log)?.[1] ?? '', flags: triples(readFileSync(join(T, 'flags-reseeded'), 'utf8')) };
    },
    /** The browser process's flag pages once the test has drawn from it: [pid, address, value]. */
    async drawn() {
      writeFileSync(join(T, 'drawn'), '');
      expect(await until(() => existsSync(join(T, 'flags-drawn')), 10_000)).toBe(true);
      return triples(readFileSync(join(T, 'flags-drawn'), 'utf8'));
    },
    /** The pages holding a fork-detection flag in the builder, per process the restore keeps. */
    flagsBuilt: () => JSON.parse(readFileSync(join(T, 'flags-built'), 'utf8')) as { pid: number; kind: string; pages: number[] }[],
  };
}

/** The status line an upgrade at the proxy is answered with (within `ms`), or '' when none. */
function upgradeStatus(port: number, ms: number, host = '127.0.0.1', localAddress?: string): Promise<string> {
  // From another source address: node's net binds it (bun's ignores localAddress, and the proxy
  // then sees its own address, a client from inside the guest).
  if (localAddress) {
    const js = `const s=require('net').connect({port:${port},host:${JSON.stringify(host)},localAddress:${JSON.stringify(localAddress)}});let b='';`
      + `const done=(v)=>{console.log(JSON.stringify([v,s.localAddress]));process.exit(0)};setTimeout(()=>done(''),${ms});`
      + `s.on('connect',()=>s.write('GET / HTTP/1.1\\r\\nHost: x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n'));`
      + `s.on('data',(d)=>{b+=d.toString('latin1');if(b.includes('\\r\\n'))done(b.split('\\r\\n')[0])});s.on('error',()=>done(''));`;
    const p = Bun.spawn(['node', '-e', js], { stdout: 'pipe' });
    return new Response(p.stdout).text().then((t) => {
      const [status, from] = JSON.parse(t.trim().split('\n').pop() || '["",""]');
      if (from && from !== localAddress) throw new Error(`the client left from ${from}, not ${localAddress}`);
      return status;
    });
  }
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    let b = '';
    const done = (v: string) => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(''), ms);
    s.on('connect', () => s.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    s.on('data', (d) => { b += d.toString('latin1'); if (b.includes('\r\n')) done(b.split('\r\n')[0]); });
    s.on('error', () => done(''));
  });
}
const outer = async (c: Awaited<ReturnType<typeof cdp>>, targetId: string) => (await audit(c, targetId)).outer;

/** What a page reads of the identity, in the page target given. */
const AUDIT = `({ ua: navigator.userAgent, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, screen: [screen.width, screen.height],
  avail: [screen.availTop, screen.availHeight], outer: [outerWidth, outerHeight], pos: [screenX, screenY],
  dw: matchMedia('(device-width: ' + screen.width + 'px)').matches, langs: navigator.languages })`;
async function audit(c: Awaited<ReturnType<typeof cdp>>, targetId: string) {
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  return (await c.send('Runtime.evaluate', { expression: AUDIT, returnByValue: true }, sessionId)).result.value;
}

// Below every other guest test's range (cdp-proxy 21000-29000, webshare 23000-25000, guest 26000-28000):
// they run beside this file, and a proxy of theirs meeting a Chromium of this one read its Linux UA.
const PORT = 17000 + Math.floor(Math.random() * 1400) * 2;

test.skipIf(!ok)('a live restore: renderers and the network service start again, then the zone, screen, window and first tab are the browser\'s before a client gets through', async () => {
  const g = await builder(PORT);
  // The builder cleared its network state and killed its network service: its profile is fit to share.
  expect(g.audit()).toEqual({ exit: '0', out: '' });
  // Before the release a client from inside the guest (the builder's watch) gets through at once.
  const pre = await cdp(`ws://127.0.0.1:${PORT}/`);
  expect((await pre.send('Browser.getVersion')).product).toContain('Chrome/');
  pre.close();
  // A screen, window and zone other than the builder's (1920x1080, UTC).
  const fp = { ...fingerprintFor('live-e2e', { country: 'US', timezone: 'Asia/Tokyo' }, chromeVersion()),
    screen: { width: 1600, height: 900 }, workArea: { top: 32, bottom: 0 }, window: { width: 1600, height: 868 } };
  const t0 = Date.now();
  await g.restore('Asia/Tokyo', fp, 'live');
  const c = await cdp(`ws://127.0.0.1:${PORT}/`);
  const through = Date.now() - t0;
  // The first tab exists when the client is let through: exactly one page, made after the release.
  const pages = (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
  expect(pages.length).toBe(1);
  const first = await audit(c, pages[0].targetId);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const second = await audit(c, targetId);
  c.close();
  for (const r of [first, second]) {
    expect(r.tz).toBe('Asia/Tokyo');
    expect(r.ua).toBe(fp.userAgent);
    expect(r.screen).toEqual([1600, 900]);
    expect(r.avail).toEqual([32, 868]);
    expect(r.dw).toBe(true);
    expect(r.langs).toEqual(fp.languages);
  }
  expect(first.outer).toEqual([1600, 868]);
  expect(first.pos).toEqual([0, 32]);
  expect(g.log()).toMatch(/live image: identity applied in \d+ ms \(zone Asia\/Tokyo, screen 1600x900, window 1600x868\)/);
  // Every renderer and the network service of the image were killed, and Chromium started new ones.
  const { before, after } = await g.procs();
  const net = (l: { pid: string; type: string }[]) => l.filter((p) => p.type.includes('NetworkService')).map((p) => p.pid);
  const renderers = (l: { pid: string; type: string }[]) => l.filter((p) => p.type.includes('--type=renderer')).map((p) => p.pid);
  expect(net(before).length).toBe(1);
  expect(net(after).length).toBe(1);
  expect(net(after)[0]).not.toBe(net(before)[0]);
  expect(renderers(before).length).toBeGreaterThan(0);
  for (const pid of renderers(before)) expect(renderers(after)).not.toContain(pid);
  // The browser process itself goes on: its random state is the image's (image.ts LIVE_SH).
  const browser = (l: { pid: string; type: string }[]) => l.filter((p) => p.type === 'browser').map((p) => p.pid);
  expect(browser(after)).toEqual(browser(before));
  expect(g.chromeExited()).toBe(false);
  console.log(`live restore: client through ${through} ms after the release`);
}, 180_000);

test.skipIf(!ok)('a first tab that reads another zone closes Chromium, for a start with TZ, and no client gets the image\'s', async () => {
  const g = await builder(PORT + 2);
  const fp = fingerprintFor('live-e2e-zone', { country: 'US', timezone: 'Europe/Paris' }, chromeVersion());
  // The supervisor set Tokyo; the fingerprint says Paris (as if the swap had not reached Chromium).
  await g.restore('Asia/Tokyo', fp, 'live');
  expect(await until(() => g.chromeExited(), 15_000)).toBe(true);
  expect(g.log()).toContain('the first tab reads the zone "Asia/Tokyo", not "Europe/Paris"; restarting Chromium');
  expect(g.log()).not.toContain('identity applied');
}, 180_000);

test.skipIf(!ok)('released for a restart, the image\'s Chromium takes no client and gets no identity', async () => {
  const g = await builder(PORT + 4);
  const fp = fingerprintFor('live-e2e-restart', { country: 'US' }, chromeVersion());
  await g.restore('UTC', fp, 'restart');
  // A client waits for the Chromium that replaces it (the supervisor's loop starts one): none here.
  // It never gets the image's Chromium: past the wait (15 s) it is refused, not let through.
  const t0 = Date.now();
  expect(await upgradeStatus(PORT + 4, 20_000)).toBe('HTTP/1.1 503 Service Unavailable');
  expect(Date.now() - t0).toBeGreaterThan(14_000);
  expect(g.log()).toContain('live image: restart; waiting for the new Chromium');
  expect(g.log()).not.toContain('identity applied');
  // The image's Chromium never got a tab from the proxy.
  const list = await fetch(`http://127.0.0.1:${PORT + 5}/json/list`).then((r) => r.json()) as { type: string }[];
  expect(list.filter((t) => t.type === 'page').length).toBe(0);
}, 180_000);

test.skipIf(!ok)('every new window of the live Chromium gets the fingerprint\'s size before its page runs: a new window, a new context, a popup, the page reopened after the last closed', async () => {
  const g = await builder(PORT + 6);
  const fp = { ...fingerprintFor('live-e2e-win', { country: 'US' }, chromeVersion()),
    screen: { width: 1536, height: 864 }, workArea: { top: 32, bottom: 0 }, window: { width: 1536, height: 832 } };
  await g.restore(fp.timezone, fp, 'live');
  // A site: what a page reads is read in its own document, which the injector holds until the
  // window is sized (a CDP client could read the initial about:blank before; no site ever runs there).
  const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('<title>site</title><p>hi</p>', { headers: { 'content-type': 'text/html' } }) });
  procs.push({ kill: () => site.stop(true) });
  const url = `http://127.0.0.1:${site.port}/`;
  const c = await cdp(`ws://127.0.0.1:${PORT + 6}/`);
  const onSite = async (targetId: string, attached?: string) => {
    const sessionId = attached ?? (await c.send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    let r: any = null;
    // Up to 15 s: a loaded CI box (load 50 on 16 cores) took over 5 s for the reopened page's site.
    for (let i = 0; i < 300; i++) {
      r = (await c.send('Runtime.evaluate', { expression: `document.title === 'site' && [outerWidth, outerHeight]`, returnByValue: true }, sessionId)).result?.value;
      if (r) return r;
      await Bun.sleep(50);
    }
    return r;
  };
  const want = [1536, 832];
  const first = (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page');
  expect(await outer(c, first.targetId)).toEqual(want);
  // A new tab in a new window (Puppeteer's newPage in a new window, a target=_blank click).
  const win = await c.send('Target.createTarget', { url, newWindow: true });
  expect(await onSite(win.targetId)).toEqual(want);
  // A page in a new browser context (Playwright's newContext, Puppeteer's createBrowserContext).
  const { browserContextId } = await c.send('Target.createBrowserContext');
  const inCtx = await c.send('Target.createTarget', { url, browserContextId });
  expect(await onSite(inCtx.targetId)).toEqual(want);
  // A popup gets the fingerprint's size, with a size of its own or none: a regular Chromium started
  // with the fingerprint's --window-size and --screen-info gives a popup that asked for 500x400 its
  // 1536x832 too (CfT 159 locally, 2026-12-04; without --screen-info it gives 800x600).
  const { sessionId } = await c.send('Target.attachToTarget', { targetId: first.targetId, flatten: true });
  const known = new Set([first.targetId, win.targetId, inCtx.targetId]);
  const opened = async (features: string) => {
    await c.send('Runtime.evaluate', { expression: `window.open(${JSON.stringify(url)}, '_blank', ${JSON.stringify(features)}); 1`, userGesture: true }, sessionId);
    let t: any = null;
    await until(async () => { t = (await c.send('Target.getTargets')).targetInfos.find((x: any) => x.type === 'page' && !known.has(x.targetId)); return !!t; }, 5000);
    known.add(t.targetId);
    return onSite(t.targetId);
  };
  expect(await opened('popup')).toEqual(want);
  expect(await opened('popup,width=500,height=400')).toEqual(want);
  // Every page closed: the proxy reopens one (part 5), in a window of the fingerprint's size too.
  const closed = new Set<string>();
  for (const t of (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page')) {
    closed.add(t.targetId);
    await c.send('Target.closeTarget', { targetId: t.targetId });
  }
  let reopened: any = null;
  // A page that is not one being closed (getTargets lists a closing page for a moment).
  expect(await until(async () => {
    reopened = (await c.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page' && !closed.has(t.targetId));
    return !!reopened;
  }, 10_000)).toBe(true);
  await Bun.sleep(300);
  const { sessionId: rs } = await c.send('Target.attachToTarget', { targetId: reopened.targetId, flatten: true });
  await c.send('Page.navigate', { url }, rs);
  expect(await onSite(reopened.targetId, rs)).toEqual(want);
  c.close();
}, 180_000);

test.skipIf(!ok)('a live proxy started again after the identity went on keeps every tab and applies nothing twice', async () => {
  const g = await builder(PORT + 8);
  const fp = fingerprintFor('live-e2e-restart-proxy', { country: 'US' }, chromeVersion());
  await g.restore(fp.timezone, fp, 'live');
  const c = await cdp(`ws://127.0.0.1:${PORT + 8}/`);
  for (const t of ['cart', 'checkout']) await c.send('Target.createTarget', { url: `data:text/html,<title>${t}</title>` });
  await Bun.sleep(500);
  const before = (await c.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page').map((t: any) => t.targetId).sort();
  expect(before.length).toBe(3);
  c.close();
  expect(existsSync(join(g.T, 'run', 'live', 'applied'))).toBe(true);
  // What the watch does when the proxy stops answering (KILL_PROXY), or a crash.
  await g.restartProxy();
  let c2: Awaited<ReturnType<typeof cdp>> | null = null;
  for (let i = 0; i < 100 && !c2; i++) { await Bun.sleep(100); c2 = await cdp(`ws://127.0.0.1:${PORT + 8}/`).catch(() => null); }
  if (!c2) throw new Error('the started-again proxy never took a client');
  const after = (await c2.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page').map((t: any) => t.targetId).sort();
  c2.close();
  expect(after).toEqual(before);
  expect(g.log()).toContain('injector attached');
  expect(g.log()).not.toContain('identity applied');
}, 180_000);

test.skipIf(!ok)('a live restore whose create asked for restricted CDP: no client gets through without the filter (the live proxy\'s env is the builder\'s)', async () => {
  const g = await builder(PORT + 12);
  const fp = fingerprintFor('live-e2e-restricted', { country: 'US' }, chromeVersion());
  await g.restore(fp.timezone, fp, 'live', 'PT_BROWSER_CDP_ACCESS=restricted\n');
  expect(await until(() => g.log().includes('identity applied'), 15_000)).toBe(true);
  expect(await upgradeStatus(PORT + 12, 20_000)).toBe('HTTP/1.1 503 Service Unavailable');
}, 180_000);

test.skipIf(!ok)('the first tab is made only once Chromium no longer lists the processes killed at the restore', async () => {
  const g = await builder(PORT + 14);
  const fp = fingerprintFor('live-e2e-deaths', { country: 'US' }, chromeVersion());
  // The renderers and network service the restore killed are in live-killed (KILL_RESEEDED); one
  // pid Chromium never stops listing (its browser process) holds the first tab the whole wait.
  const orig = g.restore.bind(g);
  await orig(fp.timezone, fp, 'live', '', () => writeFileSync(join(g.T, 'run', 'live-killed'),
    readFileSync(join(g.T, 'run', 'live-killed'), 'utf8') + readFileSync(join(g.T, 'chrome.pid'), 'utf8')));
  expect(await until(() => g.log().includes('identity applied'), 15_000)).toBe(true);
  expect(g.log()).toContain('live image: Chromium still lists 1 of the processes killed at the restore after 3000 ms; making the first tab');
  expect(Number(/identity applied in (\d+) ms/.exec(g.log())![1])).toBeGreaterThanOrEqual(3000);
  // The ones the restore killed were all gone from Chromium's list by then.
  expect(readFileSync(join(g.T, 'run', 'live-killed'), 'utf8').trim().split('\n').length).toBeGreaterThan(1);
}, 180_000);

test.skipIf(!ok || outside.length < 2)('a client from outside that connects the moment its create answers, before the release, is held until the identity is on, then let in', async () => {
  const g = await builder(PORT + 16, '0.0.0.0');
  const fp = fingerprintFor('live-e2e-early', { country: 'US' }, chromeVersion());
  // The CP answers a live create once this proxy listens, which it has since the bake: the client
  // (Playwright's connectOverCDP) can be there before the guest released (clock, zone, kills).
  let answeredAt = 0;
  const early = upgradeStatus(PORT + 16, 30_000, outside[0], outside[1]).then((v) => { answeredAt = Date.now(); return v; });
  await Bun.sleep(1500);
  expect(answeredAt).toBe(0);
  const releasedAt = Date.now();
  await g.restore(fp.timezone, fp, 'live');
  expect(await early).toMatch(/^HTTP\/1\.1 101 /);
  expect(answeredAt).toBeGreaterThanOrEqual(releasedAt);
  expect(await until(() => g.log().includes('identity applied'), 5000)).toBe(true);
}, 180_000);

/** Chromium on `dir` for a few seconds (in the namespace with the live policy when `policy`), then stopped. */
function runOnce(dir: string, port: number, flags: string[], policy: boolean) {
  const T = mkdtempSync(join(tmpdir(), 'pt-live-etc-'));
  dirs.push(T);
  Bun.spawnSync(['cp', '-a', '/etc/.', join(T, 'etc')]);
  if (policy) {
    const pol = join(T, 'etc', LIVE_POLICY_FILE.replace(/^\/etc\//, ''));
    mkdirSync(pol.replace(/\/[^/]+$/, ''), { recursive: true });
    writeFileSync(pol, JSON.stringify(LIVE_POLICY));
  }
  const f = flags.map((x) => x.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port}` : x.startsWith('--user-data-dir=') ? `--user-data-dir=${dir}` : x)
    .map((x) => `'${x}'`).join(' ');
  return Bun.spawnSync(['unshare', '-rmpf', '--mount-proc', 'sh', '-c',
    `mount --bind ${T}/etc /etc && { '${chrome}' ${f} about:blank >/dev/null 2>&1 & c=$!; sleep 6; kill $c; wait $c; }; true`]);
}
const ids = (dir: string) => {
  const ls = JSON.parse(readFileSync(join(dir, 'Local State'), 'utf8')), pr = JSON.parse(readFileSync(join(dir, 'Default', 'Preferences'), 'utf8'));
  return { client: ls.user_experience_metrics?.client_id2, entropy: ls.user_experience_metrics?.limited_entropy_randomization_source,
    low: ls.user_experience_metrics?.low_entropy_source3, guid: pr.enterprise_profile_guid, device: pr.google?.services?.signin_scoped_device_id,
    signin: pr.signin?.allowed };
};
const tool = (...a: string[]) => Bun.spawnSync(['node', join(import.meta.dir, 'live-profile.cjs'), ...a]);

test.skipIf(!ok)('the image\'s profile: no UMA client id, sign-in off, its audit passes; a Chromium started after the scrub makes identifiers of its own', () => {
  const live = CHROMIUM_FLAGS.filter((f) => f !== '--metrics-recording-only');
  // As the live builder runs it: no client id, sign-in off by policy, the audit passes.
  const a = mkdtempSync(join(tmpdir(), 'pt-live-prof-'));
  dirs.push(a);
  runOnce(a, PORT + 10, live, true);
  const image = ids(a);
  expect(image.client).toBeUndefined();
  expect(image.signin).toBe(false);
  expect(typeof image.guid).toBe('string');
  expect(typeof image.device).toBe('string');
  expect(typeof image.entropy).toBe('string');
  // What its startup requests left (cache entries; on a box with a network, a Reporting endpoint
  // from www.google.com's Report-To): the builder clears them over CDP and kills the network service
  // (the restore test above). With Chromium stopped here, the files go.
  for (const f of ['Cache', 'Cookies', 'Cookies-journal', 'Reporting and NEL', 'Reporting and NEL-journal', 'Network']) {
    rmSync(join(a, 'Default', f), { recursive: true, force: true });
  }
  expect(tool('audit', a).stdout.toString()).toBe('');
  expect(tool('audit', a).exitCode).toBe(0);
  // A restart after the restore: scrubbed, then Chromium makes its own.
  expect(tool('scrub', a).exitCode).toBe(0);
  const scrubbed = ids(a);
  expect([scrubbed.guid, scrubbed.device, scrubbed.entropy, scrubbed.low]).toEqual([undefined, undefined, undefined, undefined]);
  expect(existsSync(join(a, 'Default', 'GCM Store'))).toBe(false);
  runOnce(a, PORT + 12, live, true);
  const again = ids(a);
  for (const k of ['guid', 'device', 'entropy'] as const) {
    expect(typeof again[k]).toBe('string');
    expect(again[k]).not.toBe(image[k]);
  }
  // The regular flags (--metrics-recording-only) and no policy: the audit names both.
  const b = mkdtempSync(join(tmpdir(), 'pt-live-prof-'));
  dirs.push(b);
  runOnce(b, PORT + 14, CHROMIUM_FLAGS, false);
  expect(typeof ids(b).client).toBe('string');
  const r = tool('audit', b);
  expect(r.exitCode).toBe(1);
  expect(r.stdout.toString()).toContain('a UMA client id (client_id2)');
  expect(r.stdout.toString()).toContain('browser sign-in on (signin.allowed)');
}, 180_000);

test.skipIf(!ok)('granted any CPU, the restore sets every fork-detection flag of the processes it keeps to 0 before the kills, and the browser process counts a fork at its next draw', async () => {
  const g = await builder(PORT + 18);
  // In the builder: the browser process holds a flag (BoringSSL's, at 1), and so does another kept process.
  const built = g.flagsBuilt();
  const browser = built.find((p) => p.kind === 'browser')!;
  expect(browser.pages.length).toBeGreaterThan(0);
  expect(built.filter((p) => p.kind === 'kept' && p.pages.length).length).toBeGreaterThan(0);
  const fp = fingerprintFor('live-e2e-anycpu', { country: 'US' }, chromeVersion());
  g.anyCpu();
  await g.restore(fp.timezone, fp, 'live');
  const r = g.reseeded();
  expect(r.rs).toBe('1');
  expect(r.log).toMatch(/\[pt-browser\] live image: random state reseeded \(\d+ fork flags? set to 0 in \d+ process(es)?, \d+ in those killed next\) in \d+ ms/);
  // While every Chromium process was stopped: each flag the builder held reads 0, as a fork leaves it.
  const all = built.flatMap((p) => p.pages.map((a) => [p.pid, a]));
  expect(r.flags.map(([pid, a]) => [pid, a])).toEqual(all);
  expect(r.flags.map(([, , v]) => v)).toEqual(all.map(() => 0));
  // A draw of the browser process (a context id), through the proxy as a client does.
  const c = await cdp(`ws://127.0.0.1:${PORT + 18}/`);
  expect((await c.send('Target.createBrowserContext')).browserContextId).toMatch(/^[0-9A-F]{32}$/);
  c.close();
  // BoringSSL stores 1 there again only after it counted the fork, which makes every thread's
  // generator reseed from the kernel before it gives out another byte.
  expect((await g.drawn()).map(([, , v]) => v)).toEqual(browser.pages.map(() => 1));
  expect(g.chromeExited()).toBe(false);
  console.log(`any-CPU restore: ${r.log.split('\n')[0]}; ${all.length} flags in ${built.length} kept processes`);
}, 180_000);
