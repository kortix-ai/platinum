// Live links and the handoff lock end to end: a real Chromium with the guest's switches behind
// the real CDP proxy (guest/cdp-proxy.cjs, full access), and in front of it the control plane's
// relay as the preview gateway runs it (liveRelay.ts: the upgrade's tag, each client message
// through cdpMessage, each guest message through the link's client). A view link gets frames
// and has its input refused; a control link clicks and still cannot read a cookie; an agent is
// held while a handoff is active. Prints how many of Chromium's own CDP methods each scope reaches.
// Skipped where no Chromium is found (PT_TEST_CHROME, or Playwright's cache).

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const PAGES: Record<string, string> = { '/form': FORM, '/back': BACK, '/typed': TYPED, '/code': CODE, '/otp': OTP };
const site = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch: (req) => new URL(req.url).pathname === '/redirect' ? new Response(null, { status: 302, headers: { location: '/landing?code=OAUTH-CODE-77' } })
    : PAGES[new URL(req.url).pathname] ? new Response(PAGES[new URL(req.url).pathname], { headers: { 'content-type': 'text/html' } }) : new Response(`<title>ready</title><style>body{margin:0}button{position:absolute;left:0;top:0;width:300px;height:200px}</style>
<button onclick="document.title='clicked'">go</button><script>let n=0;setInterval(()=>{document.body.style.background=(n++%2)?'#123':'#321'},100)</script>`, {
    headers: { 'content-type': 'text/html', 'set-cookie': `sid=${SESSION}; HttpOnly; Path=/` },
  }),
});

// The control plane, as far as these sockets go: the upgrade is tagged, then the edge leg to the
// guest's proxy is prepared before the 101 (prepareGuestWebSocket, as sandboxProxy.ts does), so a
// guest that refuses the upgrade is answered as itself; then messages go through cdpMessage first.
type As = 'view' | 'control' | 'agent';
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
  guests.full.port = await startGuest({}, [], '');
  chromiumPort = guests.full.port + 1;
  const restricted = { PT_BROWSER_CDP_ACCESS: 'restricted' };
  const mapped = [`--host-resolver-rules=MAP ${R_HOST} 127.0.0.1`];
  // Started before any policy is written, and never named in one: its proof fails for good.
  guests.unproven.port = await startGuest({ ...restricted, PT_CDP_FILTER_FILE: FILTER }, mapped, 'about:blank');
  if (POLICY_DIR) {
    // The guest's managed policy for this Chromium's DevTools port, written before it starts, as
    // its supervisor writes it (image.ts restrictedPolicy). Every Chromium on the machine reads the
    // directory, so run only the restricted-guest tests this way (-t 'restricted browser').
    guests.restricted.port = await startGuest({ ...restricted, PT_CDP_FILTER_FILE: FILTER }, mapped, 'about:blank',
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
  expect((await agent.call('Runtime.evaluate', { expression: '1', returnByValue: true }, a)).error?.message).toContain('handoff hnd_E2E2');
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

const handoffOf = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: 'hnd_E2E3', browser_id: 'brw_E2E', org_id: 'org_e2e', sandbox_id: SBX, status: 'active', block: 'input', instructions: null,
  link_id: 'lvl_control', started_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), ended_at: null, note: null, ...over,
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
  console.log(`[live e2e] block all: the agent's earlier evaluate answered ${answer.error ? `an error (${String(answer.error.message).slice(0, 40)}...)` : 'with ' + JSON.stringify(answer.result).slice(0, 60)}; code in its events: ${seen.includes('913577')}`);
  expect(JSON.stringify(answer)).not.toContain('913577');
  expect(answer.error?.message).toContain('the answer is withheld');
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
  console.log(`[live e2e] block all, id 9001 reused: ${answers.length} answers (${answers.map((x) => x.error ? 'error' : 'result').join(', ')}); code in them: ${JSON.stringify(answers).includes('604412')}`);
  expect(JSON.stringify(answers)).not.toContain('604412');
  expect(answers.some((x) => x.error?.message?.includes('the answer is withheld'))).toBe(true);
  expect(answers.some((x) => x.result && !x.error)).toBe(true);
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
