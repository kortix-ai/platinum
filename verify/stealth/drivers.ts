// The two CDP clients the scorecard measures with.
//
//   playwright  chromium.connectOverCDP, one new page per visit: the realistic agent client. It
//               enables Runtime (and more) on every page, which some detectors can see.
//   raw         a minimal CDP client that enables no domain at all. It creates a target,
//               navigates it, and reads the page from an isolated world (Page.createIsolatedWorld
//               + Runtime.evaluate with that contextId, which needs no Runtime.enable).
//
// Either way a page is read with DOM-only code (checks.ts extractors), and a cdp_url never
// reaches a log or an error message (api.ts scrub).

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import type { Capture } from './checks.ts';
import { scrub } from './api.ts';

export type ClientKind = 'playwright' | 'raw';

export interface Visit {
  /** The navigation's own outcome: HTTP status (Playwright only) or the error that stopped it. */
  nav: { status: number | null; error?: string };
  capture(extract?: () => unknown): Promise<Capture>;
  /** One human-like click on the Cloudflare Turnstile checkbox. false: no widget on the page. */
  clickTurnstile(): Promise<boolean>;
  screenshot(path: string): Promise<void>;
  close(): Promise<void>;
}

export interface Driver {
  open(url: string): Promise<Visit>;
  disconnect(): Promise<void>;
  /** Reliability notes (not camouflage verdicts), such as the blank-tab connect workaround. */
  notes: string[];
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A short human-ish path to (x, y): a far start, an overshoot, the target, then press and release. */
function mousePath(x: number, y: number): { x: number; y: number; wait: number }[] {
  const pts: { x: number; y: number; wait: number }[] = [];
  const sx = rnd(250, 700), sy = rnd(450, 700), ox = x - rnd(40, 90), oy = y + rnd(15, 45);
  const seg = (ax: number, ay: number, bx: number, by: number, n: number) => {
    for (let i = 1; i <= n; i++) pts.push({ x: ax + ((bx - ax) * i) / n, y: ay + ((by - ay) * i) / n, wait: rnd(8, 22) });
  };
  pts.push({ x: sx, y: sy, wait: rnd(150, 300) });
  seg(sx, sy, ox, oy, Math.round(rnd(14, 24)));
  seg(ox, oy, x, y, Math.round(rnd(8, 14)));
  return pts;
}

/**
 * Workaround (Dev, 2026-12-03): about 1 in 4 fresh browsers has an initial page target whose url is
 * '', and Playwright's connectOverCDP hangs on it. Over raw CDP: open about:blank, close every
 * url-'' page. Returns how many it closed.
 */
async function closeBlankTargets(cdpUrl: string): Promise<number> {
  const ws = new WebSocket(cdpUrl);
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error('raw CDP: connect failed')); setTimeout(() => fail(new Error('raw CDP: connect timed out')), 30_000); });
  let seq = 0; const pend = new Map<number, (d: any) => void>();
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && pend.has(d.id)) { pend.get(d.id)!(d); pend.delete(d.id); } };
  const send = (method: string, params: object = {}) => new Promise<any>((ok) => { const id = ++seq; pend.set(id, (d) => ok(d.result ?? {})); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => ok({}), 15_000); });
  try {
    const { targetInfos = [] } = await send('Target.getTargets');
    const blank = targetInfos.filter((t: any) => t.type === 'page' && t.url === '');
    if (!blank.length) return 0;
    await send('Target.createTarget', { url: 'about:blank' });
    for (const t of blank) await send('Target.closeTarget', { targetId: t.targetId });
    return blank.length;
  } finally { try { ws.close(); } catch { /* gone */ } }
}

const msg = (e: unknown) => scrub(String((e as any)?.message ?? e)).split('\n')[0].slice(0, 300);
const BODY_TEXT = () => (document.body ? document.body.innerText : '');

// ---------- Playwright ----------

