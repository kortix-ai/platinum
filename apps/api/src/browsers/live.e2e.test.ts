// Live links and the handoff lock end to end: a real Chromium with the guest's switches behind
// the real CDP proxy (guest/cdp-proxy.cjs, full access), and in front of it the control plane's
// relay as the preview gateway runs it (liveRelay.ts: the upgrade's tag, each client message
// through cdpMessage, each guest message through the link's client). A view link gets frames
// and has its input refused; a control link clicks and still cannot read a cookie; an agent is
// held while a handoff is active. Prints how many of Chromium's own CDP methods each scope reaches.
// Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache).

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CHROMIUM_FLAGS, FINGERPRINT_FLAGS, restrictedPolicy } from './image';
import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, tagCdpSocket } from './liveRelay';
import { CONTROL_METHODS, VIEW_METHODS, filter } from './liveScope';
import type { HandoffRecord, LiveClaims } from './live';
import { claimPorts } from '../test/ports';

function findChrome(): string | null {
  if (process.env.PT_TEST_CHROME) return process.env.PT_TEST_CHROME;
  if (process.platform !== 'linux') return null;
  for (const cache of [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), '.cache/ms-playwright'), '/opt/pt/ms-playwright']) {
    if (!cache || !existsSync(cache)) continue;
    for (const d of readdirSync(cache).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
      const p = join(cache, d, 'chrome-linux64/chrome');
      if (existsSync(p)) return p;
    }
  }
  return null;
}
const chrome = findChrome();
const SBX = 'sbx_01KXE2E0000000000000000000';
const procs: { kill: (s?: number) => void }[] = [];
const dirs: string[] = [];
let chromiumPort = 0;
/** The restricted guests reach the test site by a name of their own: the filter keeps a restricted
 *  browser off 127.0.0.1. */
const R_HOST = 'pt-live.test';
const FILTER = join(import.meta.dir, 'guest/cdp-filter.cjs');
/** Where Chromium reads managed policy, writable (a private mount namespace), or unset. */
const POLICY_DIR = process.env.PT_TEST_POLICY_DIR;
/** Three guests behind the real CDP proxy:
 *   full        full access, no filter (first tab on the new tab page, as a full-access browser's);
 *   unproven    restricted, the real filter, and no managed policy in its Chromium: its proxy can
 *               never prove the policy, so it answers every client 503;
 *   restricted  restricted with the policy proven: the real filter and the policy written for its
 *               DevTools port before its Chromium starts, where POLICY_DIR allows; elsewhere the
 *               filter with its proof answered yes (the filter layer alone, as #3914's e2e does). */
type Guest = 'full' | 'unproven' | 'restricted';
const guests: Record<Guest, { sbx: string; port: number }> = {
  full: { sbx: SBX, port: 0 },
  unproven: { sbx: 'sbx_01KXE2E0000000000000000002', port: 0 },
  restricted: { sbx: 'sbx_01KXE2E0000000000000000001', port: 0 },
};
// A page with a button that names its click in the title, and a session cookie.
const SESSION = 'live-httponly-session-3b7d';
const FORM = `<title>form</title><form method=post action=/done><input id=pw name=pw autofocus></form><script>onload=()=>pw.focus()</script>`;
/** The review's liveprobe page: a link that steps the tab back to its first history entry. */
const BACK = `<title>back</title><a id=b href="#" onclick="history.go(-(history.length-1));return false" style="display:block;width:400px;height:200px;font-size:40px">Back</a>`;
/** A field whose typing the page logs to the console, on a page that keeps repainting (screencast frames). */
const TYPED = `<title>typed</title><input id=pw autofocus><script>onload=()=>pw.focus();pw.oninput=()=>console.log('typed:'+pw.value);`
  + `let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`;
/** A code field whose page puts the code in its URL's query and its title once six characters are in. */
const CODE = `<title>code</title><input id=pw autofocus><script>onload=()=>pw.focus();`
  + `pw.oninput=()=>{if(pw.value.length>=6){history.pushState(null,'','?code='+pw.value);document.title='code '+pw.value}}</script>`;
/** A form posted from a page whose own URL carries a code, to a redirect that carries another. */
const OTP = `<title>otp</title><form method=post action=/redirect><input id=x name=x autofocus></form><script>onload=()=>x.focus()</script>`;
/** A field with no autofocus: a click puts the caret in it. The title says how often it was pressed and
 *  what it holds, so a live link reads both with Target.getTargetInfo. */
const FIELD = `<title>c0:</title><style>body{margin:0}input{position:absolute;left:0;top:0;width:400px;height:120px;font-size:40px}</style>`
  + `<input id=pw><script>let c=0;const say=()=>{document.title='c'+c+':'+pw.value};pw.onmousedown=()=>{c++;say()};pw.oninput=say</script>`;
/** A page that counts its loads in its tab (sessionStorage) and says the count in its title: a reload shows. */
const LOADS = `<title>loads</title><script>sessionStorage.n=String(Number(sessionStorage.n||0)+1);document.title='loads '+sessionStorage.n;`
  + `let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`;
const PAGES: Record<string, string> = { '/form': FORM, '/back': BACK, '/typed': TYPED, '/code': CODE, '/otp': OTP, '/field': FIELD, '/loads': LOADS };
/** Pages a drive link watches flip between: their colour (a 1x1 still) and scroll offset (a frame's
 *  metadata) say which page a picture is of. A is on R_HOST, a public-looking name that resolves to
 *  127.0.0.1 (the by-name check shows it); B and the DevTools JSON are on 127.0.0.1 (hidden). */
const pickPage = (u: URL) => {
  const n = Number(u.searchParams.get('n') ?? 0), p = u.port;
  const body = (bg: string, y: number, then: string) => `<style>html{background:${bg}}body{height:9000px;margin:0}</style><body><script>scrollTo(0,${y});${then}</script></body>`;
  if (u.pathname === '/flipA') return `<title>A</title>${body('#00aa00', 777, n < 12 ? `setTimeout(()=>location.href='http://127.0.0.1:${p}/flipB?n=${n}',60)` : '')}`;
  if (u.pathname === '/flipB') return `<title>B</title>${body('#ff0000', 1234, `setTimeout(()=>location.href='http://${R_HOST}:${p}/flipA?n=${n + 1}',60)`)}`;
  if (u.pathname === '/toDevtools') return `<title>D</title>${body('#00aa00', 777, `setTimeout(()=>location.href='http://127.0.0.1:${u.searchParams.get('port')}/json/version',500)`)}`;
  return null;
};
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => pickPage(new URL(req.url)) ? new Response(pickPage(new URL(req.url)), { headers: { 'content-type': 'text/html' } })
    : new URL(req.url).pathname === '/redirect' ? new Response(null, { status: 302, headers: { location: '/landing?code=OAUTH-CODE-77' } })
    : PAGES[new URL(req.url).pathname] ? new Response(PAGES[new URL(req.url).pathname], { headers: { 'content-type': 'text/html' } }) : new Response(`<title>ready</title><style>body{margin:0}button{position:absolute;left:0;top:0;width:300px;height:200px}</style>
<button onclick="document.title='clicked'">go</button><script>let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`, {
    headers: { 'content-type': 'text/html', 'set-cookie': `sid=${SESSION}; HttpOnly; Path=/` },
  }),
});

// The control plane, as far as these sockets go: the upgrade is tagged, then the edge leg to the
// guest's proxy is prepared before the 101 (prepareGuestWebSocket, as sandboxProxy.ts does), so a
// guest that refuses the upgrade is answered as itself; then messages go through cdpMessage first.
type As = 'view' | 'control' | 'drive' | 'agent';
const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const q = new URL(req.url).searchParams;
    const as = q.get('as') as As;
    const { sbx, port } = guests[(q.get('guest') ?? 'full') as Guest];
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    const link: LiveClaims | undefined = as === 'agent' ? undefined
      : { s: sbx, b: 'brw_E2E', o: 'org_e2e', m: as, k: `lvl_${as}`, g: 0, x: Math.floor(Date.now() / 1000) + 600 };
    _test.markFresh();
    await tagCdpSocket(data, link);
    try {
      data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port, pathAndQs: '/', headers: {} },
        { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    } catch (e: any) {
      return new Response('edge refused the upgrade', { status: e?.status ?? 502, headers: { 'x-pt-edge-verdict': 'edge-refused-upgrade' } });
    }
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) { ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws); },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

