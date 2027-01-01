// Browser ACTION speed: how long each step of an agent's or a person's work takes once a browser
// is up (boot speed, create -> first page, is a separate bench). Every browser goes through the
// managed residential proxy, as customers' do.
//
//   cd verify/browser-speed && bun install && cd -
//   node verify/browser-speed/action.ts --api https://api-dev.platinum.dev --key-file ~/.config/pt-climb/dev.key \
//     [--configs headless-full,headless-restricted,headful-full,headful-restricted] [--samples 30] [--steps <ids>] \
//     [--country US] [--browser-id brw_... (one existing browser, never created or deleted)] [--label before] [--out <dir>]
//
// Per config (headless or headful, full or restricted CDP) it creates one browser, then times, from
// this machine, p50/p90 over --samples tries each:
//
//   cdp_rtt.raw / .playwright      Runtime.evaluate("1+1") on a page: raw CDP, and Playwright page.evaluate
//   nav.<light|heavy|spa>.commit   page.goto: the main frame's commit (framenavigated) and its load event,
//   nav.<...>.load                 example.com, en.wikipedia.org/wiki/Linux, the TodoMVC React app
//   click_paint.raw / .playwright  a click on a button whose handler repaints half the page, to the frame after
//   type50.playwright / .raw       50 characters: keyboard.type (two key events each), and one Input.insertText
//   screenshot.viewport.*          page.screenshot() / Page.captureScreenshot, on the heavy page
//   screenshot.full.playwright     page.screenshot({fullPage: true}), on a page of a few screens (PAGES.full)
//   screenshot.full.raw            the capture that sends (clip + captureBeyondViewport), as raw CDP
//   a11y.playwright / .raw         locator('body').ariaSnapshot() / Accessibility.getFullAXTree
//   new_tab.playwright / .raw      context.newPage() / Target.createTarget
//   download_5mb.raw               a 5 MiB download, navigate to Browser.downloadProgress "completed"
//   live.first_frame               a live link (control) opened to the first screencast frame or still
//   live.input_frame               a click sent on the live link to the next screencast frame (page idle before)
//   live.scroll_fps                frames per second while the live link scrolls the heavy page (one sample a second)
//   reconnect.raw / .playwright    a new WebSocket + Browser.getVersion / connectOverCDP + page.evaluate
//
// and the hops each crosses: client_rtt.tcp (TCP connect to the browser's preview host), and, from an
// exec in the guest (guest.cjs), the same CDP steps straight to Chromium (guest.direct.*) and through
// the CDP proxy (guest.proxy.*). Writes <out>/action-<config>.json (stats and every sample) and
// appends its log to <out>/action.log.
//
// --swap <dir> (an A/B before a deploy): the guest's CDP proxy (and its stealth.cjs, and a restricted
// browser's filter) is replaced by <dir>/cdp-proxy.cjs (<dir>/stealth.cjs when there is one, and
// <dir>/cdp-filter.cjs) with PT_BROWSER_ACTION_SPEED=1 in its env (--swap-flag 0: without it), and
// restarted, before the steps run; --swap original puts the guest's own back. The guest's own files
// are kept beside them the first time.
//
// --ab <arm>=<dir>:<0|1>,... [--rounds 2] (the A/B this bench was written for): each config's one
// browser runs every arm, swapped in as --swap does (<dir> may be "original"; :1 sets the flag), in
// --rounds rounds of --samples/--rounds tries, the arms' order reversed every other round (ABC CBA),
// so a drift of the host, the network or this machine lands on every arm alike. Writes
// <out>/action-<config>-<arm>.json per arm with every sample kept (`samples`), and the stats over all.
//
// Each browser is tagged metadata.pt_action_speed=<run>, created with max_duration_minutes 120 and
// on_expire "delete", deleted in a finally, and the tag is listed at the end to prove it empty.
// A cdp_url or live-link URL never reaches a log.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import tls from 'node:tls';
import { Api, readKey, scrub, type BrowserRow } from '../stealth/api.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const now = () => performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 200);

export const CONFIGS = {
  'headless-full': { headful: false, cdp_access: 'full' },
  'headless-restricted': { headful: false, cdp_access: 'restricted' },
  'headful-full': { headful: true, cdp_access: 'full' },
  'headful-restricted': { headful: true, cdp_access: 'restricted' },
} as const;
type ConfigId = keyof typeof CONFIGS;

export const PAGES = {
  light: 'https://example.com/',
  heavy: 'https://en.wikipedia.org/wiki/Linux',
  spa: 'https://todomvc.com/examples/react/dist/',
  /** The full-page screenshot's page: an article of a few screens (the heavy one is 30+). */
  full: 'https://en.wikipedia.org/wiki/Tux_(mascot)',
};
const DOWNLOAD_URL = 'https://speed.cloudflare.com/__down?bytes=5242880';
const TYPED = 'The quick brown fox jumps over the lazy dog 012345';

/** The test page: a button whose click repaints a 300 px band and leaves window.__paint, a promise
 *  of the frame after it (requestAnimationFrame, then a task, which runs after that frame's paint). */
