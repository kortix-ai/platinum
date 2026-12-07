// A person's window (liveRelay.ts Platinum.fitWindow, flags.browser_fit_window): the relay answers it itself and
// judges it server-side, whatever the page shows. A view link is never fitted (-32601), nor is a link of an org
// without the flag, a headful browser, a tab the link does not show, or anything outside the active handoff:
// only the handoff's own link, or a drive link that names the active handoff. What passes
// is marked on the handoff's row before the window moves (live.ts markHandoffFitted) and sent to the guest
// (fitWindow.ts), which is stood in for here: the guest's own side runs for real in guest/cdp-proxy-fit.e2e.test.ts.

import { beforeEach, expect, mock, test } from 'bun:test';
import type { HandoffRecord, LiveClaims } from './live';
import { __setConfigValueForTest } from '../config';

const realLive = { ...(await import('./live')) };
const marked: string[] = [];
let markOk = true;
mock.module('./live', () => ({
  ...realLive,
  markHandoffFitted: async (_sbx: string, id: string) => { marked.push(id); return markOk; },
}));
// The guest is stood in for at its exec (fitWindow.ts _test.setExec): the real fitWindow.ts runs, and the request
// the guest would read is recorded, with when it ran.
const fits: Array<{ sbx: string; a: any; start: number; end: number }> = [];
let fitMs = 0;
const { _test: fitExec } = await import('./fitWindow');
const relay = await import('./liveRelay');
const { _test, cdpMessage, tagCdpSocket } = relay;

type Sent = { toGuest: string[]; toClient: string[] };
function socket(sbx = 'sbx_A') {
  const s: Sent = { toGuest: [], toClient: [] };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: string) => s.toGuest.push(m) },
  };
  const ws: any = { data, readyState: 1, send: (m: string) => { s.toClient.push(m); return m.length; }, close: () => { ws.readyState = 3; }, getBufferedAmount: () => 0 };
  return { ws, s };
}
const link = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_A', b: 'brw_A', o: 'org_fit', m: 'control', k: 'lvl_H', h: 'hnd_A', g: 0, x: Math.floor(Date.now() / 1000) + 600, ...over,
});
const handoff = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: 'hnd_A', browser_id: 'brw_A', org_id: 'org_fit', sandbox_id: 'sbx_A', status: 'active', block: 'input',
  instructions: null, link_id: 'lvl_H', started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 600_000).toISOString(), ended_at: null, note: null,
  // Input open: every control plane holds the agent.
  input_at: new Date(Date.now() - 1000).toISOString(), ...over,
});
const msg = (m: object) => JSON.stringify(m);
const settle = () => new Promise((r) => setTimeout(r, 30));

