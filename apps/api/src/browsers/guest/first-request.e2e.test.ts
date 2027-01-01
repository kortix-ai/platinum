// Every kind of new tab's first request and first document, run for real: a local Chromium with the
// guest's switches and fingerprint env, behind the CDP proxy (cdp-proxy.cjs part 2), for a Windows
// and a Linux persona, against an HTTP/1.1 site read off the socket and an HTTP/2 one (TLS), so the
// headers are seen as they came, in order. A new tab's first request must carry the persona's
// client hints, the same as the tab's next one, in the order Chrome sends them (Chromium's own build
// sends Linux and no "Google Chrome" on a new tab's first request, before the override reaches it,
// and a rewritten request goes in the order it is given); a tab apart from its opener must not wait
// for the injector; the first document must run with the init script and history.length 1; and a
// client's own client-hint override of another tab must reach the site untouched. Skipped where no
// Chromium is found: set PT_TEST_CHROME, or have playwright's in its cache.

import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { CHROMIUM_FLAGS, CHROMIUM_START_URL, FINGERPRINT_FLAGS } from '../image';
import { fingerprintEnv, fingerprintFor } from '../fingerprint';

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
const stop: (() => void)[] = [];
afterAll(() => { for (const s of stop.reverse()) s(); });

type Client = { send: (method: string, params?: object, sessionId?: string) => Promise<any>; close: () => void };
async function cdp(url: string): Promise<Client> {
  const w = new WebSocket(url);
  await new Promise((r, j) => { w.onopen = r; w.onerror = j; });
  let id = 0; const pend = new Map<number, (r: any) => void>();
  w.onmessage = (m) => { const x = JSON.parse(String(m.data)); if (x.id) pend.get(x.id)?.(x.result ?? x); };
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, sessionId }));
  });
  return { send, close: () => w.close() };
}
const until = async <T>(f: () => Promise<T> | T, ms: number): Promise<T | null> => {
  for (const end = performance.now() + ms; performance.now() < end;) { const v = await f(); if (v) return v; await Bun.sleep(10); }
  return null;
};
const free = (port: number) => new Promise<boolean>((r) => {
  const s = createServer();
  s.once('error', () => r(false));
  s.listen(port, '127.0.0.1', () => s.close(() => r(true)));
});
/** A proxy port and Chromium's beside it, both free now: below the ephemeral range (32768+), and
 *  apart from the other browser tests' ports. */
async function ports() {
  for (let i = 0; i < 50; i++) {
    const p = 32000 + Math.floor(Math.random() * 350) * 2;
    if (await free(p) && await free(p + 1)) return p;
  }
  throw new Error('no free port pair');
}

// High-entropy hints the site asks for: the profile keeps them for the origin's later first requests.
// Every hint a document request can carry.
const ACCEPT_CH = 'Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Model, Sec-CH-UA-WoW64, Sec-CH-UA-Full-Version, Sec-CH-UA-Form-Factors, Sec-CH-Prefers-Color-Scheme, Sec-CH-Viewport-Width, Sec-CH-Viewport-Height, Sec-CH-DPR, Sec-CH-Device-Memory, Sec-CH-Prefers-Reduced-Motion, Sec-CH-Prefers-Reduced-Transparency, DPR, Viewport-Width, Device-Memory, ECT, RTT, Downlink';
const PAGE = `<!doctype html><body><script>window.__pt = { platform: navigator.platform, share: 'share' in navigator, hl: history.length };</script>`;
// A request as the site saw it: its header names in order (pseudo-headers dropped), and its values.
type Seen = { t: number; names: string[]; h: Record<string, string> };