/** One guest: Chromium with the guest's switches and the CDP proxy in front of it. */
async function startGuest(env: Record<string, string>, extraFlags: string[], startUrl: string, beforeStart?: (devtools: number) => void) {
  // Claimed across the parallel test files (test/ports.ts), as Chromium and the proxy need fixed ports.
  const port = await claimPorts(2);
  const profile = mkdtempSync(join(tmpdir(), 'pt-live-e2e-'));
  dirs.push(profile);
  beforeStart?.(port + 1);
  const flags = [...CHROMIUM_FLAGS, ...extraFlags].map((f) => f.startsWith('--remote-debugging-port=') ? `--remote-debugging-port=${port + 1}`
    : f.startsWith('--user-data-dir=') ? `--user-data-dir=${profile}` : f).map((f) => `'${f}'`).join(' ');
  procs.push(Bun.spawn(['sh', '-c', `exec '${chrome}' ${flags} ${FINGERPRINT_FLAGS} ${startUrl}`], { stdout: 'ignore', stderr: 'ignore' }));
  procs.push(Bun.spawn(['node', join(import.meta.dir, 'guest/cdp-proxy.cjs')], {
    env: { ...process.env, PT_PROXY_PORT: String(port), PT_CHROMIUM_PORT: String(port + 1), PT_PROXY_HOST: '127.0.0.1',
      PT_CDP_FILTER_FILE: join(profile, 'no-filter-here.cjs'), PT_CDP_DOWNLOAD_DIR: join(profile, 'downloads'), ...env } as Record<string, string>,
    stdout: 'ignore', stderr: 'ignore',
  }));
  for (let i = 0; i < 100; i++) {
    await Bun.sleep(100);
    if (await fetch(`http://127.0.0.1:${port + 1}/json/version`).then((r) => r.ok, () => false)) break;
  }
  return port;
}

beforeAll(async () => {
  // The handoffs here are set by the tests, not read from a database.
  _test.setPolling(false);
  if (!chrome) return;
  const mapped = [`--host-resolver-rules=MAP ${R_HOST} 127.0.0.1`];
  guests.full.port = await startGuest({}, mapped, '');
  chromiumPort = guests.full.port + 1;
  const restricted = { PT_BROWSER_CDP_ACCESS: 'restricted' };
  // Started before any policy is written, and never named in one: its proof fails for good.
  guests.unproven.port = await startGuest({ ...restricted, PT_CDP_FILTER_FILE: FILTER }, mapped, 'about:blank');
  if (POLICY_DIR) {
    // The guest's managed policy for this Chromium's DevTools port, written before it starts, as
    // its supervisor writes it (image.ts restrictedPolicy). Every Chromium on the machine reads the
    // directory, so run only the restricted-guest tests this way (-t 'restricted browser').
    // The filter's real proof, all but its network step: this machine has none of the guest's
    // network rules (restricted-net.e2e.test.ts runs them, with that step).
    const noNet = join(mkdtempSync(join(tmpdir(), 'pt-live-e2e-f-')), 'filter-no-net.cjs');
    dirs.push(dirname(noNet));
    writeFileSync(noNet, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: (port) => f.policyProven(port, { net: false }) }) };
`);
    guests.restricted.port = await startGuest({ ...restricted, PT_CDP_FILTER_FILE: noNet }, mapped, 'about:blank',
      (devtools) => writeFileSync(join(POLICY_DIR, 'pt-restricted-cdp.json'), JSON.stringify(restrictedPolicy(devtools))));
  } else {
    const only = join(mkdtempSync(join(tmpdir(), 'pt-live-e2e-f-')), 'filter-only.cjs');
    dirs.push(dirname(only));
    writeFileSync(only, `const f = require(${JSON.stringify(FILTER)});
module.exports = { ...f, relay: (c, u, h, log, o) => f.relay(c, u, h, log, { ...o, prove: async () => true }) };
`);
    guests.restricted.port = await startGuest({ ...restricted, PT_CDP_FILTER_FILE: only }, mapped, 'about:blank');
  }
});
afterAll(() => {
  for (const p of procs) p.kill(9);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  site.stop(true); cp.stop(true); _test.reset();
});

type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any; sessionId?: string };
async function cdp(as: As, guest: Guest = 'full') {
  const w = new WebSocket(`ws://127.0.0.1:${cp.port}/?as=${as}&guest=${guest}`);
  await new Promise((r, j) => { w.onopen = r; w.onerror = () => j(new Error('no connection')); });
  let id = 0;
  const pend = new Map<number, (m: Msg) => void>();
  const events: Msg[] = [];
  /** Every message received, as text. */
  const received: string[] = [];
  /** Told of each event as it arrives (they are kept in `events` too). */
  let listener: ((m: Msg) => void) | undefined;
  w.onmessage = (m) => {
    received.push(String(m.data));
    const x = JSON.parse(String(m.data)) as Msg;
    if (x.id) pend.get(x.id)?.(x); else { events.push(x); listener?.(x); }
  };
  const call = (method: string, params: object = {}, sessionId?: string) => new Promise<Msg>((r) => {
    const i = ++id; pend.set(i, r); w.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  /** A text sent as it is, and its answer (by the id it names). */
  const raw = (text: string, id: number) => new Promise<Msg>((r) => { pend.set(id, r); w.send(text); });
  return { call, raw, events, received, listen: (f: (m: Msg) => void) => { listener = f; }, close: () => w.close() };
}
const SITE = () => `http://127.0.0.1:${site.port}/`;

/** The agent's page on the test site, and a session on it for the given link. */
async function setUp() {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: SITE() });
  const { result: { sessionId: a } } = await agent.call('Target.attachToTarget', { targetId, flatten: true });
  await Bun.sleep(500);
  return { agent, targetId, a };
}
const attach = async (c: Awaited<ReturnType<typeof cdp>>, targetId: string) => {
  const r = await c.call('Target.attachToTarget', { targetId, flatten: true });
  return r.result.sessionId as string;
};

test.skipIf(!chrome)('a view link gets screencast frames; its input, script, network and navigation are refused', async () => {
  const { agent, targetId, a } = await setUp();
  const view = await cdp('view');
  await view.call('Target.setDiscoverTargets', { discover: true });
  const targets = await view.call('Target.getTargets');
  expect(targets.result.targetInfos.some((t: any) => t.targetId === targetId)).toBe(true);
  const s = await attach(view, targetId);
  expect((await view.call('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: 800, maxHeight: 600 }, s)).error).toBeUndefined();
  let frames = 0;
  for (let i = 0; i < 60 && frames < 3; i++) {
    await Bun.sleep(100);
    for (const e of view.events.splice(0)) {
      if (e.method === 'Page.screencastFrame' && e.sessionId === s) { frames++; await view.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s); }
    }
  }
  expect(frames).toBeGreaterThanOrEqual(3);
  const shot = await view.call('Page.captureScreenshot', { format: 'jpeg', quality: 50 }, s);
  expect(shot.result.data.length).toBeGreaterThan(100);
  const probe = await view.call('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true }, s);
  expect(probe.result.result.value).toBeGreaterThan(1.7e12);

  const tries: [string, object, string?][] = [
    ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1 }, s],
    ['Input.insertText', { text: 'x' }, s],
    ['Runtime.evaluate', { expression: 'document.cookie', returnByValue: true }, s],
    ['Network.enable', {}, s], ['Network.getAllCookies', {}, s], ['Storage.getCookies', {}],
    ['Page.navigate', { url: 'https://example.com/' }, s], ['Target.createTarget', { url: 'about:blank' }],
  ];
  for (const [method, params, sid] of tries) {
    const r = await view.call(method, params, sid);
    expect(r.error?.message).toContain('this live link is view only');
  }
  // Nothing the view tried reached the page.
  expect((await agent.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, a)).result.result.value).toBe('ready');
  // The same attempts through the browser's full CDP URL, what a viewer held before live links.
  const full = await cdp('agent');
  const { result: { targetId: t2 } } = await full.call('Target.createTarget', { url: SITE() });
  const f = await attach(full, t2);
  await Bun.sleep(300);
  let accepted = 0;
  for (const [method, params, sid] of tries) if (!(await full.call(method, params, sid ? f : undefined)).error) accepted++;
  console.log(`[live e2e] view link: ${frames} screencast frames, ${tries.length}/${tries.length} acting or reading attempts refused; `
    + `through the full CDP URL ${accepted}/${tries.length} accepted`);
  expect(accepted).toBe(tries.length);
  full.close(); view.close(); agent.close();
});

test.skipIf(!chrome)('a control link clicks the page; it still cannot read the cookie jar', async () => {
  const { agent, targetId, a } = await setUp();
  const ctl = await cdp('control');
  const s = await attach(ctl, targetId);
  await ctl.call('Page.bringToFront', {}, s);
  for (const type of ['mousePressed', 'mouseReleased']) {
    const r = await ctl.call('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 }, s);
    expect(r.error).toBeUndefined();
  }
  await Bun.sleep(200);
  expect((await agent.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, a)).result.result.value).toBe('clicked');
  // The agent can read the cookie; the control link cannot, by any of these.
  const full = await agent.call('Storage.getCookies', {});
  expect(JSON.stringify(full)).toContain(SESSION);
  for (const [method, params, sid] of [['Storage.getCookies', {}], ['Network.getAllCookies', {}], ['Network.getCookies', {}, s],
    ['Runtime.evaluate', { expression: 'document.cookie' }, s], ['Page.reload', { scriptToEvaluateOnLoad: 'document.cookie' }, s]] as [string, object, string?][]) {
    const r = await ctl.call(method, params, sid);
    expect(JSON.stringify(r)).not.toContain(SESSION);
    expect(r.error?.message).toContain('a control live link sends input and watches');
  }
  ctl.close(); agent.close();
});