/** A live link, its discovery answered and one tab shown on it (a web page). */
async function open(l: LiveClaims, opts: { headful?: boolean } = {}) {
  const { ws, s } = socket(l.s);
  await tagCdpSocket(ws.data, l, { headful: opts.headful });
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.findIndex((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  if (d >= 0) { const id = JSON.parse(s.toGuest[d]!).id; s.toGuest.splice(d, 1); client.send(msg({ id, result: {} })); }
  client.send(msg({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1', type: 'page', url: 'https://example.com/', attached: false } } }));
  client.send(msg({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T2', type: 'page', url: 'chrome://settings/', attached: false } } }));
  return { ws, s };
}
async function ask(ws: any, s: Sent, params: object, id = 7) {
  cdpMessage(ws, msg({ id, method: 'Platinum.fitWindow', params }));
  await settle();
  const a = s.toClient.map((m) => JSON.parse(m)).find((m) => m.id === id);
  return a;
}
const AREA = { targetId: 'T1', width: 1180, height: 690 };

beforeEach(() => {
  fitExec.setExec(async (sbx, cmd) => {
    const [nonce, request] = cmd.slice(-2) as [string, string];
    const r = JSON.parse(request);
    const start = Date.now();
    if (fitMs) await new Promise((res) => setTimeout(res, fitMs));
    // The relay's request as the guest reads it: `target` is the tab; `targetId` kept for the assertions below.
    fits.push({ sbx, a: { ...r, targetId: r.target }, start, end: Date.now() });
    return { exit_code: 0, stdout: `fit ${nonce}: viewport ${r.width}x${r.height} window ${r.width}x${r.height + 87} (asked ${r.width}x${r.height})\n` };
  });
  _test.reset(); _test.setPolling(false);
  marked.length = 0; fits.length = 0; markOk = true; fitMs = 0;
  __setConfigValueForTest('flags.browser_fit_window', true);
  __setConfigValueForTest('limits.org_overrides', {});
});

test('the handoff\'s own link, in control: the window is fitted to the area, the handoff marked first', async () => {
  _test.started(handoff());
  const { ws, s } = await open(link());
  const a = await ask(ws, s, AREA);
  expect(a.result).toEqual({ viewport: { width: 1180, height: 690 }, window: { width: 1180, height: 777 } });
  expect(marked).toEqual(['hnd_A']);
  expect(fits).toHaveLength(1);
  expect(fits[0]!.sbx).toBe('sbx_A');
  expect(fits[0]!.a).toMatchObject({ handoff: 'hnd_A', targetId: 'T1', width: 1180, height: 690 });
  expect(fits[0]!.a.ms).toBeGreaterThan(590_000);
  // Never sent to Chromium: the relay answers it.
  expect(s.toGuest.some((m) => m.includes('fitWindow'))).toBe(false);
  // Marked before every fit, however often the person's area changes (the review of #4290: a fit on another
  // process after the end must find the handoff no longer active). The second waits out the gap.
  await new Promise((r) => setTimeout(r, 450));
  await ask(ws, s, { ...AREA, width: 1000 }, 8);
  expect(marked).toEqual(['hnd_A', 'hnd_A']);
  expect(fits).toHaveLength(2);
});

test('a fit after the handoff ended in the database (another process ended it) is refused, even after earlier fits', async () => {
  _test.started(handoff());
  const { ws, s } = await open(link());
  expect((await ask(ws, s, AREA)).result).toBeDefined();
  // Ended elsewhere: this process has not read it yet, but its row no longer matches an active handoff.
  markOk = false;
  await new Promise((r) => setTimeout(r, 450));
  const a = await ask(ws, s, { ...AREA, width: 1000 }, 8);
  expect(a.error.message).toContain('has ended');
  expect(fits).toHaveLength(1);
});

test('one fit at a time per handoff, 400 ms apart at least: two links of one person, and a window being dragged', async () => {
  _test.started(handoff());
  fitMs = 60;
  const own = await open(link());
  const drive = await open(link({ m: 'drive', h: undefined, k: 'lvl_D' }));
  cdpMessage(own.ws, msg({ id: 21, method: 'Platinum.fitWindow', params: AREA }));
  cdpMessage(drive.ws, msg({ id: 22, method: 'Platinum.fitWindow', params: { ...AREA, width: 1000, handoff: 'hnd_A' } }));
  for (let i = 0; i < 100 && fits.length < 2; i++) await settle();
  expect(fits).toHaveLength(2);
  const [x, y] = fits.sort((a, b) => a.start - b.start);
  expect(y!.start).toBeGreaterThanOrEqual(x!.end + 380);   // never at once, and the gap between
  // A drag on one link: the asks replace one another while one runs; what runs keeps the gap.
  fits.length = 0;
  for (let i = 0; i < 5; i++) cdpMessage(own.ws, msg({ id: 30 + i, method: 'Platinum.fitWindow', params: { ...AREA, width: 900 + i } }));
  for (let i = 0; i < 100 && !own.s.toClient.some((m) => JSON.parse(m).id === 34); i++) await settle();
  expect(fits.length).toBeLessThanOrEqual(2);
  for (let i = 1; i < fits.length; i++) expect(fits[i]!.start).toBeGreaterThanOrEqual(fits[i - 1]!.end + 380);
  expect(fits.at(-1)!.a.width).toBe(904);
});

test('a view link is never fitted, whatever it sends: -32601, nothing marked, nothing sent', async () => {
  _test.started(handoff());
  for (const l of [link({ m: 'view', h: undefined }), link({ m: 'view' })]) {
    const { ws, s } = await open(l);
    const a = await ask(ws, s, { ...AREA, handoff: 'hnd_A' });
    expect(a.error.code).toBe(-32601);
    expect(a.error.message).toContain('view only');
  }
  expect(marked).toEqual([]);
  expect(fits).toEqual([]);
});

test('the org\'s flag: off refuses; an org override turns it on or off whatever the flag says', async () => {
  _test.started(handoff());
  __setConfigValueForTest('flags.browser_fit_window', false);
  let { ws, s } = await open(link());
  expect((await ask(ws, s, AREA)).error.message).toContain('off for this browser\'s org');
  __setConfigValueForTest('limits.org_overrides', { org_fit: { browserFitWindow: true } });
  ({ ws, s } = await open(link()));
  expect((await ask(ws, s, AREA)).result).toBeDefined();
  __setConfigValueForTest('flags.browser_fit_window', true);
  __setConfigValueForTest('limits.org_overrides', { org_fit: { browserFitWindow: false } });
  ({ ws, s } = await open(link()));
  expect((await ask(ws, s, AREA)).error.message).toContain('off for this browser\'s org');
  expect(fits).toHaveLength(1);
});

test('only the person in control: no handoff, another handoff, a shared control link, a drive link that names none', async () => {
  // No handoff at all.
  let { ws, s } = await open(link());
  expect((await ask(ws, s, AREA)).error.message).toContain('no handoff');
  _test.started(handoff());
  // A handoff link of an earlier handoff.
  ({ ws, s } = await open(link({ h: 'hnd_OLD' })));
  expect((await ask(ws, s, AREA)).error.message).toContain('is not the active one');
  // A control link that is no handoff's (shared with someone): never, even naming the handoff.
  ({ ws, s } = await open(link({ h: undefined, k: 'lvl_C' })));
  expect((await ask(ws, s, { ...AREA, handoff: 'hnd_A' })).error.message).toContain('only the handoff');
  // A drive link (the org's own credentials mint one; the dashboard holds one): only naming the active handoff.
  ({ ws, s } = await open(link({ m: 'drive', h: undefined, k: 'lvl_D' })));
  expect((await ask(ws, s, AREA)).error.message).toContain('only the handoff');
  expect((await ask(ws, s, { ...AREA, handoff: 'hnd_OTHER' }, 9)).error.message).toContain('only the handoff');
  expect((await ask(ws, s, { ...AREA, handoff: 'hnd_A' }, 10)).result).toBeDefined();
  expect(fits.map((f) => f.a.handoff)).toEqual(['hnd_A']);
});

test('a headful browser, a tab the link does not show, a malformed ask: refused', async () => {
  _test.started(handoff());
  let { ws, s } = await open(link(), { headful: true });
  expect((await ask(ws, s, AREA)).error.message).toContain('headful');
  ({ ws, s } = await open(link()));
  expect((await ask(ws, s, { ...AREA, targetId: 'T2' })).error.message).toContain('shows no tab');
  expect((await ask(ws, s, { ...AREA, targetId: 'T9' }, 8)).error.message).toContain('shows no tab');
  expect((await ask(ws, s, { targetId: 'T1', width: 0, height: 690 }, 9)).error.code).toBe(-32602);
  expect((await ask(ws, s, { targetId: 'T1', width: 1.5, height: 690 }, 10)).error.code).toBe(-32602);
  expect((await ask(ws, s, { targetId: '../x', width: 100, height: 690 }, 11)).error.code).toBe(-32602);
  expect(fits).toEqual([]);
});

test('before the handoff\'s input opens nothing moves; a handoff that ended before then is refused', async () => {
  _test.started(handoff({ input_at: new Date(Date.now() + 60_000).toISOString() }));
  const { ws, s } = await open(link());
  cdpMessage(ws, msg({ id: 7, method: 'Platinum.fitWindow', params: AREA }));
  await settle();
  expect(fits).toEqual([]);
  expect(s.toClient.some((m) => JSON.parse(m).id === 7)).toBe(false);
  // The handoff ends while the fit waits: refused, never sent.
  _test.ended(handoff({ status: 'done', ended_at: new Date().toISOString() }));
  for (let i = 0; i < 40 && !s.toClient.some((m) => JSON.parse(m).id === 7); i++) await settle();
  const a = s.toClient.map((m) => JSON.parse(m)).find((m) => m.id === 7);
  expect(a?.error.message).toContain('ended before its input opened');
  expect(fits).toEqual([]);
});

test('Platinum.getLiveInfo says fit_window only where a fit can be asked: never a view link or a headful browser', async () => {
  _test.started(handoff());
  const info = async (l: LiveClaims, headful = false) => {
    const { ws, s } = await open(l, { headful });
    cdpMessage(ws, msg({ id: 3, method: 'Platinum.getLiveInfo' }));
    await settle();
    return s.toClient.map((m) => JSON.parse(m)).find((m) => m.id === 3)?.result?.fit_window;
  };
  expect(await info(link())).toBe(true);
  expect(await info(link({ m: 'drive', h: undefined }))).toBe(true);
  expect(await info(link({ m: 'view', h: undefined }))).toBe(false);
  expect(await info(link(), true)).toBe(false);
  __setConfigValueForTest('flags.browser_fit_window', false);
  expect(await info(link())).toBe(false);
});

test('a timeout puts a fitted window back before the UPDATE that marks it, as the end does (live.ts expireHandoffs)', async () => {
  const src = await Bun.file(new URL('./live.ts', import.meta.url)).text();
  const ex = src.slice(src.indexOf('export async function expireHandoffs('), src.indexOf('export async function expireHandoff('));
  const restore = ex.indexOf('await Promise.all(fitted.map((x) => restoreFittedWindows(');
  const update = ex.indexOf("UPDATE region_state SET value = value || jsonb_build_object('status', 'timeout'");
  expect(restore).toBeGreaterThan(0);
  expect(update).toBeGreaterThan(restore);
});

test('the end puts a fitted window back before the UPDATE that lets the agent act (live.ts endHandoff)', async () => {
  const src = await Bun.file(new URL('./live.ts', import.meta.url)).text();
  const end = src.slice(src.indexOf('export async function endHandoff('), src.indexOf('export async function completeHandoff('));
  const restore = end.indexOf('if (fitted) await restoreFittedWindows(sandboxId, fitted);');
  const update = end.indexOf('UPDATE region_state SET value = value ||');
  expect(restore).toBeGreaterThan(0);
  expect(update).toBeGreaterThan(restore);
});