export const TEST_PAGE = 'data:text/html,' + encodeURIComponent(`<!doctype html><title>pt-action-speed</title>
<style>body{margin:0;font:16px sans-serif}#b{position:absolute;left:100px;top:100px;width:200px;height:80px}
#i{position:absolute;left:100px;top:200px;width:600px}#box{position:absolute;left:0;top:300px;width:100%;height:300px;background:#fff}</style>
<button id=b>tap</button><input id=i><div id=box></div>
<script>let n=0;window.__paint=Promise.resolve(0);document.getElementById('b').addEventListener('click',()=>{n++;
document.getElementById('box').style.background=n%2?'#123':'#fed';
window.__paint=new Promise(r=>requestAnimationFrame(()=>setTimeout(()=>r(performance.now()),0)));});</script>`);

// ── stats ───────────────────────────────────────────────────────────────────

export interface Stat { n: number; p50: number; p90: number; min: number; max: number; errors: number }
export function stat(a: number[], errors = 0): Stat {
  const s = [...a].sort((x, y) => x - y);
  const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN);
  const r = (x: number) => Math.round(x * 10) / 10;
  return { n: s.length, p50: r(q(0.5)), p90: r(q(0.9)), min: r(s[0] ?? NaN), max: r(s[s.length - 1] ?? NaN), errors };
}

// ── a raw CDP client ────────────────────────────────────────────────────────

