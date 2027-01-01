// Browser tools end to end against a REAL headless Chromium.
//
// The /v1/browsers API is faked (routeMock); everything after it is real: the
// tools mint a URL through the fake API, connect through a fake preview proxy
// that checks the URL's token like the edge does, and speak CDP to a Chromium
// on loopback driving a local test site. Skips (and says why) when no Chromium
// or Chrome binary is found; set CHROME_PATH to point at one.

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Connected, type Route } from './helpers.js';
import { ALL_PERMISSIONS } from '../src/server.js';
import { BrowserPool } from '../src/browserPool.js';
import { SCREENSHOT_MAX_BYTES, FULL_PAGE_MAX_HEIGHT, BROWSERS_OFF } from '../src/browserTools.js';
import { findChromium, launchChromium, startProxy, startSite, LONG_TEXT, type Chromium } from './chromium.js';

setDefaultTimeout(30_000);

const bin = findChromium();
let chrome: Chromium | null = null;
let skipWhy = bin ? '' : 'no Chromium/Chrome binary found (set CHROME_PATH)';
if (bin) {
  try { chrome = await launchChromium(bin); } catch (e) { skipWhy = (e as Error).message; }
}
if (skipWhy) console.warn(`[browsers.e2e] SKIPPED: ${skipWhy}`);
const suite = chrome ? describe : describe.skip;

type Mode = 'ok' | 'bad' | 'not_ready';