/** An HTTP/1.1 site read off the socket: each request head's lines as they came. */
function h1Site(seen: Map<string, Seen>) {
  const srv = createServer((s) => {
    let buf: Buffer = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (let end; (end = buf.indexOf('\r\n\r\n')) >= 0;) {
        const [first, ...lines] = buf.subarray(0, end).toString('latin1').split('\r\n');
        const h = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
        // A form's POST: its body, past the head, is not the next request.
        const body = Number(h['content-length'] || 0);
        if (buf.length < end + 4 + body) break;
        buf = buf.subarray(end + 4 + body);
        const path = first.split(' ')[1], names = lines.map((l) => l.slice(0, l.indexOf(':')));
        if (!seen.has(path)) seen.set(path, { t: performance.now(), names, h });
        s.write(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nAccept-CH: ${ACCEPT_CH}\r\nContent-Length: ${Buffer.byteLength(PAGE)}\r\n\r\n${PAGE}`);
      }
    });
  });
  return new Promise<{ origin: string; close: () => void }>((r) => srv.listen(0, '127.0.0.1', () => r({ origin: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => srv.close() })));
}

/** An HTTP/2 site over TLS (a key made for the test), in node: each request's raw headers as they came. */
async function h2Site(seen: Map<string, Seen>, dir: string) {
  const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdout: 'ignore', stderr: 'pipe' });
  if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
  const script = `const fs = require('fs'), h2 = require('http2');
const s = h2.createSecureServer({ key: fs.readFileSync(${JSON.stringify(join(dir, 'key.pem'))}), cert: fs.readFileSync(${JSON.stringify(join(dir, 'cert.pem'))}) }, (req, res) => {
  console.log(JSON.stringify({ path: req.url, raw: req.rawHeaders }));
  res.writeHead(200, { 'content-type': 'text/html', 'accept-ch': ${JSON.stringify(ACCEPT_CH)} });
  res.end(${JSON.stringify(PAGE)});
});
s.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: s.address().port })));`;
  const p = Bun.spawn(['node', '-e', script], { stdout: 'pipe', stderr: 'inherit' });
  let port = 0, rest = '';
  (async () => {
    for await (const ch of p.stdout) {
      rest += new TextDecoder().decode(ch);
      for (let i; (i = rest.indexOf('\n')) >= 0;) {
        const m = JSON.parse(rest.slice(0, i)); rest = rest.slice(i + 1);
        if (m.port) { port = m.port; continue; }
        const names: string[] = [], h: Record<string, string> = {};
        for (let k = 0; k < m.raw.length; k += 2) if (!m.raw[k].startsWith(':')) { names.push(m.raw[k]); h[m.raw[k]] = m.raw[k + 1]; }
        if (!seen.has(m.path)) seen.set(m.path, { t: performance.now(), names, h });
      }
    }
  })();
  expect(await until(() => port, 5000)).toBeTruthy();
  return { origin: `https://127.0.0.1:${port}`, close: () => p.kill(9) };
}

const KINDS = ['createTarget url', 'about:blank then navigate', 'createTarget url, new context', 'window.open', 'window.open noopener', 'target=_blank link', 'target=_blank form POST'] as const;
/** A form that posts to `url` in `target` (Origin and Content-Type then go between User-Agent and Accept). */
const post = (url: string, target: string) => `(() => { const f = document.createElement('form'); f.method = 'post'; f.action = ${JSON.stringify(url)}; f.target = '${target}'; const i = document.createElement('input'); i.name = 'q'; i.value = '1'; f.append(i); document.body.append(f); f.submit(); })()`;
/** What Chrome itself sends for a form posted into a new tab (target=_blank), with no proxy and no
 *  override: its own order differs from a form posted in the same tab (User-Agent, Origin,
 *  Content-Type there; Content-Type, User-Agent, Origin here). One per site, from a plain Chromium. */
async function plainPostOrder(origins: string[], seen: Map<string, Seen>, dir: string) {
  const port = await ports(), profile = mkdtempSync(join(dir, 'plain-'));
  const p = Bun.spawn([chrome!, '--headless=new', '--no-sandbox', '--ignore-certificate-errors', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' });
  stop.push(() => p.kill(9));
  const v = await until(() => fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json() as Promise<{ webSocketDebuggerUrl: string }>).catch(() => null), 10_000);
  expect(v).not.toBeNull();
  const c = await cdp(v!.webSocketDebuggerUrl);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  const out: Record<string, string[]> = {};
  for (const [i, o] of origins.entries()) {
    // Twice on the site first, so its Accept-CH is kept.
    for (const n of [1, 2]) { await c.send('Page.navigate', { url: `${o}/?plain${i}-${n}` }, sessionId); await until(() => seen.get(`/?plain${i}-${n}`), 5000); await Bun.sleep(100); }
    await c.send('Runtime.evaluate', { expression: `${post(`${o}/?plain${i}-post`, '_blank')}; 1`, userGesture: true }, sessionId);
    out[o] = order(await until(() => seen.get(`/?plain${i}-post`), 5000));
  }
  c.close();
  p.kill(9);
  return out;
}
const hints = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('sec-ch-ua')).sort());
// The next navigation is the client's own (no Referer); a tab its opener opened has one.
const order = (s: Seen | null | undefined) => (s ? s.names.filter((n) => n.toLowerCase() !== 'referer') : []);