export class Cdp {
  private seq = 0;
  private pend = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  private subs = new Set<(m: any) => void>();
  readonly ws: WebSocket;
  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id !== undefined && this.pend.has(d.id)) {
        const p = this.pend.get(d.id)!; this.pend.delete(d.id);
        return d.error ? p.no(new Error(d.error.message)) : p.ok(d.result ?? {});
      }
      for (const f of this.subs) f(d);
    };
    ws.onclose = () => { for (const p of this.pend.values()) p.no(new Error('closed')); this.pend.clear(); };
  }
  static open(url: string, timeoutMs = 60_000): Promise<Cdp> {
    const ws = new WebSocket(url);
    return new Promise((ok, no) => {
      const t = setTimeout(() => { try { ws.close(); } catch { /* gone */ } no(new Error('connect timed out')); }, timeoutMs);
      ws.onopen = () => { clearTimeout(t); ok(new Cdp(ws)); };
      ws.onerror = () => { clearTimeout(t); no(new Error('connect failed')); };
    });
  }
  send(method: string, params: object = {}, sessionId?: string, timeoutMs = 60_000): Promise<any> {
    const id = ++this.seq;
    return new Promise((ok, no) => {
      const t = setTimeout(() => { if (this.pend.delete(id)) no(new Error(`${method} timed out`)); }, timeoutMs);
      this.pend.set(id, { ok: (v) => { clearTimeout(t); ok(v); }, no: (e) => { clearTimeout(t); no(e); } });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  /** Sends without waiting for the answer (input a person's hands would send). */
  fire(method: string, params: object = {}, sessionId?: string): void {
    this.ws.send(JSON.stringify({ id: ++this.seq, method, params, ...(sessionId ? { sessionId } : {}) }));
  }
  on(f: (m: any) => void): () => void { this.subs.add(f); return () => this.subs.delete(f); }
  wait(pred: (m: any) => boolean, timeoutMs = 60_000): Promise<any> {
    return new Promise((ok, no) => {
      const off = this.on((m) => { if (pred(m)) { off(); clearTimeout(t); ok(m); } });
      const t = setTimeout(() => { off(); no(new Error('event timed out')); }, timeoutMs);
    });
  }
  close(): void { try { this.ws.close(); } catch { /* gone */ } }
}

/** About 1 in 4 fresh Dev browsers has a first tab whose url is '', on which connectOverCDP hangs
 *  (verify/stealth/drivers.ts): open about:blank and close those first. */
async function closeBlankTabs(url: string): Promise<void> {
  const c = await Cdp.open(url);
  try {
    const { targetInfos = [] } = await c.send('Target.getTargets');
    const blank = targetInfos.filter((t: any) => t.type === 'page' && t.url === '');
    if (!blank.length) return;
    await c.send('Target.createTarget', { url: 'about:blank' });
    for (const t of blank) await c.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
  } finally { c.close(); }
}

// ── one config ──────────────────────────────────────────────────────────────

type Steps = Record<string, Stat>;
interface Opts { samples: number; steps: Set<string> | null; country: string; run: string; label: string }
/** Every sample behind a Steps' stats, kept for the A/B's pooled numbers and the evidence. */
const RAW = new WeakMap<Steps, Record<string, number[]>>();
const rawOf = (out: Steps) => { let r = RAW.get(out); if (!r) RAW.set(out, (r = {})); return r; };
/** One step's stats, its samples kept beside them. */
function put(out: Steps, name: string, a: number[], errors = 0): Stat {
  rawOf(out)[name] = [...a];
  return (out[name] = stat(a, errors));
}

/** A step's own measure of one try (a split inside it), instead of the try's whole duration. */
class Split { readonly ms: number; constructor(ms: number) { this.ms = ms; } }
const split = (ms: number) => new Split(ms);
/** Samples of one step: fn's split when it returns one, else its duration. */
async function sample(out: Steps, name: string, n: number, fn: (i: number) => Promise<unknown>, log: (s: string) => void) {
  const a: number[] = [];
  let errors = 0, last = '';
  for (let i = 0; i < n; i++) {
    const t0 = now();
    try { const v = await fn(i); a.push(v instanceof Split ? v.ms : now() - t0); }
    catch (e) { errors++; last = msg(e); }
  }
  put(out, name, a, errors);
  log(`  ${name.padEnd(34)} p50 ${String(out[name].p50).padStart(7)}  p90 ${String(out[name].p90).padStart(7)}  n ${a.length}${errors ? `  errors ${errors} (${last})` : ''}`);
}

async function tcpRtt(host: string): Promise<{ tcp: number[]; tls: number[] }> {
  const tcp: number[] = [], tl: number[] = [];
  for (let i = 0; i < 15; i++) {
    let t0 = now();
    const s = net.connect(443, host);
    await new Promise<void>((ok, no) => { s.once('connect', () => ok()); s.once('error', no); });
    tcp.push(now() - t0); s.destroy();
    t0 = now();
    const t = tls.connect({ host, port: 443, servername: host });
    await new Promise<void>((ok, no) => { t.once('secureConnect', () => ok()); t.once('error', no); });
    tl.push(now() - t0); t.destroy();
  }
  return { tcp, tls: tl };
}

export async function runConfig(api: Api, b: BrowserRow & { sandbox_id?: string }, id: ConfigId, o: Opts, log: (s: string) => void) {
  const want = (s: string) => !o.steps || [...o.steps].some((p) => s === p || s.startsWith(p + '.'));
  const out: Steps = {};
  const cdpUrl = b.cdp_url!;
  const host = new URL(cdpUrl).hostname;
  const n = o.samples;

  if (want('client_rtt')) {
    const r = await tcpRtt(host);
    put(out, 'client_rtt.tcp', r.tcp); put(out, 'client_rtt.tls', r.tls);
    log(`  client_rtt.tcp p50 ${out['client_rtt.tcp'].p50}  tls p50 ${out['client_rtt.tls'].p50}`);
  }

  await closeBlankTabs(cdpUrl).catch(() => {});
  let pw: Browser = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
  const ctx: BrowserContext = pw.contexts()[0];
  const page: Page = ctx.pages()[0] ?? await ctx.newPage();
  await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
  const raw = await Cdp.open(cdpUrl);
  const targets = (await raw.send('Target.getTargets')).targetInfos.filter((t: any) => t.type === 'page');
  // The page Playwright drives: the raw client attaches to the same one.
  const pwTarget = await (await ctx.newCDPSession(page)).send('Target.getTargetInfo').then((r: any) => r.targetInfo.targetId).catch(() => targets[0]?.targetId);
  const { sessionId: s } = await raw.send('Target.attachToTarget', { targetId: pwTarget, flatten: true });

  try {
    if (want('cdp_rtt')) {
      await sample(out, 'cdp_rtt.raw', n * 2, () => raw.send('Runtime.evaluate', { expression: '1+1' }, s), log);
      await sample(out, 'cdp_rtt.playwright', n * 2, () => page.evaluate('1+1').then(() => {}), log);
    }

    if (want('nav')) {
      for (const kind of ['light', 'heavy', 'spa'] as const) {
        const url = PAGES[kind];
        const commit: number[] = [], load: number[] = [], egress: Record<string, number[]> = { connect: [], ttfb: [] };
        let errors = 0, last = '';
        for (let i = 0; i < n; i++) {
          const target = `${url}${url.includes('?') ? '&' : '?'}pt=${o.run}-${i}`;
          const t0 = now();
          let tc = 0;
          const onNav = (f: any) => { if (f === page.mainFrame() && !tc) tc = now() - t0; };
          page.on('framenavigated', onNav);
          try {
            await page.goto(target, { waitUntil: 'load', timeout: 60_000 });
            load.push(now() - t0); commit.push(tc || NaN);
            const t = await page.evaluate(() => { const e: any = performance.getEntriesByType('navigation')[0]; return e ? { c: e.connectEnd - e.connectStart, f: e.responseStart - e.requestStart } : null; });
            if (t) { egress.connect.push(t.c); egress.ttfb.push(t.f); }
          } catch (e) { errors++; last = msg(e); }
          page.off('framenavigated', onNav);
        }
        put(out, `nav.${kind}.commit`, commit.filter((x) => !Number.isNaN(x)), errors);
        put(out, `nav.${kind}.load`, load, errors);
        put(out, `nav.${kind}.egress_connect`, egress.connect);
        put(out, `nav.${kind}.egress_ttfb`, egress.ttfb);
        log(`  nav.${kind}  commit p50 ${out[`nav.${kind}.commit`].p50}  load p50 ${out[`nav.${kind}.load`].p50} p90 ${out[`nav.${kind}.load`].p90}  (page: connect ${out[`nav.${kind}.egress_connect`].p50}, ttfb ${out[`nav.${kind}.egress_ttfb`].p50})${errors ? `  errors ${errors} (${last})` : ''}`);
      }
    }

    if (want('click_paint') || want('type50')) {
      await page.goto(TEST_PAGE, { waitUntil: 'load' });
      if (want('click_paint')) {
        await sample(out, 'click_paint.playwright', n, async () => { await page.mouse.click(200, 140); await page.evaluate('window.__paint'); }, log);
        await sample(out, 'click_paint.raw', n, async () => {
          await raw.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
          await raw.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
          await raw.send('Runtime.evaluate', { expression: 'window.__paint', awaitPromise: true }, s);
        }, log);
      }
      if (want('type50')) {
        const input = page.locator('#i');
        await sample(out, 'type50.playwright', n, async () => {
          await input.fill('');
          await input.focus();
          const t0 = now();
          await page.keyboard.type(TYPED);
          return split(now() - t0);
        }, log);
        if ((await input.inputValue()) !== TYPED) log('  type50.playwright: WARNING the input does not hold the typed text');
        await sample(out, 'type50.raw', n, async () => {
          await input.fill(''); await input.focus();
          const t0 = now();
          await raw.send('Input.insertText', { text: TYPED }, s);
          return split(now() - t0);
        }, log);
      }
    }

    const heavy = want('screenshot') || want('a11y') || want('live');
    if (heavy) await page.goto(PAGES.heavy, { waitUntil: 'load', timeout: 90_000 });
    if (want('screenshot')) {
      const bytes: number[] = [];
      await sample(out, 'screenshot.viewport.playwright', n, () => page.screenshot({ timeout: 60_000 }).then(() => {}), log);
      // The PNG's size (base64 decoded): optimizeForSpeed trades it for the time.
      await sample(out, 'screenshot.viewport.raw', n, () => raw.send('Page.captureScreenshot', {}, s).then((r: any) => { bytes.push(Math.floor(String(r.data ?? '').length * 3 / 4)); }), log);
      put(out, 'screenshot.viewport.png_bytes', bytes);
    }
    if (want('a11y')) {
      await sample(out, 'a11y.playwright', n, () => page.locator('body').ariaSnapshot({ timeout: 60_000 }).then(() => {}), log);
      await sample(out, 'a11y.raw', n, () => raw.send('Accessibility.getFullAXTree', {}, s), log);
    }
    if (want('screenshot')) {
      await page.goto(PAGES.full, { waitUntil: 'load', timeout: 90_000 });
      const full: number[] = [];
      await sample(out, 'screenshot.full.playwright', n, () => page.screenshot({ fullPage: true, timeout: 180_000 }).then((b) => { full.push(b.length); }), log);
      put(out, 'screenshot.full.png_bytes', full);
      // The same capture as raw CDP (the clip Playwright's fullPage sends), without Playwright's own
      // waits before it (fonts, a frame or two), which take a headful page's frame timing with them.
      await sample(out, 'screenshot.full.raw', n, async () => {
        const lm = await raw.send('Page.getLayoutMetrics', {}, s);
        const clip = { x: 0, y: 0, width: lm.cssContentSize.width, height: lm.cssContentSize.height, scale: 1 };
        const t0 = now();
        await raw.send('Page.captureScreenshot', { clip, captureBeyondViewport: true }, s, 180_000);
        return split(now() - t0);
      }, log);
      await page.goto(PAGES.heavy, { waitUntil: 'load', timeout: 90_000 });
    }
    if (want('new_tab')) {
      await sample(out, 'new_tab.playwright', n, async () => { const t0 = now(); const p = await ctx.newPage(); const ms = now() - t0; await p.close(); return split(ms); }, log);
      await sample(out, 'new_tab.raw', n, async () => {
        const t0 = now();
        const { targetId } = await raw.send('Target.createTarget', { url: 'about:blank' });
        await raw.send('Target.attachToTarget', { targetId, flatten: true });
        const ms = now() - t0;
        await raw.send('Target.closeTarget', { targetId }).catch(() => {});
        return split(ms);
      }, log);
    }

    if (want('download_5mb')) {
      // A tab of its own: a download leaves the tab where it was.
      const { targetId } = await raw.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId: d } = await raw.send('Target.attachToTarget', { targetId, flatten: true });
      await raw.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: '/var/tmp/pt-action-speed', eventsEnabled: true });
      let bytes = 0;
      await sample(out, 'download_5mb.raw', n, async (i) => {
        const begin = raw.wait((m) => m.method === 'Browser.downloadWillBegin', 60_000);
        const t0 = now();
        await raw.send('Page.navigate', { url: `${DOWNLOAD_URL}&pt=${o.run}-${i}` }, d, 60_000);
        const { params: { guid } } = await begin;
        const done = await raw.wait((m) => m.method === 'Browser.downloadProgress' && m.params.guid === guid && m.params.state !== 'inProgress', 120_000);
        if (done.params.state !== 'completed') throw new Error(`download ${done.params.state}`);
        bytes = done.params.receivedBytes;
        return split(now() - t0);
      }, log);
      if (bytes && bytes !== 5242880) log(`  download_5mb: WARNING received ${bytes} bytes`);
      await raw.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
      await raw.send('Target.closeTarget', { targetId }).catch(() => {});
    }

    if (want('live')) await live(api, b.id, page, out, o, log);

    if (want('reconnect')) {
      await pw.close().catch(() => {});
      await sample(out, 'reconnect.playwright', n, async () => {
        const t0 = now();
        const b2 = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
        const p = b2.contexts()[0].pages()[0];
        await p.evaluate('1+1');
        const ms = now() - t0;
        await b2.close().catch(() => {});
        return split(ms);
      }, log);
      await sample(out, 'reconnect.raw', n, async () => {
        const t0 = now();
        const c = await Cdp.open(cdpUrl);
        await c.send('Browser.getVersion');
        const ms = now() - t0;
        c.close();
        return split(ms);
      }, log);
      pw = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 });
    }
  } finally {
    raw.close();
    await pw.close().catch(() => {});
  }

  if (want('guest') && b.sandbox_id) await guestSplit(api, b.sandbox_id, cdpUrl, out, o, log);
  return out;
}