export async function playwrightDriver(cdpUrl: string): Promise<Driver> {
  let browser: Browser;
  const notes: string[] = [];
  try { browser = await chromium.connectOverCDP(cdpUrl, { timeout: 30_000 }); }
  catch (e) {
    // The url-'' tab hang (closeBlankTargets): fix the tabs over raw CDP, then connect again.
    let closed = 0;
    try { closed = await closeBlankTargets(cdpUrl); } catch (e2) { notes.push(`blank-tab fix failed: ${msg(e2)}`); }
    notes.push(`connectOverCDP timed out once (${msg(e).slice(0, 80)}); closed ${closed} url-'' tab(s) and reconnected`);
    try { browser = await chromium.connectOverCDP(cdpUrl, { timeout: 60_000 }); }
    catch (e3) { throw new Error(`connectOverCDP: ${msg(e3)} (after the blank-tab fix)`); }
  }
  const ctx: BrowserContext = browser.contexts()[0] ?? await browser.newContext();
  return {
    notes,
    async open(url) {
      const page: Page = await ctx.newPage();
      const nav: Visit['nav'] = { status: null };
      try {
        const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
        nav.status = resp ? resp.status() : null;
      } catch (e) { nav.error = msg(e); }
      return {
        nav,
        async capture(extract) {
          const text = await page.evaluate(BODY_TEXT).catch((e) => { throw new Error(`read text: ${msg(e)}`); });
          const title = await page.title().catch(() => '');
          const extra = extract ? await page.evaluate(extract).catch(() => undefined) : undefined;
          return { text, title, status: nav.status, finalUrl: page.url(), extra };
        },
        async clickTurnstile() {
          const f = page.frames().find((x) => /challenges\.cloudflare\.com/.test(x.url()));
          const el = f && await f.frameElement().catch(() => null);
          const box = el && await el.boundingBox().catch(() => null);
          if (!box) return false;
          const x = box.x + rnd(24, 33), y = box.y + box.height / 2 + rnd(-4, 4);
          for (const pt of mousePath(x, y)) { await page.mouse.move(pt.x, pt.y); await pause(pt.wait); }
          await pause(rnd(90, 240));
          await page.mouse.down(); await pause(rnd(60, 130)); await page.mouse.up();
          return true;
        },
        async screenshot(path) { await page.screenshot({ path, timeout: 30_000 }).catch(() => {}); },
        async close() { await page.close().catch(() => {}); },
      };
    },
    // Disconnects only: the browser itself is deleted through the API.
    async disconnect() { await browser.close().catch(() => {}); },
  };
}

// ---------- raw CDP, no domain ever enabled ----------

