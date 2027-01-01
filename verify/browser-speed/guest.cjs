// The in-guest half of the action-speed bench (action.ts): the same CDP steps, timed from inside
// the browser's own guest, once straight to Chromium (127.0.0.1:9222) and once through the CDP
// proxy (127.0.0.1:3000, and its restricted filter on a restricted browser). The client's number
// minus the proxy's is the network and the relays (client -> Caddy -> control plane -> host edge
// -> guest); the proxy's minus Chromium's is the proxy (and filter).
//
//   node guest.cjs <port> <args.json>   args: { samples, heavy, test, full, fullSamples }
//   node guest.cjs public <args.json>   the same steps through the browser's public CDP URL
//                                       (args.url, written by action.ts through the files API and
//                                       deleted here once read): a client next to the control
//                                       plane, so client -> public URL minus this is the WAN.
//
// Prints one JSON object: { port, steps: { <step>: [ms, ...] }, errors: { <step>: n } }.
// It opens a tab of its own and closes it at the end; it never touches the client's tabs.
'use strict';
const http = require('http');

// Chromium's own port (the guest's is 9222; a local run of this file may move it).
const CHROMIUM = Number(process.env.PT_CHROMIUM_PORT || 9222);
const pub = process.argv[2] === 'public';
const port = pub ? 'public' : Number(process.argv[2]);
const conf = JSON.parse(require('fs').readFileSync(process.argv[3], 'utf8'));
// The public URL carries the browser's CDP token: off the disk as soon as it is read.
if (pub) try { require('fs').unlinkSync(process.argv[3]); } catch { /* gone */ }
const { samples, heavy: heavyUrl, test: testUrl, full: fullUrl, fullSamples } = conf;
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function browserPath() {
  return new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: CHROMIUM, path: '/json/version', timeout: 5000 }, (r) => {
      let b = ''; r.on('data', (d) => { b += d; });
      r.on('end', () => { try { resolve(new URL(JSON.parse(b).webSocketDebuggerUrl).pathname); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

async function open(path) {
  const ws = new WebSocket(pub ? conf.url : `ws://127.0.0.1:${port}${port === CHROMIUM ? path : '/'}`);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('connect failed')); setTimeout(() => no(new Error('connect timed out')), 30000); });
  let id = 0;
  const pend = new Map(), subs = new Set();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); return d.error ? p.no(new Error(d.error.message)) : p.ok(d.result); }
    for (const f of subs) f(d);
  };
  // A connection that closes fails what waits on it at once (and every later send), not after
  // each send's own timeout: a step then counts errors instead of hanging the run.
  let closed = null;
  ws.onclose = (e) => { closed = new Error(`connection closed (${e.code})`); for (const p of pend.values()) p.no(closed); pend.clear(); };
  const send = (method, params = {}, sessionId, ms = 60000) => new Promise((ok, no) => {
    if (closed) return no(closed);
    const i = ++id;
    pend.set(i, { ok, no });
    setTimeout(() => { if (pend.delete(i)) no(new Error(`${method} timed out`)); }, ms);
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const wait = (pred, ms = 60000) => new Promise((ok, no) => {
    const f = (d) => { if (pred(d)) { subs.delete(f); ok(d); } };
    subs.add(f);
    setTimeout(() => { if (subs.delete(f)) no(new Error('event timed out')); }, ms);
  });
  return { ws, send, wait, close: () => ws.close() };
}

/** Runs in the page: how many RGBA bytes differ between two base64 PNGs (-1: other sizes). */
async function pngDiff(a, b) {
  const px = async (d) => {
    const bytes = Uint8Array.from(atob(d), (ch) => ch.charCodeAt(0));
    const bm = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const cv = new OffscreenCanvas(bm.width, bm.height), g = cv.getContext('2d');
    g.drawImage(bm, 0, 0);
    return { w: bm.width, h: bm.height, p: g.getImageData(0, 0, bm.width, bm.height).data };
  };
  const [x, y] = [await px(a), await px(b)];
  if (x.w !== y.w || x.h !== y.h) return -1;
  let n = 0;
  for (let i = 0; i < x.p.length; i++) if (x.p[i] !== y.p[i]) n++;
  return n;
}

(async () => {
  const out = { port, steps: {}, errors: {} };
  const path = pub ? null : await browserPath();
  const c = await open(path);
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: s } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Runtime.runIfWaitingForDebugger', {}, s).catch(() => {});
  await c.send('Page.enable', {}, s);
  out.why = {};
  const step = async (name, n, fn) => {
    const a = out.steps[name] = [];
    let row = 0;
    for (let i = 0; i < n && row < 3; i++) {
      const t0 = now();
      try { const v = await fn(i); a.push(typeof v === 'number' ? v : now() - t0); row = 0; }
      catch (e) { out.errors[name] = (out.errors[name] || 0) + 1; out.why[name] = String(e && e.message || e).slice(0, 160); row++; }
    }
  };
  const goto = async (url) => {
    const loaded = c.wait((d) => d.sessionId === s && d.method === 'Page.loadEventFired', 90000);
    await c.send('Page.navigate', { url }, s, 90000);
    await loaded;
  };

  if (pub) {
    // The network under the public leg: TCP connect from this guest to the URL's host.
    const net = require('net'), host = new URL(conf.url).hostname;
    await step('tcp_connect', 15, () => new Promise((ok, no) => { const t0 = now(); const k = net.connect(443, host); k.once('connect', () => { k.destroy(); ok(now() - t0); }); k.once('error', no); }));
  }
  await step('cdp_rtt', samples * 2, () => c.send('Runtime.evaluate', { expression: '1+1' }, s));
  await step('reconnect', samples, async () => { const d = await open(path); await d.send('Browser.getVersion'); d.close(); });

  await goto(testUrl);
  await step('click_paint', samples, async () => {
    const t0 = now();
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 200, y: 140, button: 'left', clickCount: 1 }, s);
    await c.send('Runtime.evaluate', { expression: 'window.__paint', awaitPromise: true }, s);
    return now() - t0;
  });
  const text = 'The quick brown fox jumps over the lazy dog 012345';
  await step('type50_insert', samples, async () => {
    await c.send('Runtime.evaluate', { expression: 'document.getElementById("i").value = ""; document.getElementById("i").focus()' }, s);
    const t0 = now();
    await c.send('Input.insertText', { text }, s);
    return now() - t0;
  });

  await goto(heavyUrl);
  await sleep(1000);
  await step('screenshot_viewport', samples, () => c.send('Page.captureScreenshot', {}, s));
  await step('screenshot_viewport_fast', samples, () => c.send('Page.captureScreenshot', { optimizeForSpeed: true }, s));
  // Straight to Chromium only (the proxy may add optimizeForSpeed to the first): the RGBA bytes that
  // differ between two captures of the page, decoded in the page itself; -1 when their sizes differ.
  // Two plain captures are the control (a page that moves differs by itself).
  const diff = (a, b) => c.send('Runtime.evaluate', { expression: `(${pngDiff.toString()})(${JSON.stringify(a)}, ${JSON.stringify(b)})`, awaitPromise: true, returnByValue: true }, s, 60000)
    .then((r) => { if (!r.result || typeof r.result.value !== 'number') throw new Error('no diff'); return r.result.value; });
  const shot = (p) => c.send('Page.captureScreenshot', p, s).then((r) => r.data);
  if (port === CHROMIUM) {
    await step('png_diff_control', 3, async () => diff(await shot({}), await shot({})));
    await step('png_diff_fast', 3, async () => diff(await shot({}), await shot({ optimizeForSpeed: true })));
  }
  await step('a11y_full_tree', samples, () => c.send('Accessibility.getFullAXTree', {}, s, 60000));
  await step('new_tab', samples, async () => {
    const t0 = now();
    const t = await c.send('Target.createTarget', { url: 'about:blank' });
    const ms = now() - t0;
    await c.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
    return ms;
  });
  // A full-page capture, as Playwright's page.screenshot({fullPage: true}) asks for one.
  if (pub) { await c.send('Target.closeTarget', { targetId }).catch(() => {}); c.close(); process.stdout.write(JSON.stringify(out) + '\n'); process.exit(0); }
  await goto(fullUrl);
  await sleep(1000);
  const full = async (extra) => {
    const lm = await c.send('Page.getLayoutMetrics', {}, s);
    const clip = { x: 0, y: 0, width: lm.cssContentSize.width, height: lm.cssContentSize.height, scale: 1 };
    await c.send('Page.captureScreenshot', { clip, captureBeyondViewport: true, ...extra }, s, 180000);
  };
  await step('screenshot_full', fullSamples, () => full({}));
  await step('screenshot_full_fast', fullSamples, () => full({ optimizeForSpeed: true }));
  if (port === CHROMIUM) {
    const fullShot = async (extra) => {
      const lm = await c.send('Page.getLayoutMetrics', {}, s);
      const clip = { x: 0, y: 0, width: lm.cssContentSize.width, height: lm.cssContentSize.height, scale: 1 };
      return (await c.send('Page.captureScreenshot', { clip, captureBeyondViewport: true, ...extra }, s, 180000)).data;
    };
    await step('png_diff_full_control', 2, async () => diff(await fullShot({}), await fullShot({})));
    await step('png_diff_full_fast', 2, async () => diff(await fullShot({}), await fullShot({ optimizeForSpeed: true })));
  }
  await c.send('Target.closeTarget', { targetId }).catch(() => {});
  c.close();
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(0);
})().catch((e) => { process.stdout.write(JSON.stringify({ port, fatal: String(e && e.message || e) }) + '\n'); process.exit(1); });