/** The dashboard's live view, driven as the dashboard drives it (apps/web live-session.ts): a
 *  control live link, Page.startScreencast with the box's size, and a jpeg still beside it. */
async function live(api: Api, browserId: string, page: Page, out: Steps, o: Opts, log: (s: string) => void) {
  const link = await api.req('POST', `/v1/browsers/${browserId}/live-url`, { mode: 'control', ttl_seconds: 1800 });
  if (link.status !== 200 || !link.body?.cdp_url) { log(`  live: live-url -> ${link.status}`); return; }
  const url: string = link.body.cdp_url;
  const shot = { maxWidth: 1280, maxHeight: 720 };
  const attach = async (c: Cdp) => {
    const { targetInfos } = await c.send('Target.getTargets');
    const t = targetInfos.find((x: any) => x.type === 'page' && x.url.startsWith(page.url().slice(0, 30))) ?? targetInfos.find((x: any) => x.type === 'page');
    return (await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId as string;
  };
  const ackAll = (c: Cdp, s: string) => c.on((m) => { if (m.method === 'Page.screencastFrame' && m.sessionId === s) c.fire('Page.screencastFrameAck', { sessionId: m.params.sessionId }, s); });

  // Opened to the first picture: a screencast frame or the still, whichever lands first.
  await sample(out, 'live.first_frame', o.samples, async () => {
    const t0 = now();
    const c = await Cdp.open(url);
    try {
      const s = await attach(c);
      const frame = c.wait((m) => m.method === 'Page.screencastFrame' && m.sessionId === s, 30_000);
      c.fire('Page.startScreencast', shot, s);
      const still = c.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, s, 30_000);
      await Promise.race([frame, still]);
      return split(now() - t0);
    } finally { c.close(); }
  }, log);

  const c = await Cdp.open(url);
  try {
    await page.goto(TEST_PAGE, { waitUntil: 'load' });
    let s = await attach(c);
    let last = now();
    c.on((m) => { if (m.method === 'Page.screencastFrame') last = now(); });
    ackAll(c, s);
    c.fire('Page.startScreencast', shot, s);
    await sample(out, 'live.input_frame', o.samples, async () => {
      for (let w = 0; now() - last < 500 && w < 40; w++) await sleep(100);  // idle: no frame for 500 ms
      const frame = c.wait((m) => m.method === 'Page.screencastFrame' && m.sessionId === s, 10_000);
      const t0 = now();
      c.fire('Input.dispatchMouseEvent', { type: 'mousePressed', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
      c.fire('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
      await frame;
      return split(now() - t0);
    }, log);
    c.fire('Page.stopScreencast', {}, s);

    await page.goto(PAGES.heavy, { waitUntil: 'load', timeout: 90_000 });
    await c.send('Target.detachFromTarget', { sessionId: s }).catch(() => {});
    s = await attach(c);
    ackAll(c, s);
    const arrivals: number[] = [];
    const off = c.on((m) => { if (m.method === 'Page.screencastFrame' && m.sessionId === s) arrivals.push(now()); });
    c.fire('Page.startScreencast', shot, s);
    await sleep(1000);
    const t0 = now(), secs = o.samples;
    for (let k = 0; now() - t0 < secs * 1000; k++) {
      const dir = Math.floor((now() - t0) / 2000) % 2 ? -1 : 1;
      c.fire('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: 120 * dir }, s);
      await sleep(16);
    }
    off();
    const fps: number[] = [];
    for (let k = 0; k < secs; k++) fps.push(arrivals.filter((x) => x >= t0 + k * 1000 && x < t0 + (k + 1) * 1000).length);
    const gaps = arrivals.filter((x) => x >= t0).map((x, i, a) => (i ? x - a[i - 1] : NaN)).filter((x) => !Number.isNaN(x));
    put(out, 'live.scroll_fps', fps);
    put(out, 'live.scroll_frame_gap', gaps);
    log(`  live.scroll_fps p50 ${out['live.scroll_fps'].p50}  p90 ${out['live.scroll_fps'].p90}  frame gap p50 ${out['live.scroll_frame_gap'].p50} p90 ${out['live.scroll_frame_gap'].p90}`);
    c.fire('Page.stopScreencast', {}, s);
  } finally { c.close(); }
  await api.req('DELETE', `/v1/browsers/${browserId}/live-url/${link.body.id}`).catch(() => {});
}

/** --swap: the guest's CDP proxy (its stealth.cjs, and its filter) as given, or its own again; then
 *  the proxy restarted. `flag`: PT_BROWSER_ACTION_SPEED=1 in the swapped proxy's env. */
async function swapGuest(api: Api, sandboxId: string, swap: string, log: (s: string) => void, flag = true): Promise<void> {
  const exec = async (cmd: string, timeoutMs = 60_000) => {
    const r = await api.req('POST', `/v1/sandboxes/${sandboxId}/exec`, { cmd, timeout_ms: timeoutMs }, { timeoutMs: timeoutMs + 30_000 });
    const x = r.body?.result ?? r.body;
    if (r.status >= 300 || (x?.exit_code ?? 0) !== 0) throw new Error(`exec -> ${r.status} ${x?.exit_code ?? ''} ${scrub(String(x?.stderr ?? x?.error ?? '')).slice(0, 200)}`);
    return String(x?.stdout ?? '');
  };
  const R = '/run/pt-browser', F = '/var/lib/pt-browser-launch/cdp-filter.cjs';
  // The guest's own files, kept once.
  await exec(`[ -f ${R}/cdp-proxy.own.js ] || cp ${R}/cdp-proxy.js ${R}/cdp-proxy.own.js; [ -f ${R}/stealth.own.cjs ] || cp ${R}/stealth.cjs ${R}/stealth.own.cjs; `
    + `[ ! -f ${F} ] || [ -f ${F}.own ] || cp ${F} ${F}.own; echo ok`);
  const put = async (path: string, text: string) => {
    const b64 = Buffer.from(text).toString('base64');
    await exec(`: > ${path}.new`);
    for (let i = 0; i < b64.length; i += 48_000) await exec(`echo ${b64.slice(i, i + 48_000)} >> ${path}.b64`);
    await exec(`base64 -d ${path}.b64 > ${path}.new && rm -f ${path}.b64 && chmod 644 ${path}.new && mv ${path}.new ${path} && echo ok`);
  };
  if (swap === 'original') {
    await exec(`cp ${R}/cdp-proxy.own.js ${R}/cdp-proxy.js; cp ${R}/stealth.own.cjs ${R}/stealth.cjs; [ ! -f ${F}.own ] || cp ${F}.own ${F}; echo ok`);
  } else {
    // The flag goes right after the file's 'use strict' (a statement before it would turn strict mode off).
    let proxy = readFileSync(join(swap, 'cdp-proxy.cjs'), 'utf8');
    if (flag) {
      if (!/^'use strict';$/m.test(proxy)) throw new Error(`${swap}/cdp-proxy.cjs has no 'use strict' line`);
      proxy = proxy.replace(/^'use strict';$/m, "'use strict'; process.env.PT_BROWSER_ACTION_SPEED = '1';");
    }
    await put(`${R}/cdp-proxy.js`, proxy);
    if (existsSync(join(swap, 'stealth.cjs'))) await put(`${R}/stealth.cjs`, readFileSync(join(swap, 'stealth.cjs'), 'utf8'));
    if ((await exec(`[ -f ${F} ] && echo yes || echo no`)).trim() === 'yes') await put(F, readFileSync(join(swap, 'cdp-filter.cjs'), 'utf8'));
  }
  // Restart: the supervisor starts the proxy again 0.5 s after it exits. Then wait for a client to get through.
  await exec(`for d in /proc/[0-9]*; do case "$(tr '\\0' ' ' < $d/cmdline 2>/dev/null)" in "node ${R}/cdp-proxy.js"*) kill "\${d#/proc/}";; esac; done; sleep 1; `
    + `for i in $(seq 1 60); do timeout 3 websocat -1 -t ws://127.0.0.1:3000/ </dev/null >/dev/null 2>&1 && break; sleep 0.25; done; echo ok`, 60_000);
  log(`  guest CDP proxy: ${swap === 'original' ? "the guest's own" : `swapped for ${swap} (${flag ? 'PT_BROWSER_ACTION_SPEED=1' : 'no flag'})`}, restarted`);
}

/** guest.cjs in the browser's own guest: once to Chromium (9222), once through the proxy (3000), and
 *  once through the browser's public CDP URL (a client next to the control plane: the same steps
 *  without this machine's WAN). The public URL reaches the guest through the files API, never an
 *  exec's command line, and guest.cjs deletes it once read. */
async function guestSplit(api: Api, sandboxId: string, cdpUrl: string, out: Steps, o: Opts, log: (s: string) => void) {
  const src = Buffer.from(readFileSync(join(HERE, 'guest.cjs'))).toString('base64');
  const confB64 = Buffer.from(JSON.stringify({ samples: Math.max(10, Math.min(20, o.samples)), heavy: PAGES.heavy, test: TEST_PAGE, full: PAGES.full, fullSamples: Math.max(5, Math.min(10, o.samples)) })).toString('base64');
  const exec = async (cmd: string) => {
    const r = await api.req('POST', `/v1/sandboxes/${sandboxId}/exec`, { cmd, timeout_ms: 60_000 }, { timeoutMs: 90_000 });
    return String((r.body?.result ?? r.body)?.stdout ?? '');
  };
  await exec(`echo ${src} | base64 -d > /tmp/pt-action-speed.cjs && echo ${confB64} | base64 -d > /tmp/pt-action-speed.json && echo ok`);
  const pubConf = '/tmp/pt-action-speed-public.json';
  for (const [port, tag] of [[9222, 'guest.direct'], [3000, 'guest.proxy'], ['public', 'near.public']] as const) {
    let confFile = '/tmp/pt-action-speed.json';
    if (port === 'public') {
      const conf = { ...JSON.parse(Buffer.from(confB64, 'base64').toString()), url: cdpUrl };
      const w = await api.req('PUT', `/v1/sandboxes/${sandboxId}/files?path=${encodeURIComponent(pubConf)}&mode=0600`, conf, { timeoutMs: 60_000 });
      if (w.status >= 300) { log(`  ${tag}: writing its config -> ${w.status}`); continue; }
      confFile = pubConf;
    }
    // Detached (setsid: an exec's own processes end with it), and read back: the steps take
    // longer than one exec may run.
    const f = `/tmp/pt-action-speed-${port}.out`;
    await exec(`rm -f ${f}; setsid -f sh -c 'node /tmp/pt-action-speed.cjs ${port} ${confFile} > ${f} 2>&1' < /dev/null > /dev/null 2>&1; echo ok`);
    let j: any = null;
    for (const end = Date.now() + 10 * 60_000; !j && Date.now() < end;) {
      await sleep(10_000);
      const text = await exec(`cat ${f} 2>/dev/null`).catch(() => '');
      try { j = JSON.parse(text.trim().split('\n').pop() || 'null'); } catch { /* not yet */ }
    }
    if (!j || j.fatal) { log(`  ${tag}: ${j?.fatal ? scrub(j.fatal) : 'no answer in 10 minutes'}`); continue; }
    for (const [k, a] of Object.entries(j.steps as Record<string, number[]>)) put(out, `${tag}.${k}`, a, j.errors?.[k] ?? 0);
    if (j.why && Object.keys(j.why).length) log(`  ${tag} errors: ${scrub(JSON.stringify(j.why))}`);
    log(`  ${tag}: ${Object.keys(j.steps).map((k) => `${k} ${out[`${tag}.${k}`].p50}`).join(', ')}`);
  }
}

// ── the A/B ─────────────────────────────────────────────────────────────────

interface Arm { name: string; dir: string; flag: boolean }
/** --ab: "base=<dir>:0,on=<dir>:1" (dir "original" = the guest's own files). */
export function parseArms(spec: string): Arm[] {
  return spec.split(',').map((x) => {
    const m = /^([a-z0-9_-]+)=(.+):([01])$/.exec(x.trim());
    if (!m) throw new Error(`--ab: "${x}" is not <arm>=<dir>:<0|1>`);
    if (m[2] !== 'original' && !existsSync(join(m[2], 'cdp-proxy.cjs'))) throw new Error(`--ab: ${m[2]}/cdp-proxy.cjs does not exist`);
    return { name: m[1], dir: m[2], flag: m[3] === '1' };
  });
}
/** Rounds of every arm on one browser, the order reversed every other round; per arm, the steps'
 *  stats over every round's samples (errors summed) and the samples themselves. */
async function runAb(api: Api, b: BrowserRow & { sandbox_id?: string }, id: ConfigId, arms: Arm[], rounds: number, o: Opts, log: (s: string) => void) {
  const per = Math.max(1, Math.round(o.samples / rounds));
  const pooled = new Map(arms.map((x) => [x.name, { raw: {} as Record<string, number[]>, errors: {} as Record<string, number> }]));
  for (let r = 0; r < rounds; r++) {
    for (const arm of r % 2 ? [...arms].reverse() : arms) {
      // A try that loses its connections (a Dev deploy rolls the control plane and cuts every CDP
      // socket) is dropped whole, its samples with it, and run again: at most 3 tries.
      let out: Steps | null = null;
      for (let t = 1; !out; t++) {
        log(`### ${id} round ${r + 1}/${rounds}: ${arm.name}${t > 1 ? ` (try ${t})` : ''}`);
        try {
          await swapGuest(api, b.sandbox_id!, arm.dir, log, arm.flag);
          // The navigations' URLs carry the run: one of their own per arm and round, so no arm loads
          // a page from the HTTP cache another arm filled.
          out = await runConfig(api, b, id, { ...o, samples: per, run: `${o.run}-${arm.name}${r}t${t}` }, log);
        } catch (e) {
          log(`  ${arm.name} round ${r + 1} try ${t} failed: ${msg(e)}; its samples are dropped`);
          if (t >= 3) throw e;
          await sleep(30_000);
        }
      }
      const p = pooled.get(arm.name)!;
      for (const [k, v] of Object.entries(rawOf(out))) (p.raw[k] ??= []).push(...v);
      for (const [k, st] of Object.entries(out)) p.errors[k] = (p.errors[k] ?? 0) + st.errors;
    }
  }
  return arms.map((x) => {
    const p = pooled.get(x.name)!;
    const steps: Steps = {};
    for (const [k, v] of Object.entries(p.raw)) steps[k] = stat(v, p.errors[k] ?? 0);
    return { arm: x, steps, samples: p.raw };
  });
}

// ── main ────────────────────────────────────────────────────────────────────

function args(argv: string[]) {
  const a: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1]?.startsWith('--') || argv[i + 1] === undefined ? '1' : argv[++i];
  return a;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.api) { console.error('give --api <url> and --key-file <path> (see the header)'); process.exit(2); }
  const api = new Api(a.api, readKey({ keyFile: a['key-file'], keyEnv: a['key-env'] }));
  const run = a.run ?? new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
  const o: Opts = { samples: Number(a.samples ?? 30), steps: a.steps ? new Set(a.steps.split(',')) : null, country: a.country ?? 'US', run, label: a.label ?? '' };
  const outDir = a.out ?? join(HERE, 'out', `action-${run}`);
  mkdirSync(outDir, { recursive: true });
  const log = (s: string) => { console.log(s); appendFileSync(join(outDir, 'action.log'), s + '\n'); };
  const health = await api.req('GET', '/health');
  log(`# action speed ${run}${o.label ? ` (${o.label})` : ''}: ${a.api} ${health.body?.commit ?? ''}, managed proxy ${o.country}, ${o.samples} samples`);

  const made: string[] = [];
  const sweep = async () => {
    for (const id of made) await api.deleteBrowser(id);
    const left = await api.listTagged({ pt_action_speed: run }).catch(() => []);
    for (const r of left) await api.deleteBrowser(r.id);
    const after = await api.listTagged({ pt_action_speed: run }).catch(() => [{ id: '?' } as BrowserRow]);
    log(after.length ? `cleanup: ${after.length} browser(s) still tagged ${run}` : `cleanup: no browser left tagged ${run}`);
    return after.length === 0;
  };
  process.on('SIGINT', () => { sweep().finally(() => process.exit(130)); });

  const arms = a.ab ? parseArms(a.ab) : null;
  const rounds = Math.max(1, Number(a.rounds ?? 2));
  /** One config's measurement on one browser: the arms of --ab, or one run (after --swap). */
  const measure = async (b: BrowserRow & { sandbox_id?: string }, id: ConfigId) => {
    if (arms) {
      for (const r of await runAb(api, b, id, arms, rounds, o, log)) {
        writeFileSync(join(outDir, `action-${id}-${r.arm.name}.json`), JSON.stringify({
          run, label: r.arm.name, config: id, browser: b.id, deploy: health.body?.commit,
          arm: { dir: r.arm.dir === 'original' ? 'original' : r.arm.dir.replace(/^.*\/scratchpad\//, 'scratchpad/'), flag: r.arm.flag }, rounds,
          steps: r.steps, samples: r.samples,
        }, null, 2));
      }
      return;
    }
    if (a.swap) await swapGuest(api, b.sandbox_id!, a.swap, log, a['swap-flag'] !== '0');
    const res = await runConfig(api, b, id, o, log);
    writeFileSync(join(outDir, `action-${id}${o.label ? '-' + o.label : ''}.json`), JSON.stringify({ run, label: o.label, config: id, browser: b.id, deploy: health.body?.commit, steps: res, samples: rawOf(res) }, null, 2));
  };

  let ok = true;
  try {
    if (a['browser-id']) {
      const b = await api.existingBrowser(a['browser-id']);
      const g = await api.req('GET', `/v1/browsers/${a['browser-id']}`);
      const id = (`${b.headful ? 'headful' : 'headless'}-${g.body?.cdp_access ?? 'full'}`) as ConfigId;
      log(`## ${id} (existing ${b.id})`);
      await measure({ ...b, sandbox_id: g.body?.sandbox_id }, id);
    } else {
      for (const id of (a.configs ?? Object.keys(CONFIGS).join(',')).split(',') as ConfigId[]) {
        const cfg = CONFIGS[id];
        if (!cfg) { log(`unknown config ${id}`); ok = false; continue; }
        log(`## ${id}`);
        const c = await api.createBrowser({
          name: `action-speed-${id}`, ...cfg, proxy: { type: 'managed', country: o.country },
          max_duration_minutes: 120, on_expire: 'delete', metadata: { pt_action_speed: run },
        }, `action-speed-${run}-${id}`);
        if (c.status >= 300 || !c.body?.id) { log(`  create -> ${c.status} ${scrub(JSON.stringify(c.body)).slice(0, 200)}`); ok = false; continue; }
        made.push(c.body.id);
        log(`  ${c.body.id} created in ${c.ms} ms`);
        try {
          await measure(c.body as any, id);
        } catch (e) { log(`  ${id} failed: ${msg(e)}`); ok = false; }
        finally { await api.deleteBrowser(c.body.id); }
      }
    }
  } finally {
    if (!a['browser-id'] && !(await sweep())) ok = false;
  }
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