for (const persona of ['windows', 'linux'] as const) {
  test.skipIf(!chrome)(`a ${persona} persona: every new tab's first request has the persona's client hints in Chrome's order, over HTTP/1.1 and HTTP/2, and its first document the init script`, async () => {
    const version = /(\d+\.\d+\.\d+\.\d+)/.exec(Bun.spawnSync([chrome!, '--version']).stdout.toString())![1];
    const fp = fingerprintFor('first-request', { platform: persona }, version);
    const env = { ...process.env, ...fingerprintEnv(fp) } as Record<string, string>;
    const dir = mkdtempSync(join(tmpdir(), 'pt-first-request-'));
    stop.push(() => rmSync(dir, { recursive: true, force: true }));
    const seen = new Map<string, Seen>();
    const sites = [await h1Site(seen), await h2Site(seen, dir)];
    for (const s of sites) stop.push(s.close);
    let c: Client | null = null;
    // A port taken between the check and the listen ends that proxy at once: another pair, then.
    for (let tries = 0; tries < 3 && !c; tries++) {
      const proxyPort = await ports(), chromePort = proxyPort + 1;
      const profile = mkdtempSync(join(dir, 'profile-'));
      const flags = CHROMIUM_FLAGS.map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${chromePort}`
        : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
      // The HTTP/2 site's certificate is the test's own.
      const c1 = Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} --ignore-certificate-errors ${CHROMIUM_START_URL} ${FINGERPRINT_FLAGS}`], { env, stdout: 'ignore', stderr: 'ignore' });
      const c2 = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
        env: { ...env, PT_PROXY_PORT: String(proxyPort), PT_CHROMIUM_PORT: String(chromePort), PT_PROXY_HOST: '127.0.0.1' }, stdout: 'ignore', stderr: 'ignore',
      });
      stop.push(() => { c1.kill(9); c2.kill(9); });
      for (let i = 0; i < 100 && !c && c2.exitCode === null; i++) { await Bun.sleep(100); c = await cdp(`ws://127.0.0.1:${proxyPort}/`).catch(() => null); }
    }
    expect(c).not.toBeNull();
    stop.push(() => c!.close());
    const read = (sessionId: string) => until(async () => (await c!.send('Runtime.evaluate', { expression: 'window.__pt', returnByValue: true }, sessionId)).result?.value, 5000);

    const plain = await plainPostOrder(sites.map((s) => s.origin), seen, dir);
    // The opener, on each site in turn (whose Accept-CH the profile keeps), then on the first.
    const { targetId: opener } = await c!.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: os } = await c!.send('Target.attachToTarget', { targetId: opener, flatten: true });
    for (const [i, s] of [...sites, sites[0]].entries()) {
      await c!.send('Page.navigate', { url: `${s.origin}/?opener${i}` }, os);
      expect(await until(async () => seen.has(`/?opener${i}`) && await read(os), 5000)).toBeTruthy();
    }

    const got: Record<string, unknown> = {}, want: Record<string, unknown> = {};
    for (const [proto, site] of [['HTTP/1.1', sites[0]], ['HTTP/2', sites[1]]] as const) {
      for (const kind of KINDS) {
        const key = `${proto} ${kind}`, tag = `?${key.replace(/\W+/g, '-')}`, url = `${site.origin}/${tag}`;
        const before = new Set((await c!.send('Target.getTargets')).targetInfos.map((t: any) => t.targetId));
        const t0 = performance.now();
        let targetId = '', ctx = '';
        if (kind.startsWith('createTarget')) {
          if (kind.endsWith('new context')) ctx = (await c!.send('Target.createBrowserContext', {})).browserContextId;
          targetId = (await c!.send('Target.createTarget', { url, ...(ctx ? { browserContextId: ctx } : {}) })).targetId;
        } else if (kind === 'about:blank then navigate') {
          targetId = (await c!.send('Target.createTarget', { url: 'about:blank' })).targetId;
        } else {
          const open = kind === 'window.open' ? `window.open(${JSON.stringify(url)})`
            : kind === 'window.open noopener' ? `window.open(${JSON.stringify(url)}, '_blank', 'noopener')`
            : kind === 'target=_blank form POST' ? post(url, '_blank')
            : `(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(url)}; a.target = '_blank'; document.body.append(a); a.click(); })()`;
          await c!.send('Runtime.evaluate', { expression: `${open}; 1`, userGesture: true }, os);
          targetId = (await until(async () => (await c!.send('Target.getTargets')).targetInfos.find((t: any) => t.type === 'page' && !before.has(t.targetId))?.targetId, 3000)) ?? '';
        }
        const { sessionId } = await c!.send('Target.attachToTarget', { targetId, flatten: true });
        if (kind === 'about:blank then navigate') await c!.send('Page.navigate', { url }, sessionId);
        const first = await until(() => seen.get(`/${tag}`), 5000);
        const doc = await read(sessionId);
        // The tab's next request has the override: the persona's hints as Chromium writes them, in its
        // order (a form's, the same form posted in the tab itself).
        if (kind === 'target=_blank form POST') await c!.send('Runtime.evaluate', { expression: `${post(`${url}-next`, '_self')}; 1`, userGesture: true }, sessionId);
        else await c!.send('Page.navigate', { url: `${url}-next` }, sessionId);
        const next = await until(() => seen.get(`/${tag}-next`), 5000);
        const firstHints = hints(first?.h ?? {}), nextHints = hints(next?.h ?? {});
        got[key] = {
          order: order(first), hints: firstHints, low: ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'].every((k) => k in firstHints),
          doc: doc && { platform: doc.platform, share: doc.share, hl: kind === 'about:blank then navigate' ? 1 : doc.hl },
          fast: kind.includes('noopener') || kind.includes('_blank') ? first != null && first.t - t0 < 500 : true,
        };
        // A new context keeps no Accept-CH yet: its first request has the low-entropy hints only.
        const fresh = kind.endsWith('new context');
        want[key] = {
          order: fresh ? order(next).filter((n) => !/^(sec-ch-|device-memory|dpr|viewport-width|rtt|downlink|ect)/i.test(n) || /^sec-ch-ua(-mobile|-platform)?$/i.test(n))
            : kind === 'target=_blank form POST' ? plain[site.origin] : order(next),
          hints: Object.fromEntries(Object.entries(nextHints).filter(([k]) => k in firstHints)), low: true,
          doc: { platform: fp.navigatorPlatform, share: persona === 'windows', hl: 1 }, fast: true,
        };
        expect(nextHints['sec-ch-ua-platform']).toBe(`"${fp.uaMetadata.platform}"`);
        expect(nextHints['sec-ch-ua']).toContain('"Google Chrome"');
        await c!.send('Target.closeTarget', { targetId });
        if (ctx) await c!.send('Target.disposeBrowserContext', { browserContextId: ctx });
      }
    }
    expect(got).toEqual(want);

    // A client's own client-hint override of a tab (an Android phone) is the client's: a navigation
    // made while the injector pauses documents (a tab apart that never asks, about:blank) is not hinted.
    const { targetId: x } = await c!.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: xs } = await c!.send('Target.attachToTarget', { targetId: x, flatten: true });
    await c!.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36', platform: 'Linux armv81',
      userAgentMetadata: { brands: [{ brand: 'Google Chrome', version: '159' }], fullVersion: '159.0.0.0', platform: 'Android', platformVersion: '14.0.0', architecture: '', model: 'Pixel 8', mobile: true },
    }, xs);
    await c!.send('Page.navigate', { url: `${sites[0].origin}/?android-before` }, xs);
    const before = await until(() => seen.get('/?android-before'), 5000);
    await c!.send('Runtime.evaluate', { expression: `window.open('about:blank', '_blank', 'noopener'); 1`, userGesture: true }, os);
    await Bun.sleep(150);
    await c!.send('Page.navigate', { url: `${sites[0].origin}/?android-during` }, xs);
    const during = await until(() => seen.get('/?android-during'), 5000);
    expect({ platform: during?.h['sec-ch-ua-platform'], mobile: during?.h['sec-ch-ua-mobile'], order: order(during) })
      .toEqual({ platform: '"Android"', mobile: '?1', order: order(before) });
  }, 90_000);
}