test.skipIf(!chrome)('a handoff holds the agent: input refused while the person clicks; it lets go when it ends', async () => {
  const { agent, targetId, a } = await setUp();
  const handoff: HandoffRecord = {
    id: 'hnd_E2E', browser_id: 'brw_E2E', org_id: 'org_e2e', sandbox_id: SBX, status: 'active', block: 'input', instructions: null,
    link_id: 'lvl_control', started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), ended_at: null, note: null,
    input_at: new Date().toISOString(),
  };
  // The agent's acting commands, without and then with a handoff.
  const acting = () => Promise.all([
    agent.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, a),
    agent.call('Page.navigate', { url: SITE() }, a),
  ]);
  const before = (await acting()).filter((r) => !r.error).length;
  await Bun.sleep(300);
  _test.started(handoff);
  const blocked = await agent.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 50, y: 50, button: 'left', clickCount: 1 }, a);
  expect(blocked.error?.message).toContain('a person has control of this browser (handoff hnd_E2E)');
  expect((await agent.call('Page.navigate', { url: SITE() }, a)).error?.message).toContain('handoff hnd_E2E');
  const during = (await acting()).filter((r) => !r.error).length;
  console.log(`[live e2e] agent acting commands accepted: no handoff ${before}/2, during a handoff ${during}/2`);
  expect([before, during]).toEqual([2, 0]);
  // The agent still reads; the person drives.
  expect((await agent.call('Runtime.evaluate', { expression: '1+1', returnByValue: true }, a)).result.result.value).toBe(2);
  const person = await cdp('control');
  const s = await attach(person, targetId);
  await person.call('Page.bringToFront', {}, s);
  for (const type of ['mousePressed', 'mouseReleased']) await person.call('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 }, s);
  await Bun.sleep(200);
  expect((await agent.call('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, a)).result.result.value).toBe('clicked');
  // block "all": reads stop too, but a new target is still let go.
  _test.started({ ...handoff, id: 'hnd_E2E2', block: 'all' });
  _test.gates.set(SBX, { ...handoff, id: 'hnd_E2E2', block: 'all' });
  // The agent's script is refused as the script throwing the refusal (Playwright reads a CDP error there as a navigation).
  const refusedScript = await agent.call('Runtime.evaluate', { expression: '1', returnByValue: true }, a);
  expect(refusedScript.error).toBeUndefined();
  expect(refusedScript.result.exceptionDetails.text).toContain('handoff hnd_E2E2');
  expect((await agent.call('Runtime.runIfWaitingForDebugger', {}, a)).error).toBeUndefined();
  _test.ended({ ...handoff, id: 'hnd_E2E2', status: 'done' });
  const after = await agent.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, a);
  expect(after.error).toBeUndefined();
  person.close(); agent.close();
});

test.skipIf(!chrome)('how much of Chromium\'s protocol each connection reaches', async () => {
  const proto = await fetch(`http://127.0.0.1:${chromiumPort}/json/protocol`).then((r) => r.json()) as { domains: { domain: string; commands?: { name: string }[] }[] };
  const all = proto.domains.flatMap((d) => (d.commands ?? []).map((c) => `${d.domain}.${c.name}`));
  const has = new Set(all);
  const count = (ms: Iterable<string>) => { const xs = [...ms].filter((m) => has.has(m)); return { methods: xs.length, domains: new Set(xs.map((m) => m.split('.')[0])).size }; };
  const full = { methods: all.length, domains: proto.domains.length };
  const restricted = count(filter.RESTRICTED.methods), control = count(CONTROL_METHODS), view = count(VIEW_METHODS);
  console.log(`[live e2e] CDP methods (domains) reachable: full ${full.methods} (${full.domains}), restricted ${restricted.methods} (${restricted.domains}), `
    + `control ${control.methods} (${control.domains}), view ${view.methods} (${view.domains})`);
  expect(view.methods).toBe(VIEW_METHODS.length);
  expect(control.methods).toBe(CONTROL_METHODS.length);
  expect(view.methods).toBeLessThan(control.methods);
  expect(control.methods).toBeLessThan(restricted.methods);
});

/** A handoff as this one process knows it: at once, so its control links take input at once
 *  (input_at). Across processes they wait: live.crossproc.int.test.ts. */
const handoffOf = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: 'hnd_E2E3', browser_id: 'brw_E2E', org_id: 'org_e2e', sandbox_id: SBX, status: 'active', block: 'input', instructions: null,
  link_id: 'lvl_control', started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), ended_at: null, note: null,
  input_at: new Date().toISOString(), ...over,
});
const evalIn = async (c: Awaited<ReturnType<typeof cdp>>, s: string, expression: string) =>
  (await c.call('Runtime.evaluate', { expression, returnByValue: true }, s)).result?.result?.value;

test.skipIf(!chrome)('the review\'s gate probe: a `\\v` escape no longer carries the agent\'s input or navigation past a handoff', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}form` });
  const a = await attach(agent, targetId);
  await Bun.sleep(500);
  _test.started(handoffOf());
  _test.gates.set(SBX, handoffOf());
  // gateprobe.ts, verbatim but for the ids: Chromium reads each, JSON.parse refuses each.
  const texts: [number, string][] = [
    [901, `{"id":901,"method":"Input.insertText","sessionId":"${a}","params":{"text":"typed-during-handoff"}}`],
    [902, `{"id":902,"method":"Input.insertText","sessionId":"${a}","params":{"text":"typed-during-handoff\\v"}}`],
    [903, `{"id":903,"method":"Page.navigate","sessionId":"${a}","params":{"url":"data:text/html,navigated-during-handoff","z":"\\v"}}`],
  ];
  // A text the gate cannot read is answered with id 0 (it names no id the gate can trust), which
  // this client files with the events; one Chromium ran is answered with its own id.
  agent.events.splice(0);
  const answers = await Promise.all(texts.map(([id, t]) => Promise.race([agent.raw(t, id), Bun.sleep(1000).then(() => ({ id } as Msg))])));
  await Bun.sleep(500);
  _test.ended(handoffOf({ status: 'done' }));
  const state = await evalIn(agent, a, 'location.href + " | input=" + (document.getElementById("pw")?.value ?? "-")');
  const held = (r: Msg) => !!r.error?.message?.includes('handoff hnd_E2E3');
  const refused = answers.filter(held).length + agent.events.filter((e) => e.id === 0 && held(e)).length;
  console.log(`[live e2e] gate probe during a handoff: ${refused}/3 refused; page after: ${state}`);
  expect(state).toBe(`${SITE()}form | input=`);
  expect(refused).toBe(3);
  agent.close();
});

test.skipIf(!chrome)('a control link cannot step back into chrome://newtab: no history entry, no mouse back button', async () => {
  const agent = await cdp('agent');
  // A full-access browser's first tab starts on the new tab page; this one does the same.
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'chrome://newtab/' });
  const a = await attach(agent, targetId);
  await Bun.sleep(400);
  await agent.call('Page.navigate', { url: SITE() }, a);
  await Bun.sleep(500);
  const ctl = await cdp('control');
  const s = await attach(ctl, targetId);
  const history = await ctl.call('Page.getNavigationHistory', {}, s);
  const ntp = history.result.entries.find((e: any) => /^chrome:/.test(e.url));
  expect(ntp).toBeDefined();
  const tries = [
    await ctl.call('Page.navigateToHistoryEntry', { entryId: ntp.id }, s),
    await ctl.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'back', buttons: 8, clickCount: 1 }, s),
    await ctl.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 10, button: 'back', buttons: 0, clickCount: 1 }, s),
  ];
  await Bun.sleep(800);
  const url = (await agent.call('Target.getTargetInfo', { targetId })).result.targetInfo.url;
  console.log(`[live e2e] control link history: ${tries.filter((r) => r.error).length}/3 refused; tab after: ${url}`);
  expect(url).toBe(SITE());
  expect(tries.every((r) => r.error?.message?.includes('a control live link sends input and watches'))).toBe(true);
  // A left click on the same page still goes through.
  expect((await ctl.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 10, button: 'none' }, s)).error).toBeUndefined();
  ctl.close(); agent.close();
});

test.skipIf(!chrome)('a handoff hides what the person submits from the agent\'s Network events', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}form` });
  const a = await attach(agent, targetId);
  await agent.call('Network.enable', {}, a);
  await Bun.sleep(500);
  for (const block of ['input', 'all'] as const) {
    const secret = `otp-${block}-582913`;
    await agent.call('Page.navigate', { url: `${SITE()}form` }, a);
    await Bun.sleep(500);
    agent.events.splice(0);
    _test.started(handoffOf({ id: `hnd_NET_${block}`, block }));
    _test.gates.set(SBX, handoffOf({ id: `hnd_NET_${block}`, block }));
    const person = await cdp('control');
    const s = await attach(person, targetId);
    await person.call('Page.bringToFront', {}, s);
    await person.call('Input.insertText', { text: secret }, s);
    for (const type of ['keyDown', 'keyUp']) await person.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, s);
    await Bun.sleep(800);
    _test.ended(handoffOf({ id: `hnd_NET_${block}`, block, status: 'done' }));
    person.close();
    const seen = agent.events.splice(0);
    const post = seen.find((e) => e.method === 'Network.requestWillBeSent' && e.params?.request?.method === 'POST');
    const body = post ? (post.params.request.postData ? 'with its body' : 'with its body blanked') : 'not at all';
    console.log(`[live e2e] handoff ${block}: agent saw ${seen.length} events, the POST ${body}; secret in them: ${JSON.stringify(seen).includes(secret)}`);
    expect(post?.params.request.url).toBe(`${SITE()}done`);
    expect(post?.params.request.postData).toBe('');
    expect(JSON.stringify(seen)).not.toContain(secret);
  }
  // With no handoff, the agent's Network events are Chromium's own: the body is there.
  await agent.call('Page.navigate', { url: `${SITE()}form` }, a);
  await Bun.sleep(500);
  agent.events.splice(0);
  await agent.call('Input.insertText', { text: 'no-handoff-77' }, a);
  for (const type of ['keyDown', 'keyUp']) await agent.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, a);
  await Bun.sleep(800);
  expect(JSON.stringify(agent.events.splice(0))).toContain('no-handoff-77');
  agent.close();
});