/** The fake /v1/browsers API, backed by the proxy for URLs. */
function fakeApi(proxy: ReturnType<typeof startProxy>) {
  const st = {
    browsers: new Map<string, any>(),
    minted: [] as string[],
    mints: 0,
    mintMode: 'ok' as Mode,
    createUrl: 'ok' as 'ok' | 'expired',
  };
  let n = 0;
  const view = (b: any) => ({ ...b });
  const url = (ttl = 600_000) => { const m = proxy.mint(ttl); st.minted.push(m.token); return m; };
  const one = /^\/v1\/browsers\/([^/]+)$/;
  const routes: Route[] = [
    { method: 'POST', path: '/v1/browsers', respond: ({ body }) => {
      const id = `brw_e2e${++n}`;
      const b = { id, name: body?.name ?? null, status: 'running', sandbox_id: `sbx_${id}`, region: 'local',
        idle_timeout_minutes: body?.idle_timeout_minutes ?? 0, last_error: null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      st.browsers.set(id, b);
      const m = url(st.createUrl === 'expired' ? -1 : 600_000);
      return { status: 201, json: { ...view(b), cdp_url: m.url, cdp_url_expires_at: st.createUrl === 'expired' ? new Date(Date.now() + 600_000).toISOString() : m.expires_at } };
    } },
    { method: 'GET', path: '/v1/browsers', respond: () => {
      const rows = [...st.browsers.values()].filter((b) => b.status !== 'deleted').map(view);
      return { json: { rows, total: rows.length, has_more: false } };
    } },
    { method: 'GET', path: one, respond: ({ path }) => {
      const b = st.browsers.get(one.exec(path)![1]);
      return b ? { json: view(b) } : { status: 404, json: { error: 'browser not found', code: 'not_found' } };
    } },
    { method: 'POST', path: /^\/v1\/browsers\/[^/]+\/cdp-url$/, respond: ({ path }) => {
      st.mints++;
      const b = st.browsers.get(path.split('/')[3]);
      if (!b) return { status: 404, json: { error: 'browser not found', code: 'not_found' } };
      if (st.mintMode === 'not_ready') return { status: 503, json: { error: 'browser is not ready', code: 'browser_not_ready' }, headers: { 'retry-after': '2' } };
      const m = st.mintMode === 'bad' ? { url: `ws://127.0.0.1:${proxy.port}/?t=bogus${st.mints}`, expires_at: new Date(Date.now() + 600_000).toISOString(), token: `bogus${st.mints}` } : url();
      if (st.mintMode === 'bad') st.minted.push(m.token);
      return { json: { cdp_url: m.url, expires_at: m.expires_at } };
    } },
    { method: 'POST', path: /^\/v1\/browsers\/[^/]+\/pause$/, respond: ({ path }) => {
      const b = st.browsers.get(path.split('/')[3]);
      if (b.status !== 'running') return { status: 409, json: { error: 'browser is not running', code: 'browser_not_running' } };
      b.status = 'paused';
      proxy.killAll();
      return { json: view(b) };
    } },
    { method: 'POST', path: /^\/v1\/browsers\/[^/]+\/resume$/, respond: ({ path }) => {
      const b = st.browsers.get(path.split('/')[3]);
      if (b.status !== 'paused') return { status: 409, json: { error: 'browser is not paused', code: 'browser_not_paused' } };
      b.status = 'running';
      const m = url();
      return { json: { ...view(b), cdp_url: m.url, cdp_url_expires_at: m.expires_at } };
    } },
    { method: 'DELETE', path: one, respond: ({ path }) => {
      const b = st.browsers.get(one.exec(path)![1]);
      if (!b || b.status === 'deleted') return { status: 404, json: { error: 'browser not found', code: 'not_found' } };
      b.status = 'deleted';
      return { json: { id: b.id, status: 'deleted' } };
    } },
  ];
  // Connecting with a valid token wakes a paused browser (docs/browsers.md).
  proxy.onConnect = () => { for (const b of st.browsers.values()) if (b.status === 'paused') b.status = 'running'; };
  return { st, routes };
}

suite('browser tools against a real Chromium', () => {
  let proxy: ReturnType<typeof startProxy>;
  let site: ReturnType<typeof startSite>;
  let api: ReturnType<typeof fakeApi>;
  let mock: ReturnType<typeof routeMock>;
  let pool: BrowserPool;
  let conn: Connected;
  let id: string;
  const TOKEN = 'FAKE-e2e-key-1';  // gitleaks:allow

  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(conn.client, name, args);
    const all = JSON.stringify(r);
    // The CDP URL and its token never reach the model.
    expect(all).not.toContain('ws://');
    for (const t of api.st.minted) expect(all).not.toContain(t);
    return r as typeof r & { structuredContent: any };
  };

  beforeAll(async () => {
    proxy = startProxy(chrome!.wsUrl);
    site = startSite();
    api = fakeApi(proxy);
    mock = routeMock(api.routes);
    pool = new BrowserPool({ connectTimeoutMs: 5_000, wakeTimeoutMs: 5_000 });
    conn = await connectServer(new Platinum({ token: TOKEN, apiUrl: 'http://mock', fetch: mock.fetch, retries: 0 }),
      { permissions: ALL_PERMISSIONS, browserPool: pool });
  });

  afterAll(async () => {
    await conn?.close();
    pool?.closeAll();
    proxy?.stop();
    site?.stop();
    await chrome?.stop();
  });

  it('browser_create returns the id and status, keeps the CDP URL to itself, sends an idempotency key and a 15 m idle timeout', async () => {
    const r = await call('browser_create', { name: 'e2e' });
    expect(r.isError).toBeFalsy();
    id = r.structuredContent.id;
    expect(id).toMatch(/^brw_e2e/);
    expect(r.structuredContent.status).toBe('running');
    expect(r.structuredContent.cdp_url).toBeUndefined();
    expect(r.text).toMatch(/bills/);
    const post = mock.calls.find((c) => c.method === 'POST' && c.path === '/v1/browsers')!;
    expect(post.headers['idempotency-key']).toMatch(/^mcp-/);
    expect((post.body as any).idle_timeout_minutes).toBe(15);
  });

  it('browser_navigate loads the page and reports final URL, title and HTTP status, using the URL create returned', async () => {
    const r = await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ url: `${site.origin}/`, title: 'Test home', http_status: 200, loaded: true });
    expect(api.st.mints).toBe(0);   // the create's URL was used, no mint
  });

  it('browser_navigate reports a 404 status and a refused connection without hanging', async () => {
    const r = await call('browser_navigate', { browser_id: id, url: `${site.origin}/missing` });
    expect(r.structuredContent.http_status).toBe(404);
    expect(r.isError).toBeFalsy();
    const refused = await call('browser_navigate', { browser_id: id, url: 'http://127.0.0.1:9/' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/net::ERR_/);
  });

  it('a slow page is reported as not loaded (not an error), and a silent server as not answered', async () => {
    const slow = await call('browser_navigate', { browser_id: id, url: `${site.origin}/slow-body`, timeout_ms: 1_000 });
    expect(slow.isError).toBeFalsy();
    expect(slow.structuredContent.loaded).toBe(false);
    expect(slow.text).toMatch(/not reached within 1000 ms/);
    const t0 = Date.now();
    const silent = await call('browser_navigate', { browser_id: id, url: `${site.origin}/slow-headers`, timeout_ms: 1_000 });
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(silent.isError).toBeFalsy();
    expect(silent.text).toMatch(/had not answered/);
  });

  it('browser_read_page: visible text (not hidden text), links, html, one element', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const t = await call('browser_read_page', { browser_id: id });
    expect(t.structuredContent.content).toContain('Hello from the test site.');
    expect(t.structuredContent.content).not.toContain('hidden paragraph text');
    expect(t.structuredContent.content).not.toContain('<h1>');
    const l = await call('browser_read_page', { browser_id: id, mode: 'links' });
    expect(l.structuredContent.content).toContain(`Go to next -> ${site.origin}/next`);
    const h = await call('browser_read_page', { browser_id: id, mode: 'html' });
    expect(h.structuredContent.content).toContain('<form');
    const one = await call('browser_read_page', { browser_id: id, selector: '#out' });
    expect(one.structuredContent.content).toBe('not clicked');
  });

  it('browser_read_page pages a long text with offset/limit and the pages join to the whole text', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/long` });
    let offset = 0;
    let joined = '';
    let pages = 0;
    for (;;) {
      const r = await call('browser_read_page', { browser_id: id, offset });
      pages++;
      expect(Buffer.byteLength(r.structuredContent.content)).toBeLessThanOrEqual(50_000);
      joined += r.structuredContent.content;
      expect(r.structuredContent.total_chars).toBe(LONG_TEXT.length);
      if (!r.structuredContent.truncated) { expect(r.structuredContent.next_offset).toBeNull(); break; }
      expect(r.text).toContain(`offset=${r.structuredContent.next_offset}`);
      offset = r.structuredContent.next_offset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(joined).toBe(LONG_TEXT);
  });

  it('browser_screenshot returns a JPEG image of the viewport', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const r = await call('browser_screenshot', { browser_id: id });
    expect(r.isError).toBeFalsy();
    const img = r.content.find((c: any) => c.type === 'image') as any;
    expect(img.mimeType).toBe('image/jpeg');
    const bytes = Buffer.from(img.data, 'base64');
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes.length).toBe(r.structuredContent.bytes);
    expect(r.structuredContent.full_page).toBe(false);
  });

  it('a full-page screenshot of a tall noisy page is cut in height and kept under the byte cap', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/noise` });
    const r = await call('browser_screenshot', { browser_id: id, full_page: true, quality: 90 });
    expect(r.isError).toBeFalsy();
    const img = r.content.find((c: any) => c.type === 'image') as any;
    expect(Buffer.from(img.data, 'base64').length).toBeLessThanOrEqual(SCREENSHOT_MAX_BYTES);
    expect(r.structuredContent.cut_at_height).toBe(FULL_PAGE_MAX_HEIGHT);
    expect(r.structuredContent.scale).toBeLessThan(1);   // noise does not compress: it had to shrink
    expect(r.text).toMatch(/lowered to fit/);
  });

  it('browser_click by selector and by x/y dispatches real clicks; a click on a link navigates', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const c1 = await call('browser_click', { browser_id: id, selector: '#btn' });
    expect(c1.isError).toBeFalsy();
    expect(c1.structuredContent.navigated).toBe(false);
    const ev = await call('browser_evaluate', { browser_id: id,
      expression: "(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, trusted: null }; })()" });
    const { x, y } = JSON.parse(ev.structuredContent.result);
    await call('browser_click', { browser_id: id, x, y });
    const out = await call('browser_read_page', { browser_id: id, selector: '#out' });
    expect(out.structuredContent.content).toBe('clicked 2');
    const nav = await call('browser_click', { browser_id: id, selector: '#to-next' });
    expect(nav.structuredContent).toMatchObject({ navigated: true, loaded: true, url: `${site.origin}/next`, title: 'Next page' });
  });

  it('browser_click on an element with no box falls back to element.click(); a missing selector errors after its wait', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const r = await call('browser_click', { browser_id: id, selector: '#nobox' });
    expect(r.text).toMatch(/element\.click\(\)/);
    expect((await call('browser_read_page', { browser_id: id, selector: '#out' })).structuredContent.content).toBe('nobox clicked');
    const t0 = Date.now();
    const miss = await call('browser_click', { browser_id: id, selector: '#nope', timeout_ms: 500 });
    expect(miss.isError).toBe(true);
    expect(miss.text).toMatch(/No element matches/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const bad = await call('browser_click', { browser_id: id, selector: '##', timeout_ms: 500 });
    expect(bad.text).toMatch(/not a valid CSS selector/);
  });

  it('browser_type fills an input (append, clear) and press_enter submits the form', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const a = await call('browser_type', { browser_id: id, selector: '#q', text: 'hel' });
    expect(a.structuredContent.value).toBe('hel');
    const b = await call('browser_type', { browser_id: id, selector: '#q', text: 'lo' });
    expect(b.structuredContent.value).toBe('hello');
    const c = await call('browser_type', { browser_id: id, selector: '#q', text: 'platinum', clear: true, press_enter: true });
    expect(c.structuredContent.navigated).toBe(true);
    expect(c.structuredContent.url).toBe(`${site.origin}/submit?q=platinum`);
    expect((await call('browser_read_page', { browser_id: id })).structuredContent.content).toContain('got platinum');
  });

  it('browser_type into a contenteditable, and browser_press_key types and edits', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const r = await call('browser_type', { browser_id: id, selector: '#ed', text: 'new text', clear: true });
    expect(r.structuredContent.value).toBe('new text');
    await call('browser_click', { browser_id: id, selector: '#q' });
    await call('browser_press_key', { browser_id: id, key: 'x' });
    await call('browser_press_key', { browser_id: id, key: 'Shift+y' });
    await call('browser_press_key', { browser_id: id, key: 'z' });
    await call('browser_press_key', { browser_id: id, key: 'Backspace' });
    const v = await call('browser_evaluate', { browser_id: id, expression: "document.getElementById('q').value" });
    expect(v.structuredContent.result).toBe('"xY"');
    const bad = await call('browser_press_key', { browser_id: id, key: 'Hyper+q' });
    expect(bad.isError).toBe(true);
    const enter = await call('browser_press_key', { browser_id: id, key: 'Enter' });
    expect(enter.structuredContent.url).toBe(`${site.origin}/submit?q=xY`);
  });

  it('browser_evaluate: values, objects, promises, top-level await, throws, size cap, a page without eval', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    expect((await call('browser_evaluate', { browser_id: id, expression: 'document.title' })).structuredContent)
      .toMatchObject({ type: 'string', result: '"Test home"', truncated: false });
    const obj = await call('browser_evaluate', { browser_id: id, expression: 'const a = 2; ({ a, list: [1, 2], el: document.body })' });
    expect(JSON.parse(obj.structuredContent.result)).toEqual({ a: 2, list: [1, 2], el: '<body>' });
    expect((await call('browser_evaluate', { browser_id: id, expression: 'Promise.resolve(41).then(x => x + 1)' })).structuredContent.result).toBe('42');
    expect((await call('browser_evaluate', { browser_id: id, expression: 'await new Promise(r => setTimeout(() => r("later"), 50))' })).structuredContent.result).toBe('"later"');
    const thrown = await call('browser_evaluate', { browser_id: id, expression: 'throw new Error("boom")' });
    expect(thrown.isError).toBe(true);
    expect(thrown.text).toContain('boom');
    const big = await call('browser_evaluate', { browser_id: id, expression: '"x".repeat(5000000)' });
    expect(big.structuredContent.truncated).toBe(true);
    expect(big.structuredContent.total_chars).toBe(5_000_002);
    expect(big.structuredContent.result.length).toBeLessThanOrEqual(20_000);
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/csp` });
    const csp = await call('browser_evaluate', { browser_id: id, expression: 'document.title + "!"' });
    expect(csp.isError).toBeFalsy();
    expect(csp.structuredContent.result).toBe('"Strict!"');
  });

  it('page-controlled sizes: the title, url, labels and an evaluate fallback value are cut inside the page', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/huge` });
    proxy.resetLargest();
    const r = await call('browser_read_page', { browser_id: id });
    expect(r.structuredContent.title.length).toBeLessThanOrEqual(4_096);
    expect(r.structuredContent.url.length).toBeLessThanOrEqual(8_192);
    expect(r.structuredContent.url.endsWith('…')).toBe(true);
    // Chromium's own replies (Target.getTargets: a 20 kB URL) are the largest left.
    expect(proxy.largest).toBeLessThan(64_000);
    proxy.resetLargest();
    const c = await call('browser_click', { browser_id: id, selector: 'button' });
    expect(c.structuredContent.element.length).toBeLessThanOrEqual(300);
    expect(proxy.largest).toBeLessThan(64_000);
    // Top-level await sends evaluate down its fallback: an expression, then statements ending in an object.
    proxy.resetLargest();
    const e = await call('browser_evaluate', { browser_id: id, expression: 'await Promise.resolve("z".repeat(5000000));' });
    expect(e.structuredContent).toMatchObject({ type: 'string', total_chars: 5_000_002, truncated: true });
    expect(proxy.largest).toBeLessThan(64_000);
    proxy.resetLargest();
    const o = await call('browser_evaluate', { browser_id: id, expression: 'await 0; const rows = Array.from({ length: 300000 }, (_, i) => "row" + i); rows' });
    expect(o.structuredContent).toMatchObject({ type: 'array', truncated: true });
    expect(o.structuredContent.result.startsWith('["row0","row1",')).toBe(true);
    expect(proxy.largest).toBeLessThan(64_000);
    const n = await call('browser_evaluate', { browser_id: id, expression: 'await 0; const el = document.querySelector("p"); el' });
    expect(n.structuredContent).toMatchObject({ type: 'object', result: '"<p>"' });
  });

  it('browser_wait_for: a selector that appears later, text that never does (not an error), url_contains, bad args', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    await call('browser_click', { browser_id: id, selector: '#later' });
    const w = await call('browser_wait_for', { browser_id: id, selector: '#late', timeout_ms: 5_000 });
    expect(w.structuredContent.met).toBe(true);
    const never = await call('browser_wait_for', { browser_id: id, text: 'never here', timeout_ms: 600 });
    expect(never.isError).toBeFalsy();
    expect(never.structuredContent.met).toBe(false);
    const hidden = await call('browser_wait_for', { browser_id: id, selector: '#nope', state: 'hidden', timeout_ms: 600 });
    expect(hidden.structuredContent.met).toBe(true);
    await call('browser_click', { browser_id: id, selector: '#to-next' });
    expect((await call('browser_wait_for', { browser_id: id, url_contains: '/next', timeout_ms: 2_000 })).structuredContent.met).toBe(true);
    expect((await call('browser_wait_for', { browser_id: id, timeout_ms: 600 })).isError).toBe(true);
  });

  it('tabs: new, list, switch, close; a target=_blank click reports the tab it opened', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    const first = (await call('browser_tab_list', { browser_id: id })).structuredContent.current_tab;
    const nt = await call('browser_tab_new', { browser_id: id, url: `${site.origin}/next` });
    expect(nt.structuredContent).toMatchObject({ title: 'Next page', http_status: 200, loaded: true });
    const second = nt.structuredContent.tab_id;
    const list = await call('browser_tab_list', { browser_id: id });
    expect(list.structuredContent.current_tab).toBe(second);
    expect(list.structuredContent.tabs.map((t: any) => t.tab_id)).toEqual(expect.arrayContaining([first, second]));
    expect((await call('browser_read_page', { browser_id: id })).structuredContent.title).toBe('Next page');
    const sw = await call('browser_tab_switch', { browser_id: id, tab_id: first });
    expect(sw.structuredContent.title).toBe('Test home');
    const pop = await call('browser_click', { browser_id: id, selector: '#popup' });
    expect(pop.structuredContent.new_tabs.length).toBe(1);
    for (const t of [second, pop.structuredContent.new_tabs[0]]) {
      const c = await call('browser_tab_close', { browser_id: id, tab_id: t });
      expect(c.structuredContent.closed).toBe(t);
    }
    expect((await call('browser_tab_list', { browser_id: id })).structuredContent.tabs.length).toBe(1);
    expect((await call('browser_tab_switch', { browser_id: id, tab_id: 'NOPE' })).isError).toBe(true);
  });

  it('reconnects after the socket is killed: the next call opens a new connection and works', async () => {
    const before = proxy.connects;
    proxy.killAll();
    await Bun.sleep(100);
    const r = await call('browser_read_page', { browser_id: id });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/dropped; reconnected/);
    expect(proxy.connects).toBe(before + 1);
    expect(proxy.openSockets).toBe(1);
  });

  it('a socket killed in the middle of a call: a safe call retries once, an action reports it may not have happened', async () => {
    await call('browser_navigate', { browser_id: id, url: `${site.origin}/` });
    // Kill the socket while a wait is in flight.
    const p = call('browser_wait_for', { browser_id: id, text: 'never here', timeout_ms: 1_500 });
    await Bun.sleep(300);
    proxy.killAll();
    const r = await p;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/dropped mid-call; reconnected and retried once/);
    const q = call('browser_click', { browser_id: id, selector: '#never-appears', timeout_ms: 1_500 });
    await Bun.sleep(300);
    proxy.killAll();
    const c = await q;
    expect(c.isError).toBe(true);
    expect(c.text).toMatch(/may or may not\s+have taken effect/);
  });

  it('an expired URL from create is not used: the pool mints a fresh one', async () => {
    api.st.createUrl = 'expired';
    try {
      const made = await call('browser_create', {});
      const before = api.st.mints;
      const r = await call('browser_navigate', { browser_id: made.structuredContent.id, url: `${site.origin}/next` });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent.title).toBe('Next page');
      expect(api.st.mints).toBe(before + 1);
      await call('browser_delete', { browser_id: made.structuredContent.id });
    } finally { api.st.createUrl = 'ok'; }
  });

  it('an invalid URL every time: a clear error, quickly, with no URL or token in it', async () => {
    const made = await call('browser_create', {});
    const bid = made.structuredContent.id;
    pool.forget(new Platinum({ token: TOKEN, apiUrl: 'http://mock' }), bid);   // drop the good create URL
    api.st.mintMode = 'bad';
    try {
      const t0 = Date.now();
      const r = await call('browser_read_page', { browser_id: bid });
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/Could not open a CDP connection to browser brw_e2e\d+ \(status running\)/);
    } finally { api.st.mintMode = 'ok'; }
    await call('browser_delete', { browser_id: bid });
  });

  it('503 browser_not_ready on the mint says to wait and retry', async () => {
    const made = await call('browser_create', {});
    const bid = made.structuredContent.id;
    pool.forget(new Platinum({ token: TOKEN, apiUrl: 'http://mock' }), bid);
    api.st.mintMode = 'not_ready';
    try {
      const r = await call('browser_screenshot', { browser_id: bid });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/not ready to take a connection yet \(503\)/);
    } finally { api.st.mintMode = 'ok'; }
    await call('browser_delete', { browser_id: bid });
  });

  it('pause closes the connection; a page tool then wakes the paused browser by connecting', async () => {
    const p = await call('browser_pause', { browser_id: id });
    expect(p.structuredContent.status).toBe('paused');
    expect(proxy.openSockets).toBe(0);
    const again = await call('browser_pause', { browser_id: id });
    expect(again.text).toMatch(/already paused/);
    const r = await call('browser_tab_list', { browser_id: id });
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/was paused; connecting woke it/);
    expect(api.st.browsers.get(id).status).toBe('running');
  });

  it('pause then resume: resume hands over a fresh URL that the next call uses', async () => {
    await call('browser_pause', { browser_id: id });
    const r = await call('browser_resume', { browser_id: id });
    expect(r.structuredContent.status).toBe('running');
    const before = api.st.mints;
    expect((await call('browser_read_page', { browser_id: id })).isError).toBeFalsy();
    expect(api.st.mints).toBe(before);
    expect((await call('browser_resume', { browser_id: id })).text).toMatch(/already running/);
  });

  it('connections are per caller: another API key gets its own connection and its own current tab', async () => {
    const other = await connectServer(new Platinum({ token: 'FAKE-e2e-key-2', apiUrl: 'http://mock', fetch: mock.fetch, retries: 0 }),
      { permissions: ALL_PERMISSIONS, browserPool: pool });
    try {
      const mineBefore = await call('browser_read_page', { browser_id: id });
      const sizeBefore = pool.size;
      const opened = await callTool(other.client, 'browser_tab_new', { browser_id: id, url: `${site.origin}/next` });
      expect(opened.isError).toBeFalsy();
      expect(pool.size).toBe(sizeBefore + 1);
      // The first caller's current tab did not move.
      const mine = await call('browser_read_page', { browser_id: id });
      expect(mine.structuredContent.tab_id).toBe(mineBefore.structuredContent.tab_id);
      expect(opened.structuredContent.tab_id).not.toBe(mineBefore.structuredContent.tab_id);
      await callTool(other.client, 'browser_tab_close', { browser_id: id });
    } finally { await other.close(); }
  });

  it('browser_list / browser_get show the browser; browser_delete is idempotent', async () => {
    const l = await call('browser_list', {});
    expect(l.structuredContent.browsers.map((b: any) => b.id)).toContain(id);
    expect((await call('browser_get', { browser_id: id })).structuredContent.status).toBe('running');
    const d = await call('browser_delete', { browser_id: id });
    expect(d.structuredContent.deleted).toBe(true);
    const d2 = await call('browser_delete', { browser_id: id });
    expect(d2.structuredContent.deleted).toBe(true);
    expect(d2.text).toMatch(/already deleted/);
    const gone = await call('browser_read_page', { browser_id: id });
    expect(gone.isError).toBe(true);
    expect(gone.text).toMatch(/is deleted/);
  });
});