export async function rawDriver(cdpUrl: string): Promise<Driver> {
  const ws = new WebSocket(cdpUrl);
  await new Promise<void>((ok, fail) => {
    const t = setTimeout(() => fail(new Error('raw CDP: connect timed out')), 60_000);
    ws.onopen = () => { clearTimeout(t); ok(); };
    ws.onerror = () => { clearTimeout(t); fail(new Error('raw CDP: connect failed')); };
  });
  let seq = 0;
  const pending = new Map<number, (d: any) => void>();
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    if (d.id && pending.has(d.id)) { pending.get(d.id)!(d); pending.delete(d.id); }
  };
  const send = (method: string, params: object = {}, sessionId?: string, timeoutMs = 30_000) => new Promise<any>((ok, fail) => {
    const id = ++seq;
    const t = setTimeout(() => { pending.delete(id); fail(new Error(`raw CDP: ${method} timed out`)); }, timeoutMs);
    pending.set(id, (d) => { clearTimeout(t); d.error ? fail(new Error(`raw CDP: ${method}: ${d.error.message}`)) : ok(d.result); });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  return {
    notes: [],
    async open(url) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const nav: Visit['nav'] = { status: null };
      try {
        const r = await send('Page.navigate', { url }, sessionId, 60_000);
        if (r?.errorText) nav.error = r.errorText;
      } catch (e) { nav.error = msg(e); }
      return {
        nav,
        async capture(extract) {
          // A fresh isolated world per read: a navigation (a challenge reload) drops the old one.
          const tree = await send('Page.getFrameTree', {}, sessionId);
          const w = await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'camo' }, sessionId);
          const expression = `(() => ({ text: (${BODY_TEXT.toString()})(), title: document.title, url: location.href, extra: ${extract ? `(${extract.toString()})()` : 'undefined'} }))()`;
          const ev = await send('Runtime.evaluate', { expression, contextId: w.executionContextId, returnByValue: true }, sessionId);
          if (ev.exceptionDetails) throw new Error(`read page: ${ev.exceptionDetails.text ?? 'exception'}`);
          const v = ev.result?.value ?? {};
          return { text: v.text ?? '', title: v.title, status: null, finalUrl: v.url, extra: v.extra };
        },
        async clickTurnstile() {
          // Where the widget is, with no domain enabled: the Turnstile container's box from the page
          // (an isolated-world DOM read; the challenge iframe is cross-site, so it is not in this
          // session's frame tree), else the iframe's owner box through DOM.getBoxModel.
          let box: { x: number; y: number; h: number } | undefined;
          try {
            const tree = await send('Page.getFrameTree', {}, sessionId);
            const w = await send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'camo' }, sessionId);
            const expression = `(() => { const pick = [document.querySelector('iframe[src*="challenges.cloudflare.com"]'), document.querySelector('.cf-turnstile'),
              document.querySelector('[name="cf-turnstile-response"]') && document.querySelector('[name="cf-turnstile-response"]').parentElement];
              for (const el of pick) { if (!el) continue; const r = el.getBoundingClientRect(); if (r.width > 40 && r.height > 20) return { x: r.left, y: r.top, h: r.height }; }
              return null; })()`;
            const ev = await send('Runtime.evaluate', { expression, contextId: w.executionContextId, returnByValue: true }, sessionId);
            if (ev.result?.value) box = ev.result.value;
          } catch { /* next way */ }
          if (!box) {
            try {
              const tree = await send('Page.getFrameTree', {}, sessionId);
              const find = (n: any): any => (/challenges\.cloudflare\.com/.test(n.frame?.url ?? '') ? n.frame : (n.childFrames ?? []).map(find).find(Boolean));
              const fr = find(tree.frameTree);
              if (fr) {
                const owner = await send('DOM.getFrameOwner', { frameId: fr.id }, sessionId);
                const q = (await send('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, sessionId)).model?.border;
                if (q) box = { x: Math.min(q[0], q[6]), y: Math.min(q[1], q[3]), h: Math.max(q[5], q[7]) - Math.min(q[1], q[3]) };
              }
            } catch { /* no widget */ }
          }
          if (!box) return false;
          const x = box.x + rnd(24, 33), y = box.y + box.h / 2 + rnd(-4, 4);
          const mouse = (type: string, px: number, py: number, extra: object = {}) =>
            send('Input.dispatchMouseEvent', { type, x: px, y: py, button: type === 'mouseMoved' ? 'none' : 'left', ...extra }, sessionId);
          for (const pt of mousePath(x, y)) { await mouse('mouseMoved', pt.x, pt.y); await pause(pt.wait); }
          await pause(rnd(90, 240));
          await mouse('mousePressed', x, y, { clickCount: 1, buttons: 1 }); await pause(rnd(60, 130));
          await mouse('mouseReleased', x, y, { clickCount: 1, buttons: 0 });
          return true;
        },
        async screenshot(path) {
          try {
            const s = await send('Page.captureScreenshot', { format: 'png' }, sessionId, 30_000);
            if (s?.data) writeFileSync(path, Buffer.from(s.data, 'base64'));
          } catch { /* evidence only */ }
        },
        async close() { await send('Target.closeTarget', { targetId }).catch(() => {}); },
      };
    },
    async disconnect() { try { ws.close(); } catch { /* gone */ } },
  };
}

export const driverFor = (kind: ClientKind, cdpUrl: string) => (kind === 'playwright' ? playwrightDriver(cdpUrl) : rawDriver(cdpUrl));