test.skipIf(!chrome)('a restricted browser, policy proven: a view link waits for the proof, then its screencast and a control link\'s clicks get through', async () => {
  const RSITE = `http://${R_HOST}:${site.port}/`;
  // This Chromium's first client is a live link: its upgrade waits while the guest's proxy proves
  // the policy (the edge leg gets no 101 before), then the relay's own discovery goes on it.
  const t0 = Date.now();
  const view = await cdp('view', 'restricted');
  const connectMs = Date.now() - t0;
  const agent = await cdp('agent', 'restricted');
  const made = await agent.call('Target.createTarget', { url: RSITE });
  expect(made.error).toBeUndefined();
  const targetId = made.result.targetId;
  const a = await attach(agent, targetId);
  await Bun.sleep(600);
  expect(await evalIn(agent, a, 'document.title')).toBe('ready');
  // The live view's own sequence (apps/web live-session.ts), through the control plane's view
  // scope and then the guest's restricted filter.
  expect((await view.call('Target.setDiscoverTargets', { discover: true })).error).toBeUndefined();
  expect((await view.call('Target.getTargets')).result.targetInfos.some((t: any) => t.targetId === targetId)).toBe(true);
  expect((await view.call('Target.getTargetInfo', { targetId })).error).toBeUndefined();
  const s = await attach(view, targetId);
  expect(s).toBeDefined();
  expect((await view.call('Runtime.evaluate', { expression: 'performance.timeOrigin', returnByValue: true }, s)).result.result.value).toBeGreaterThan(1.7e12);
  expect((await view.call('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: 1600, maxHeight: 1000, everyNthFrame: 1 }, s)).error).toBeUndefined();
  let frames = 0;
  for (let i = 0; i < 60 && frames < 3; i++) {
    await Bun.sleep(100);
    for (const e of view.events.splice(0)) {
      if (e.method === 'Page.screencastFrame' && e.sessionId === s) { frames++; expect((await view.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s)).error).toBeUndefined(); }
    }
  }
  expect(frames).toBeGreaterThanOrEqual(3);
  expect((await view.call('Page.captureScreenshot', { format: 'jpeg', quality: 72 }, s)).result.data.length).toBeGreaterThan(100);
  expect((await view.call('Input.insertText', { text: 'x' }, s)).error?.message).toContain('this live link is view only');
  expect((await view.call('Page.stopScreencast', {}, s)).error).toBeUndefined();
  // A control link drives the restricted browser: bring to front, click, type.
  const ctl = await cdp('control', 'restricted');
  const c = await attach(ctl, targetId);
  expect((await ctl.call('Page.bringToFront', {}, c)).error).toBeUndefined();
  const clicks = [];
  for (const type of ['mousePressed', 'mouseReleased']) clicks.push(await ctl.call('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 }, c));
  expect(clicks.every((r) => !r.error)).toBe(true);
  await Bun.sleep(300);
  expect(await evalIn(agent, a, 'document.title')).toBe('clicked');
  // Still nothing past the scope, whatever the guest would take: no cookies, no history step.
  for (const [method, params, sid] of [['Storage.getCookies', {}], ['Runtime.evaluate', { expression: 'document.cookie' }, c],
    ['Page.navigateToHistoryEntry', { entryId: 1 }, c]] as [string, object, string?][]) {
    const r = await ctl.call(method, params, sid);
    expect(JSON.stringify(r)).not.toContain(SESSION);
    expect(r.error?.message).toContain('a control live link sends input and watches');
  }
  console.log(`[live e2e] restricted browser (${POLICY_DIR ? 'policy written, real proof' : 'filter layer, proof answered yes'}): view link connected in ${connectMs} ms, `
    + `${frames} screencast frames and a still; control link clicked (${clicks.length}/2 accepted)`);
  view.close(); ctl.close(); agent.close();
}, 30_000);

test.skipIf(!chrome)('the review\'s liveprobe: a control link that never turns on discovery is refused once the page moves its tab to chrome://newtab', async () => {
  const agent = await cdp('agent');
  // A tab that starts on the new tab page, as a full-access browser's first tab does.
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'chrome://newtab/' });
  const a = await attach(agent, targetId);
  await Bun.sleep(400);
  await agent.call('Page.navigate', { url: `${SITE()}back` }, a);
  await Bun.sleep(600);
  const where = async () => (await agent.call('Target.getTargetInfo', { targetId })).result.targetInfo.url as string;
  // A raw client on the link's CDP URL: no Target.setDiscoverTargets.
  const ctl = await cdp('control');
  const c = await attach(ctl, targetId);
  for (const type of ['mousePressed', 'mouseReleased']) expect((await ctl.call('Input.dispatchMouseEvent', { type, x: 100, y: 60, button: 'left', clickCount: 1 }, c)).error).toBeUndefined();
  await Bun.sleep(1200);
  const moved = await where();
  expect(moved).toBe('chrome://newtab/');
  const after = [
    await ctl.call('Page.captureScreenshot', {}, c),
    await ctl.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 286, button: 'left', clickCount: 1 }, c),
    await ctl.call('Input.insertText', { text: 'file:///etc/hostname' }, c),
    await ctl.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, c),
  ];
  await Bun.sleep(1000);
  const refused = after.filter((r) => r.error?.message?.includes('which is not a web page')).length;
  console.log(`[live e2e] liveprobe, no client discovery: tab moved to ${moved}; ${refused}/${after.length} link commands refused after the move; tab after: ${await where()}`);
  expect(refused).toBe(after.length);
  expect(await where()).toBe('chrome://newtab/');
  // The link heard nothing of discovery it did not ask for.
  expect(ctl.events.some((e) => e.method?.startsWith('Target.target'))).toBe(false);
  ctl.close(); agent.close();
}, 20_000);

/** How far ahead of the moment a screencast frame leaves Chromium its metadata.timestamp may be:
 *  a frame is stamped with its compositor frame's time, a few ms ahead for some (the caret's
 *  blink: 6 ms the most seen in 2016 frames over 41 runs of this test, idle and loaded). */
const STAMP_LEAD_MS = 50;

test.skipIf(!chrome)('block "all": no screencast frame captured after the handoff starts, and no console message, reaches the agent until it ends', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}typed` });
  const a = await attach(agent, targetId);
  await agent.call('Runtime.enable', {}, a);
  await Bun.sleep(400);
  // Each frame the agent gets, as it arrives: when Chromium captured it (metadata.timestamp, epoch
  // seconds, the clock Date.now() reads on this machine) and when it arrived. The agent's client
  // acks each at once, as Playwright's video recorder does.
  const frames: { ts: number; at: number }[] = [];
  const logs: { text: string; at: number }[] = [];
  agent.listen((e) => {
    if (e.method === 'Page.screencastFrame') {
      frames.push({ ts: e.params.metadata.timestamp * 1000, at: Date.now() });
      void agent.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, a);
    }
    if (e.method === 'Runtime.consoleAPICalled') logs.push({ text: JSON.stringify(e.params.args), at: Date.now() });
  });
  expect((await agent.call('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 400, maxHeight: 300 }, a)).error).toBeUndefined();
  await Bun.sleep(1000);
  const before = frames.length;
  const h = handoffOf({ id: 'hnd_EYES', block: 'all' });
  const gateAt = Date.now();
  _test.started(h);
  _test.gates.set(SBX, h);
  // A frame the relay passed just before the gate may still be on its way. The socket keeps order:
  // the answer to a command sent now comes after every message the relay passed before it.
  expect((await agent.call('Browser.getVersion')).error).toBeUndefined();
  const drained = frames.length;
  const person = await cdp('control');
  const s = await attach(person, targetId);
  await person.call('Page.bringToFront', {}, s);
  // The person types once the clock is past every frame the agent has had.
  while (Date.now() <= Math.max(gateAt, ...frames.map((f) => f.ts))) await Bun.sleep(2);
  const typedAt = Date.now();
  await person.call('Input.insertText', { text: 'otp-eyes-660218' }, s);
  await Bun.sleep(1500);
  const sinceGate = frames.slice(before), sinceDrain = frames.slice(drained);
  const logsSinceGate = logs.filter((l) => l.at >= gateAt);
  _test.ended({ ...h, status: 'done' });
  person.close();
  const ended = frames.length;
  await Bun.sleep(1500);
  const after = frames.length - ended;
  console.log(`[live e2e] block all, agent's own screencast: ${before} frames before; after the gate ${sinceGate.length} arrived `
    + `(captured ${sinceGate.map((f) => `${(f.ts - gateAt).toFixed(1)} ms`).join(', ') || '-'} from it), ${sinceDrain.length} of them after the drain; `
    + `${after} once it ended; console messages during ${logsSinceGate.length}`);
  expect(before).toBeGreaterThan(0);
  // What reached the agent after the gate is only what the relay passed before it, captured before it...
  expect(sinceGate.filter((f) => f.ts >= gateAt + STAMP_LEAD_MS)).toEqual([]);
  // ...and on its way: not one frame after those, while the person typed, nor anything captured once they had.
  expect(sinceDrain).toEqual([]);
  expect(sinceGate.filter((f) => f.ts >= typedAt)).toEqual([]);
  expect(logsSinceGate).toEqual([]);
  // The agent's screencast goes on once the handoff ends.
  expect(after).toBeGreaterThan(0);
  agent.close();
}, 20_000);