// Kept beside the e2e suite so one file shows the whole off contract.
describe('browsers switched off', () => {
  it('every browser tool answers with one clear message', async () => {
    const off = routeMock([
      { method: 'GET', path: /^\/v1\/browsers/, respond: () => ({ status: 404, json: { error: 'not found', code: 'not_found' } }) },
      { method: 'POST', path: /^\/v1\/browsers/, respond: () => ({ status: 404, json: { error: 'not found', code: 'not_found' } }) },
      { method: 'DELETE', path: /^\/v1\/browsers/, respond: () => ({ status: 404, json: { error: 'not found', code: 'not_found' } }) },
    ]);
    const c = await connectServer(new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: off.fetch, retries: 0 }),
      { permissions: ALL_PERMISSIONS, browserPool: new BrowserPool() });
    try {
      for (const [tool, args] of [
        ['browser_list', {}], ['browser_create', {}], ['browser_get', { browser_id: 'brw_x' }],
        ['browser_navigate', { browser_id: 'brw_x', url: 'https://example.com' }], ['browser_delete', { browser_id: 'brw_x' }],
      ] as const) {
        const r = await callTool(c.client, tool, args);
        expect(r.isError, tool).toBe(true);
        expect(r.text, tool).toContain(BROWSERS_OFF);
      }
    } finally { await c.close(); }
  });
});