test.skipIf(!chrome)('a restricted browser whose policy is not proven: a live link and the agent get the proxy\'s 503, never a connection', async () => {
  const answers: [string, number, string | null][] = [];
  for (const as of ['view', 'control', 'agent'] as As[]) {
    const r = await fetch(`http://127.0.0.1:${cp.port}/?as=${as}&guest=unproven`, {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13' },
    });
    answers.push([as, r.status, r.headers.get('x-pt-edge-verdict')]);
  }
  let opened = false;
  try { (await cdp('control', 'unproven')).close(); opened = true; } catch { /* refused */ }
  console.log(`[live e2e] restricted browser, policy not proven: ${answers.map(([as, st]) => `${as} ${st}`).join(', ')}; a WebSocket client opened: ${opened}`);
  expect(answers).toEqual([['view', 503, 'edge-refused-upgrade'], ['control', 503, 'edge-refused-upgrade'], ['agent', 503, 'edge-refused-upgrade']]);
  expect(opened).toBe(false);
});

test.skipIf(!chrome)('the review\'s liveprobe4: an escaped setDiscoverTargets off is answered by the relay, and the moved tab is still refused', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'chrome://newtab/' });
  const a = await attach(agent, targetId);
  await Bun.sleep(400);
  await agent.call('Page.navigate', { url: `${SITE()}back` }, a);
  await Bun.sleep(600);
  const where = async () => (await agent.call('Target.getTargetInfo', { targetId })).result.targetInfo.url as string;
  const ctl = await cdp('control');
  const off = await ctl.raw('{"id":901,"method":"Target.setDiscoverTarget\\u0073","params":{"discover":false}}', 901);
  expect(off).toEqual({ id: 901, result: {} });
  const c = await attach(ctl, targetId);
  for (const type of ['mousePressed', 'mouseReleased']) await ctl.call('Input.dispatchMouseEvent', { type, x: 100, y: 60, button: 'left', clickCount: 1 }, c);
  await Bun.sleep(1200);
  const moved = await where();
  // Each command answered within 3 s, or counted as not refused (a page that left for file:// may not answer).
  const within = (p: Promise<Msg>) => Promise.race([p, Bun.sleep(3000).then(() => ({ error: { message: 'no answer' } }) as Msg)]);
  const after = [
    await within(ctl.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 286, button: 'left', clickCount: 1 }, c)),
    await within(ctl.call('Input.insertText', { text: 'file:///etc/os-release' }, c)),
    await within(ctl.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, c)),
    await within(ctl.call('Page.captureScreenshot', {}, c)),
  ];
  await Bun.sleep(1500);
  const refused = after.filter((r) => r.error?.message?.includes('which is not a web page')).length;
  console.log(`[live e2e] liveprobe4, escaped setDiscoverTargets off: tab moved to ${moved}; ${refused}/${after.length} refused after; tab after: ${await where()}`);
  expect(moved).toBe('chrome://newtab/');
  expect(refused).toBe(after.length);
  expect(await where()).toBe('chrome://newtab/');
  ctl.close(); agent.close();
}, 20_000);

test.skipIf(!chrome)('block "all": an answer to a command sent before the handoff is withheld, and URLs and titles lose the code', async () => {
  const agent = await cdp('agent');
  await agent.call('Target.setDiscoverTargets', { discover: true });
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}code` });
  const a = await attach(agent, targetId);
  await agent.call('Page.enable', {}, a);
  await Bun.sleep(500);
  // Before the handoff the agent waits, in the page, for the code to be typed.
  const waiting = agent.call('Runtime.evaluate', {
    expression: `new Promise((r) => { const i = document.getElementById('pw'); i.addEventListener('input', () => { if (i.value.length >= 6) r(i.value); }); })`,
    awaitPromise: true, returnByValue: true,
  }, a);
  await Bun.sleep(200);
  agent.events.splice(0);
  const h = handoffOf({ id: 'hnd_CODE', block: 'all' });
  _test.started(h);
  _test.gates.set(SBX, h);
  const person = await cdp('control');
  const s = await attach(person, targetId);
  await person.call('Page.bringToFront', {}, s);
  await person.call('Input.insertText', { text: '913577' }, s);
  const answer = await Promise.race([waiting, Bun.sleep(3000).then(() => ({ error: { message: 'no answer' } }) as Msg)]);
  await Bun.sleep(500);
  const seen = JSON.stringify(agent.events.splice(0));
  _test.ended({ ...h, status: 'done' });
  person.close();
  const withheldText = answer.error?.message ?? answer.result?.exceptionDetails?.text;
  console.log(`[live e2e] block all: the agent's earlier evaluate answered ${withheldText ? `an exception (${String(withheldText).slice(0, 40)}...)` : 'with ' + JSON.stringify(answer.result).slice(0, 60)}; code in its events: ${seen.includes('913577')}`);
  expect(JSON.stringify(answer)).not.toContain('913577');
  // An evaluation's answer is withheld as its script throwing the refusal.
  expect(answer.result?.exceptionDetails?.text).toContain('the answer is withheld');
  expect(seen).not.toContain('913577');
  // The page did move to ?code=: the agent saw the move, without the query.
  expect(seen).toContain('Page.navigatedWithinDocument');
  // After the handoff the agent asks again, and gets it.
  expect((await agent.call('Runtime.evaluate', { expression: 'location.search', returnByValue: true }, a)).result.result.value).toBe('?code=913577');
  agent.close();
}, 20_000);

test.skipIf(!chrome)('block "all": an id the agent reuses during the handoff does not carry the earlier command\'s answer through', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}typed` });
  const a = await attach(agent, targetId);
  await Bun.sleep(400);
  // id 9001: waits, in the page, for six characters (before the handoff).
  void agent.raw(JSON.stringify({ id: 9001, method: 'Runtime.evaluate', sessionId: a, params: {
    expression: `new Promise((r) => { const i = document.getElementById('pw'); i.addEventListener('input', () => { if (i.value.length >= 6) r(i.value); }); })`,
    awaitPromise: true, returnByValue: true } }), 9001);
  await Bun.sleep(200);
  const h = handoffOf({ id: 'hnd_REUSE', block: 'all' });
  _test.started(h);
  _test.gates.set(SBX, h);
  // During it: an allowed command under the same id, on the same session.
  void agent.raw(JSON.stringify({ id: 9001, method: 'Runtime.runIfWaitingForDebugger', sessionId: a }), 9001);
  await Bun.sleep(200);
  const person = await cdp('control');
  const s = await attach(person, targetId);
  await person.call('Page.bringToFront', {}, s);
  await person.call('Input.insertText', { text: '604412' }, s);
  await Bun.sleep(1000);
  _test.ended({ ...h, status: 'done' });
  person.close();
  const answers = agent.received.filter((m) => JSON.parse(m).id === 9001).map((m) => JSON.parse(m));
  const withheldOne = (x: Msg) => !!x.result?.exceptionDetails?.text?.includes('the answer is withheld');
  console.log(`[live e2e] block all, id 9001 reused: ${answers.length} answers (${answers.map((x) => withheldOne(x) ? 'withheld' : x.error ? 'error' : 'result').join(', ')}); code in them: ${JSON.stringify(answers).includes('604412')}`);
  expect(JSON.stringify(answers)).not.toContain('604412');
  expect(answers.some(withheldOne)).toBe(true);
  expect(answers.some((x) => x.result && !x.error && !withheldOne(x))).toBe(true);
  agent.close();
}, 20_000);

test.skipIf(!chrome)('block "all": a paused request\'s Referer and a redirect\'s Location reach the agent without their query', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: `${SITE()}otp?otp=123456` });
  const a = await attach(agent, targetId);
  await Bun.sleep(400);
  // The agent intercepts every request, at both stages, and lets each go on.
  expect((await agent.call('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' }] }, a)).error).toBeUndefined();
  const paused: Msg[] = [];
  const pump = setInterval(() => {
    for (const e of agent.events.splice(0)) {
      if (e.method !== 'Fetch.requestPaused') continue;
      paused.push(e);
      void agent.call(e.params.responseStatusCode ? 'Fetch.continueResponse' : 'Fetch.continueRequest', { requestId: e.params.requestId }, a);
    }
  }, 20);
  const h = handoffOf({ id: 'hnd_FETCH', block: 'all' });
  _test.started(h);
  _test.gates.set(SBX, h);
  const person = await cdp('control');
  const s = await attach(person, targetId);
  await person.call('Page.bringToFront', {}, s);
  await person.call('Input.insertText', { text: 'a' }, s);
  for (const type of ['keyDown', 'keyUp']) await person.call('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, s);
  await Bun.sleep(2000);
  _test.ended({ ...h, status: 'done' });
  person.close();
  clearInterval(pump);
  const seen = JSON.stringify(paused);
  const post = paused.find((e) => e.params.request?.method === 'POST' && !e.params.responseStatusCode);
  const redirect = paused.find((e) => e.params.responseStatusCode === 302);
  const header = (hs: any, n: string) => Object.entries(hs ?? {}).find(([k]) => k.toLowerCase() === n)?.[1];
  console.log(`[live e2e] block all, agent's Fetch: ${paused.length} paused; POST Referer ${header(post?.params.request.headers, 'referer')}; `
    + `302 Location ${redirect?.params.responseHeaders?.find((x: any) => x.name.toLowerCase() === 'location')?.value}; codes in them: ${seen.includes('123456') || seen.includes('OAUTH-CODE-77')}`);
  expect(post).toBeDefined();
  expect(redirect).toBeDefined();
  expect(seen).not.toContain('123456');
  expect(seen).not.toContain('OAUTH-CODE-77');
  // The page still got where it was going: the agent's releases went on.
  expect((await agent.call('Target.getTargetInfo', { targetId })).result.targetInfo.url).toBe(`${SITE()}landing?code=OAUTH-CODE-77`);
  agent.close();
}, 20_000);

test.skipIf(!chrome)('a drive link opens, moves and closes tabs on the web only; a tab a page redirects to loopback shows no frames and takes no input', async () => {
  const drv = await cdp('drive');
  await drv.call('Target.setDiscoverTargets', { discover: true });
  const page = (title: string, extra = '') => 'data:text/html,' + encodeURIComponent(`<title>${title}</title><script>let n=0;`
    + `setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100);${extra}</script>`);
  // A new tab on an inline page, and only in this browser's own context, shown.
  const created = await drv.call('Target.createTarget', { url: page('drive-a') });
  expect(created.error).toBeUndefined();
  const t = created.result.targetId as string;
  expect((await drv.call('Target.createTarget', { url: 'about:blank', hidden: true })).error?.code).toBe(-32602);
  const s = await attach(drv, t);
  expect((await drv.call('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 640, maxHeight: 400 }, s)).error).toBeUndefined();
  const pump = async (ms: number) => {
    let n = 0;
    for (let i = 0; i < ms / 50; i++) {
      await Bun.sleep(50);
      for (const e of drv.events.splice(0)) {
        if (e.method === 'Page.screencastFrame' && e.sessionId === s) { n++; await drv.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s); }
      }
    }
    return n;
  };
  expect(await pump(1200)).toBeGreaterThanOrEqual(2);
  // Go to an address: an inline page goes; the loopback site, a file, Chromium's own page and its DevTools port do not.
  expect((await drv.call('Page.navigate', { url: page('drive-b') }, s)).error).toBeUndefined();
  for (const url of [SITE(), 'file:///etc/passwd', 'chrome://settings/', `http://127.0.0.1:${chromiumPort}/json/version`]) {
    expect((await drv.call('Page.navigate', { url }, s)).error?.code).toBe(-32602);
  }
  const titleOf = async () => (await drv.call('Target.getTargetInfo', { targetId: t })).result?.targetInfo;
  await Bun.sleep(300);
  expect((await titleOf()).title).toBe('drive-b');
  expect(await pump(800)).toBeGreaterThanOrEqual(1);
  // The page sends itself to the loopback site (a public page's redirect would do the same): the
  // name check never saw it, so the relay judges the tab where it is now.
  expect((await drv.call('Page.navigate', { url: page('drive-c', `setTimeout(()=>{location.href=${JSON.stringify(SITE())}},400)`) }, s)).error).toBeUndefined();
  // In stream order: every frame after discovery reports the tab on the loopback site counts.
  let moved = false, after = 0;
  for (let i = 0; i < 80; i++) {
    await Bun.sleep(50);
    for (const e of drv.events.splice(0)) {
      if (e.method === 'Target.targetInfoChanged' && e.params.targetInfo.targetId === t && e.params.targetInfo.url.startsWith(SITE())) moved = true;
      if (e.method === 'Page.screencastFrame' && e.sessionId === s) {
        if (moved) after++;
        await drv.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s);
      }
    }
  }
  expect(moved).toBe(true);
  expect((await titleOf()).url.startsWith(SITE())).toBe(true);
  const input = await drv.call('Input.insertText', { text: 'x' }, s);
  const shot = await drv.call('Page.captureScreenshot', { format: 'jpeg' }, s);
  console.log(`[live e2e] drive: tab on ${SITE()} after a redirect: ${after} frames reached the link; input ${input.error ? 'refused' : 'sent'}; still ${shot.error ? 'refused' : 'taken'}`);
  expect(after).toBe(0);
  expect(input.error?.message).toContain('which is not a web page');
  expect(shot.error).toBeDefined();
  // Close: a tab on the web or blank closes; the one on the loopback site does not.
  expect((await drv.call('Target.closeTarget', { targetId: t })).error?.code).toBe(-32602);
  const b = (await drv.call('Target.createTarget', { url: 'about:blank' })).result.targetId as string;
  await Bun.sleep(200);
  expect((await drv.call('Target.closeTarget', { targetId: b })).error).toBeUndefined();
  // A control link still takes none of the window's buttons.
  const ctl = await cdp('control');
  expect((await ctl.call('Target.createTarget', { url: 'about:blank' })).error?.message).toContain('a control live link sends input and watches, nothing else');
  const agent = await cdp('agent');
  await agent.call('Target.closeTarget', { targetId: t });
  agent.close(); ctl.close(); drv.close();
}, 30_000);

test.skipIf(!chrome)('the dashboard on a headful-like browser (its tab on chrome://newtab/): a drive link lists the New Tab, opens a tab, goes to an address and reloads it', async () => {
  // Prod (#4016): the dashboard's control link refused "+" and every address ("Target.createTarget is refused:
  // a control live link sends input and watches, nothing else"), and a browser whose only tab was the New Tab
  // page showed a black screen. The dashboard now drives over a drive link (apps/web browser-parts.tsx).
  const agent = await cdp('agent');
  const ntp = (await agent.call('Target.createTarget', { url: 'chrome://newtab/' })).result.targetId as string;
  await Bun.sleep(300);
  const drv = await cdp('drive');
  await drv.call('Target.setDiscoverTargets', { discover: true });
  // The tab strip lists the New Tab as a page (apps/web browser-tabs.ts isNewTabPage), as Chromium reports it.
  const listed = (await drv.call('Target.getTargets')).result.targetInfos.find((t: any) => t.targetId === ntp);
  expect(listed?.type).toBe('page');
  expect(listed?.url).toMatch(/^chrome:\/\/(newtab|new-tab-page)\/$/);
  // The view never shows it and never acts there (a live link takes no command on Chromium's own pages):
  // so the dashboard shows an empty New Tab, and an address typed there opens in a tab of its own.
  const n = await attach(drv, ntp);
  for (const [method, params] of [['Page.startScreencast', { format: 'jpeg' }], ['Page.navigate', { url: 'https://example.com/' }], ['Page.reload', {}]] as [string, object][]) {
    expect((await drv.call(method, params, n)).error?.message).toContain('which is not a web page');
  }
  await drv.call('Target.detachFromTarget', { sessionId: n });
  const loads = `http://${R_HOST}:${site.port}/loads`;
  const titleOf = async (id: string) => (await drv.call('Target.getTargetInfo', { targetId: id })).result?.targetInfo?.title as string;
  const until = async (id: string, want: string) => { for (let i = 0; i < 40 && (await titleOf(id)) !== want; i++) await Bun.sleep(100); return titleOf(id); };
  // +: a real new tab on about:blank, attached and screencast, then the omnibox's address in it, then reload.
  const plus = await drv.call('Target.createTarget', { url: 'about:blank' });
  expect(plus.error).toBeUndefined();
  const t = plus.result.targetId as string;
  const s = await attach(drv, t);
  expect((await drv.call('Page.startScreencast', { format: 'jpeg', quality: 40, maxWidth: 640, maxHeight: 400 }, s)).error).toBeUndefined();
  expect((await drv.call('Page.navigate', { url: loads }, s)).error).toBeUndefined();
  expect(await until(t, 'loads 1')).toBe('loads 1');
  expect((await drv.call('Page.reload', {}, s)).error).toBeUndefined();
  expect(await until(t, 'loads 2')).toBe('loads 2');
  let frames = 0;
  for (let i = 0; i < 30 && frames < 2; i++) {
    await Bun.sleep(50);
    for (const e of drv.events.splice(0)) {
      if (e.method === 'Page.screencastFrame' && e.sessionId === s) { frames++; await drv.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s); }
    }
  }
  expect(frames).toBeGreaterThanOrEqual(2);
  // The omnibox on the New Tab: a tab of its own, straight on the address; the New Tab stays.
  const typed = await drv.call('Target.createTarget', { url: loads });
  expect(typed.error).toBeUndefined();
  expect(await until(typed.result.targetId, 'loads 1')).toBe('loads 1');
  const after = (await drv.call('Target.getTargets')).result.targetInfos.map((x: any) => x.targetId);
  expect(after).toContain(ntp);
  console.log(`[live e2e] drive on a page set with ${listed.url}: New Tab listed, 3/3 commands there refused; + opened a tab, `
    + `went to ${loads} ("loads 1"), reload ("loads 2"), ${frames} frames; an address from the New Tab opened its own tab ("loads 1")`);
  for (const id of [t, typed.result.targetId, ntp]) await agent.call('Target.closeTarget', { targetId: id });
  drv.close(); agent.close();
}, 30_000);

/** The colour of a 1x1 PNG still (Page.captureScreenshot with a 1x1 clip): its one pixel, as #rrggbb. */
function pixelOf(b64: string): string {
  const png = Buffer.from(b64, 'base64');
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const len = png.readUInt32BE(at), type = png.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') idat.push(png.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  // One row of one pixel: the filter byte, then the pixel, unfiltered (no neighbour to predict from).
  const row = inflateSync(Buffer.concat(idat));
  return '#' + [row[1], row[2], row[3]].map((x) => x!.toString(16).padStart(2, '0')).join('');
}

/** A drive link watching `url` for `ms`: every frame's scroll offset, and the colour of a still asked every 25 ms. */
async function watchDrive(url: string, ms: number) {
  const drv = await cdp('drive');
  await drv.call('Target.setDiscoverTargets', { discover: true });
  const t = (await drv.call('Target.createTarget', { url: 'about:blank' })).result.targetId as string;
  const s = await attach(drv, t);
  await drv.call('Page.startScreencast', { format: 'jpeg', quality: 30, maxWidth: 320, maxHeight: 200 }, s);
  // The page goes there by itself (the agent's page, a redirect): the drive link's own navigation is checked by name too.
  const agent = await cdp('agent');
  const { result: { sessionId: a } } = await agent.call('Target.attachToTarget', { targetId: t, flatten: true });
  await agent.call('Page.navigate', { url }, a);
  const offsets: number[] = [], stills: string[] = [];
  let refusedStills = 0;
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Several in flight at once, as a viewer polling stills would have when the tab moves.
    const shots = [0, 1, 2].map(() => drv.call('Page.captureScreenshot', { format: 'png', clip: { x: 5, y: 5, width: 1, height: 1, scale: 1 } }, s));
    await Bun.sleep(25);
    for (const e of drv.events.splice(0)) {
      if (e.method === 'Page.screencastFrame' && e.sessionId === s) {
        offsets.push(Math.round(e.params.metadata?.scrollOffsetY ?? -1));
        void drv.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s);
      }
    }
    for (const r of await Promise.all(shots)) if (r.result?.data) stills.push(pixelOf(r.result.data)); else refusedStills++;
  }
  await agent.call('Target.closeTarget', { targetId: t });
  agent.close(); drv.close();
  return { offsets, stills, refusedStills };
}

test.skipIf(!chrome)('a drive link gets no frame and no still of the DevTools JSON a page redirects to, whatever it asked before the move', async () => {
  const w = await watchDrive(`http://${R_HOST}:${site.port}/toDevtools?port=${chromiumPort}`, 2500);
  const json = w.stills.filter((c) => c === '#ffffff').length;
  const afterA = w.offsets.slice(Math.max(0, w.offsets.indexOf(777)));
  console.log(`[live e2e] drive, redirect to the DevTools JSON: stills ${w.stills.length} shown (${json} of the JSON), ${w.refusedStills} refused; `
    + `frames ${w.offsets.length} (${afterA.filter((y) => y !== 777).length} not of the first page; offsets ${JSON.stringify([...new Set(w.offsets)])})`);
  expect(w.stills.filter((c) => c === '#00aa00').length).toBeGreaterThan(0);   // it did watch the first page
  expect(json).toBe(0);
  expect(w.refusedStills).toBeGreaterThan(0);
  expect(afterA.filter((y) => y !== 777).length).toBe(0);
}, 30_000);

test.skipIf(!chrome)('a tab flipping between a page a drive link shows and a loopback one every 60 ms: no loopback frame, no loopback still', async () => {
  const w = await watchDrive(`http://${R_HOST}:${site.port}/flipA?n=0`, 3500);
  const redStills = w.stills.filter((c) => c === '#ff0000').length;
  const loopFrames = w.offsets.filter((y) => y === 1234).length;
  console.log(`[live e2e] drive, flip every 60 ms: frames ${w.offsets.length} (${loopFrames} of loopback; offsets ${JSON.stringify([...new Set(w.offsets)])}), stills ${w.stills.length} (${redStills} of loopback), ${w.refusedStills} refused`);
  expect(w.offsets.filter((y) => y === 777).length).toBeGreaterThan(0);   // frames of the shown page did come
  expect(loopFrames).toBe(0);
  expect(redStills).toBe(0);
  // After the flipping stops on the shown page, it is shown again (the hold ends).
  expect(w.stills.filter((c) => c === '#00aa00').length).toBeGreaterThan(0);
}, 30_000);

test.skipIf(!chrome)('the review\'s id reuse: a still and another command under one id show no still of the DevTools JSON a page redirects to', async () => {
  const drv = await cdp('drive');
  await drv.call('Target.setDiscoverTargets', { discover: true });
  const t = (await drv.call('Target.createTarget', { url: 'about:blank' })).result.targetId as string;
  const s = await attach(drv, t);
  await drv.call('Page.startScreencast', { format: 'jpeg', quality: 30, maxWidth: 320, maxHeight: 200 }, s);
  const agent = await cdp('agent');
  const { result: { sessionId: a } } = await agent.call('Target.attachToTarget', { targetId: t, flatten: true });
  await agent.call('Page.navigate', { url: `http://${R_HOST}:${site.port}/toDevtools?port=${chromiumPort}` }, a);
  const clip = { x: 5, y: 5, width: 1, height: 1, scale: 1 };
  let id = 700_000;
  const end = Date.now() + 2500;
  while (Date.now() < end) {
    const n = ++id;
    void drv.raw(JSON.stringify({ id: n, method: 'Page.captureScreenshot', params: { format: 'png', clip }, sessionId: s }), n);
    void drv.raw(JSON.stringify({ id: n, method: 'Browser.getVersion', params: {} }), n);
    void drv.raw(JSON.stringify({ id: n, method: 'Page.getLayoutMetrics', params: {}, sessionId: s }), n);
    await Bun.sleep(25);
    for (const e of drv.events.splice(0)) if (e.method === 'Page.screencastFrame' && e.sessionId === s) void drv.call('Page.screencastFrameAck', { sessionId: e.params.sessionId }, s);
  }
  await Bun.sleep(300);
  const answers = drv.received.map((x) => JSON.parse(x)).filter((m) => m.id > 700_000);
  const colours = answers.filter((m) => typeof m.result?.data === 'string').map((m) => pixelOf(m.result.data));
  const reuseRefused = answers.filter((m) => /still waiting for its answer/.test(m.error?.message ?? '')).length;
  const json = colours.filter((c) => c === '#ffffff').length;
  console.log(`[live e2e] drive, id reuse during a redirect to the DevTools JSON: ${colours.length} stills shown (${json} of the JSON), ${reuseRefused} reused ids refused`);
  expect(colours.filter((c) => c === '#00aa00').length).toBeGreaterThan(0);
  expect(json).toBe(0);
  await agent.call('Target.closeTarget', { targetId: t });
  agent.close(); drv.close();
}, 30_000);

test.skipIf(!chrome)('a drive link clicks and types into a page while a handoff holds the agent, under block "input" and block "all"', async () => {
  const url = `http://${R_HOST}:${site.port}/field`;
  // The dashboard's viewer: a drive link with no handoff of its own (apps/web browser-parts.tsx useBrowserLive).
  const drv = await cdp('drive');
  await drv.call('Target.setDiscoverTargets', { discover: true });
  const agent = await cdp('agent');
  const titleOf = async (t: string) => (await drv.call('Target.getTargetInfo', { targetId: t })).result?.targetInfo?.title as string | undefined;
  const waitTitle = async (t: string, want: string) => {
    let seen = await titleOf(t);
    for (let i = 0; i < 40 && seen !== want; i++) { await Bun.sleep(50); seen = await titleOf(t); }
    return seen;
  };
  // A key as the dashboard sends it (apps/web live-session.ts keyParams): a printable key's keyDown carries its text.
  const key = (ch: string) => {
    const [code, vk] = ch === '-' ? ['Minus', 189] : [`Key${ch.toUpperCase()}`, ch.toUpperCase().charCodeAt(0)];
    const base = { key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 0 };
    return [{ type: 'keyDown', text: ch, ...base }, { type: 'keyUp', ...base }];
  };
  const report: string[] = [];
  for (const block of ['input', 'all'] as const) {
    const text = `drive-${block}`;
    const { result: { targetId: t } } = await agent.call('Target.createTarget', { url });
    const a = await attach(agent, t);
    expect(await waitTitle(t, 'c0:')).toBe('c0:');
    const s = await attach(drv, t);
    expect(s).toBeString();
    const h = handoffOf({ id: `hnd_DRIVE_${block.toUpperCase()}`, block, link_id: 'lvl_drive' });
    let held = 0, seen: string | undefined;
    _test.started(h);
    try {
      // The agent is held meanwhile: its click, its text and its navigation are refused.
      const tries = await Promise.all([
        agent.call('Input.dispatchMouseEvent', { type: 'mousePressed', x: 60, y: 40, button: 'left', clickCount: 1 }, a),
        agent.call('Input.insertText', { text: 'agent' }, a),
        agent.call('Page.navigate', { url: SITE() }, a),
      ]);
      for (const r of tries) expect(r.error?.message).toContain(`a person has control of this browser (handoff ${h.id})`);
      held = tries.filter((r) => r.error).length;
      // The person, on the drive link: a click puts the caret in the field (the page counts the press), then the keys.
      expect((await drv.call('Page.bringToFront', {}, s)).error).toBeUndefined();
      for (const type of ['mousePressed', 'mouseReleased']) {
        const r = await drv.call('Input.dispatchMouseEvent', { type, x: 60, y: 40, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, modifiers: 0 }, s);
        expect(r.error).toBeUndefined();
      }
      for (const ch of text) for (const k of key(ch)) expect((await drv.call('Input.dispatchKeyEvent', k, s)).error).toBeUndefined();
      // One press (the person's; the agent's was refused) and the text, read back from the page's title on the link.
      seen = await waitTitle(t, `c1:${text}`);
      expect(seen).toBe(`c1:${text}`);
      if (block === 'input') {
        // Under block "input" the agent keeps its reads: it sees the value in the field.
        expect(await evalIn(agent, a, 'pw.value')).toBe(text);
      } else {
        // Under block "all" it does not: the refusal comes back as the script throwing it (liveScope.ts thrownAnswer).
        expect((await agent.call('Runtime.evaluate', { expression: 'pw.value', returnByValue: true }, a)).result?.exceptionDetails?.text).toContain(`handoff ${h.id}`);
        expect((await agent.call('Input.dispatchKeyEvent', key('x')[0]!, a)).error?.message).toContain(`handoff ${h.id}`);
      }
    } finally {
      _test.ended({ ...h, status: 'done' });
    }
    // Once the handoff ends, the agent reads from the page itself what the person typed, and acts again.
    expect(await evalIn(agent, a, 'pw.value')).toBe(text);
    expect(await evalIn(agent, a, 'document.activeElement.id')).toBe('pw');
    expect((await agent.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, a)).error).toBeUndefined();
    report.push(`block ${block}: agent refused ${held}/3, page title "${seen}"`);
    await agent.call('Target.closeTarget', { targetId: t });
  }
  console.log(`[live e2e] a drive link during a handoff: ${report.join('; ')}`);
  drv.close(); agent.close();
}, 20_000);

// Last in the file: without the key filter, Ctrl+Shift+Q quits this Chromium.
test.skipIf(!chrome)('a control link\'s keys edit the page and never reach Chromium\'s shortcuts: Ctrl+T, Ctrl+W, Ctrl+=, Ctrl+Shift+Q', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'data:text/html,<title>keys</title><input id=i>' });
  const a = await attach(agent, targetId);
  await Bun.sleep(300);
  const pages = async () => (await agent.call('Target.getTargets', {})).result.targetInfos.filter((t: any) => t.type === 'page').length;
  const before = await pages();
  const ctl = await cdp('control');
  const s = await attach(ctl, targetId);
  await ctl.call('Page.bringToFront', {}, s);
  const key = async (k: string, code: string, vk: number, modifiers: number) => {
    const out: Msg[] = [];
    for (const type of ['rawKeyDown', 'keyUp']) out.push(await ctl.call('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, s));
    await Bun.sleep(150);
    return out;
  };
  // Through the agent's full CDP URL Ctrl+T opens a tab (Chrome for Testing 159): the shortcut is real.
  const full = await cdp('agent');
  const f = await attach(full, targetId);
  await full.call('Page.bringToFront', {}, f);
  for (const type of ['rawKeyDown', 'keyUp']) await full.call('Input.dispatchKeyEvent', { type, key: 't', code: 'KeyT', windowsVirtualKeyCode: 84, nativeVirtualKeyCode: 84, modifiers: 2 }, f);
  await Bun.sleep(800);
  const opened = await pages();
  for (const t of (await agent.call('Target.getTargets', {})).result.targetInfos) {
    if (t.type === 'page' && t.targetId !== targetId && !t.url.startsWith(SITE())) await agent.call('Target.closeTarget', { targetId: t.targetId });
  }
  await Bun.sleep(300);
  const base = await pages();
  await ctl.call('Page.bringToFront', {}, s);
  // Through a control link: each is refused, and nothing happens.
  const refusedKeys = [] as string[];
  for (const [k, code, vk, m] of [['t', 'KeyT', 84, 2], ['w', 'KeyW', 87, 2], ['=', 'Equal', 187, 2], ['Q', 'KeyQ', 81, 2 | 8]] as const) {
    const [down, up] = await key(k, code, vk, m);
    if (down!.error?.message?.includes('a control live link sends input and watches') && up!.error) refusedKeys.push(code);
  }
  await Bun.sleep(800);
  const after = await pages();
  const alive = !!(await agent.call('Browser.getVersion', {})).result?.product;
  const dpr = (await agent.call('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true }, a)).result.result.value;
  // A person still edits: type, select all, copy, paste.
  await agent.call('Runtime.evaluate', { expression: 'i.focus()' }, a);
  expect((await ctl.call('Input.insertText', { text: 'hello' }, s)).error).toBeUndefined();
  for (const [k, code, vk, m] of [['a', 'KeyA', 65, 2], ['c', 'KeyC', 67, 2], ['End', 'End', 35, 0], ['v', 'KeyV', 86, 2]] as const) {
    const [down] = await key(k, code, vk, m);
    expect(down!.error).toBeUndefined();
  }
  const value = (await agent.call('Runtime.evaluate', { expression: 'i.value', returnByValue: true }, a)).result.result.value;
  console.log(`[live e2e] Ctrl+T through the full CDP URL: ${before} -> ${opened} pages; through a control link refused ${refusedKeys.length}/4, `
    + `pages ${base} -> ${after}, browser alive ${alive}, devicePixelRatio ${dpr}; editing keys gave ${JSON.stringify(value)}`);
  expect(opened).toBe(before + 1);
  expect([refusedKeys.length, after, alive, dpr, value]).toEqual([4, base, true, 1, 'hellohello']);
  full.close(); ctl.close(); agent.close();
}, 20_000);

test.skipIf(!chrome)('a control link\'s keys without Ctrl: New (235), Close (236) and Shift+Escape are refused; typing and editing go on', async () => {
  const agent = await cdp('agent');
  const { result: { targetId } } = await agent.call('Target.createTarget', { url: 'data:text/html,<title>plain</title><input id=i>' });
  const a = await attach(agent, targetId);
  await Bun.sleep(300);
  const pages = async () => (await agent.call('Target.getTargets', {})).result.targetInfos.filter((t: any) => t.type === 'page').length;
  const before = await pages();
  const ctl = await cdp('control');
  const s = await attach(ctl, targetId);
  await ctl.call('Page.bringToFront', {}, s);
  const press = async (p: object, text?: string) => {
    const down = await ctl.call('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...p, ...(text ? { text } : {}) }, s);
    const up = await ctl.call('Input.dispatchKeyEvent', { type: 'keyUp', ...p }, s);
    await Bun.sleep(100);
    return [down, up] as const;
  };
  const refusedKeys: string[] = [];
  for (const [name, p] of [
    ['New (235)', { windowsVirtualKeyCode: 235, nativeVirtualKeyCode: 235 }],
    ['Close (236)', { windowsVirtualKeyCode: 236, nativeVirtualKeyCode: 236 }],
    ['Shift+Escape', { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, modifiers: 8 }],
  ] as const) {
    const [down] = await press(p);
    if (down.error?.message?.includes('a control live link sends input and watches')) refusedKeys.push(name);
  }
  await Bun.sleep(600);
  const after = await pages();
  const alive = !!(await agent.call('Browser.getVersion', {})).result?.product;
  // Typing and editing: a b @ space c, Backspace, two lefts, Delete.
  await agent.call('Runtime.evaluate', { expression: 'i.focus()' }, a);
  const k = (key: string, code: string, vk: number, modifiers = 0) => ({ key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  const typed = [
    await press(k('a', 'KeyA', 65), 'a'), await press(k('b', 'KeyB', 66), 'b'), await press(k('@', 'Digit2', 50, 8), '@'),
    await press(k(' ', 'Space', 32), ' '), await press(k('c', 'KeyC', 67), 'c'), await press(k('Backspace', 'Backspace', 8)),
    await press(k('ArrowLeft', 'ArrowLeft', 37)), await press(k('ArrowLeft', 'ArrowLeft', 37)), await press(k('Delete', 'Delete', 46)),
    await press(k('Escape', 'Escape', 27)),
  ];
  const value = (await agent.call('Runtime.evaluate', { expression: 'i.value', returnByValue: true }, a)).result.result.value;
  console.log(`[live e2e] keys without Ctrl through a control link: refused ${refusedKeys.join(', ')}; pages ${before} -> ${after}, `
    + `browser alive ${alive}; typing and editing gave ${JSON.stringify(value)}`);
  expect(refusedKeys).toEqual(['New (235)', 'Close (236)', 'Shift+Escape']);
  expect(typed.flat().filter((r) => r.error)).toEqual([]);
  expect([after, alive, value]).toEqual([before, true, 'ab ']);
  ctl.close(); agent.close();
}, 20_000);
