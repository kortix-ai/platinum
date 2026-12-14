// The control plane's side of a live link and the handoff lock (liveRelay.ts), on fake sockets:
// what a view and a control link's commands become, what an agent's become while a handoff is
// active, the page's own Platinum.* calls, and the guest's events on their way to a link.

import { beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { SCREEN_MESSAGE_MAX, _test, cdpMessage, CONTEXT_BYTES_PER_ORG, CONTEXT_BYTES_PER_SANDBOX, CONTEXT_EVENT_MAX, CONTEXTS_MAX, retireLiveRelay, screenPathLike, screenRefusal, tagCdpSocket } from './liveRelay';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { HANDOFF_SETTLE_MS, type HandoffRecord, type LiveClaims } from './live';
import { RFB_SLICE_STEPS, RFB_VERSION } from './rfbScope';
import { K, __setConfigValueForTest } from '../config';

type Sent = { toGuest: string[]; toClient: string[]; closed?: [number, string] };
function socket(port = 3000, sbx = 'sbx_A') {
  const s: Sent = { toGuest: [], toClient: [] };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: port, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: string) => s.toGuest.push(m) },
  };
  const ws: any = {
    data, readyState: 1,
    send: (m: string) => { s.toClient.push(m); return m.length; },
    close: (code: number, reason: string) => { s.closed = [code, reason]; ws.readyState = 3; },
    getBufferedAmount: () => 0,
  };
  return { ws, s };
}
const link = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_A', b: 'brw_A', o: 'org_a', m: 'view', k: 'lvl_A', g: 0, x: Math.floor(Date.now() / 1000) + 600, ...over,
});
const handoff = (over: Partial<HandoffRecord> = {}): HandoffRecord => ({
  id: 'hnd_A', browser_id: 'brw_A', org_id: 'org_a', sandbox_id: 'sbx_A', status: 'active', block: 'input',
  instructions: 'Solve the CAPTCHA', link_id: 'lvl_H', started_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + 600_000).toISOString(), ended_at: null, note: null, ...over,
});
const msg = (m: object) => JSON.stringify(m);
/** An evaluation's answer whose script threw `Error: <message>` (liveScope.ts thrownAnswer). */
const thrown = (id: number, message: string, sessionId?: string) => {
  const exception = { type: 'object', subtype: 'error', className: 'Error', description: `Error: ${message}` };
  return { id, ...(sessionId ? { sessionId } : {}), result: { result: exception, exceptionDetails: { exceptionId: 1, text: message, lineNumber: 0, columnNumber: 0, exception } } };
};
/** A handoff every control-plane process has read by now: its control links take input. */
const settled = (over: Partial<HandoffRecord> = {}) => handoff({ input_at: new Date(Date.now() - 1).toISOString(), ...over });
/** A live link's client once the relay's own target discovery is answered, as Chromium answers it. */
function openLive(ws: any, s: Sent) {
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.findIndex((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  if (d >= 0) { const id = JSON.parse(s.toGuest[d]!).id; s.toGuest.splice(d, 1); client.send(msg({ id, result: {} })); }
  return client;
}

beforeEach(() => { _test.reset(); _test.setPolling(false); });

test('a view link: the screencast goes on, input and script are answered here and never reach the browser', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  // The guest's attach announcement, through the link's client, records the session.
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  expect(cdpMessage(ws, msg({ id: 1, method: 'Page.startScreencast', params: { format: 'jpeg' }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 1 }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 3, method: 'Runtime.evaluate', params: { expression: 'document.cookie' }, sessionId: 'S' }))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Page.startScreencast']);
  const answers = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id);
  expect(answers.map((a) => [a.id, a.error?.message])).toEqual([
    [2, 'Input.dispatchMouseEvent is refused: this live link is view only'],
    [3, 'Runtime.evaluate with these parameters is refused: this live link is view only'],
  ]);
});

test('a control link sends input; a binary frame is read as the text it carries', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, Buffer.from(msg({ id: 1, method: 'Input.insertText', params: { text: 'hi' }, sessionId: 'S' })));
  cdpMessage(ws, msg({ id: 2, method: 'Storage.getCookies', params: {} }));
  expect(s.toGuest).toEqual([msg({ id: 1, method: 'Input.insertText', params: { text: 'hi' }, sessionId: 'S' })]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('Storage.getCookies is refused');
});

test('an agent on the CDP port: untouched without a handoff; while one is active it loses input, keeps reads', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  _test.gates.set('sbx_A', handoff());
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'x' } }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 3, method: 'Runtime.evaluate', params: { expression: '1' } }))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([3]);
  expect(JSON.parse(s.toClient[0]!).error.message).toContain('a person has control of this browser (handoff hnd_A)');
  // Past its timeout (before any poll has ended it), the gate no longer holds.
  _test.gates.set('sbx_A', handoff({ expires_at: new Date(Date.now() - 1000).toISOString() }));
  expect(cdpMessage(ws, msg({ id: 4, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  // Another sandbox's handoff is not this one's; another port is no CDP port.
  _test.gates.set('sbx_B', handoff({ sandbox_id: 'sbx_B' }));
  expect(cdpMessage(ws, msg({ id: 5, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
  const other = socket(8080);
  await tagCdpSocket(other.ws.data);
  _test.gates.set('sbx_A', handoff());
  expect(cdpMessage(other.ws, msg({ id: 6, method: 'Input.insertText', params: { text: 'x' } }))).toBe(false);
});

test('a live link is never held by the handoff: it is the person', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', h: 'hnd_A' }));
  _test.gates.set('sbx_A', settled());
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  expect(s.toGuest.length).toBe(1);
});

test('the page asks for its link and handoff; a view link cannot end a handoff', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  openLive(ws, s);
  _test.gates.set('sbx_A', handoff());
  cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
  const info = JSON.parse(s.toClient[0]!);
  expect(info.id).toBe(7);
  expect(info.result).toMatchObject({ mode: 'view', link_id: 'lvl_A', browser_id: 'brw_A', own_handoff: false,
    handoff: { id: 'hnd_A', block: 'input', instructions: 'Solve the CAPTCHA' } });
  cdpMessage(ws, msg({ id: 8, method: 'Platinum.completeHandoff', params: { result: 'done' } }));
  expect(JSON.parse(s.toClient[1]!).error.message).toContain('needs a handoff\'s live link');
  cdpMessage(ws, msg({ id: 9, method: 'Platinum.somethingElse' }));
  expect(JSON.parse(s.toClient[2]!).error.code).toBe(-32601);
  expect(s.toGuest).toEqual([]);
});

test('native paste is advertised only to control and drive links of an opted-in org', async () => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { org_a: { browserClipboardPaste: true } });
  try {
    for (const [mode, org, enabled] of [
      ['control', 'org_a', true], ['drive', 'org_a', true], ['view', 'org_a', false], ['control', 'org_b', false],
    ] as const) {
      const { ws, s } = socket();
      await tagCdpSocket(ws.data, link({ m: mode, o: org }));
      openLive(ws, s);
      cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
      expect(JSON.parse(s.toClient[0]!).result.clipboard_paste).toBe(enabled);
      expect(s.toGuest).toEqual([]);
    }
  } finally { __setConfigValueForTest(K.ORG_OVERRIDES, undefined); }
});

test('a handoff that ends tells every link of the browser, and closes the handoff\'s own', async () => {
  const own = socket(), viewer = socket();
  await tagCdpSocket(own.ws.data, link({ m: 'control', k: 'lvl_H', h: 'hnd_A' }));
  await tagCdpSocket(viewer.ws.data, link());
  openLive(own.ws, own.s);
  openLive(viewer.ws, viewer.s);
  _test.started(handoff());
  expect(JSON.parse(viewer.s.toClient[0]!).method).toBe('Platinum.handoffStarted');
  _test.ended(handoff({ status: 'done', ended_at: new Date().toISOString(), note: 'logged in' }));
  expect(JSON.parse(viewer.s.toClient[1]!)).toEqual({ method: 'Platinum.handoffEnded', params: { id: 'hnd_A', status: 'done', note: 'logged in' } });
  expect(viewer.s.closed).toBeUndefined();
  expect(own.s.closed).toEqual([1000, 'handoff done']);
  expect(_test.gates.has('sbx_A')).toBe(false);
});

test('a revoked link closes at once on this process', async () => {
  const a = socket(), b = socket();
  await tagCdpSocket(a.ws.data, link({ k: 'lvl_1' }));
  await tagCdpSocket(b.ws.data, link({ k: 'lvl_2' }));
  openLive(a.ws, a.s); openLive(b.ws, b.s);
  _test.revoked('sbx_A', 'lvl_1');
  expect(a.s.closed).toEqual([1008, 'live link revoked']);
  expect(b.s.closed).toBeUndefined();
});

test('the guest\'s events reach a link through the filter: tunnelled messages are dropped, counted as sent', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = openLive(ws, s);
  expect(client.send(msg({ method: 'Target.receivedMessageFromTarget', params: { message: '{}' } }))).toBe(1);
  // A frame of a session this link never attached is not its to see.
  expect(client.send(msg({ method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 1 }, sessionId: 'S' }))).toBe(1);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  expect(client.send(msg({ method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 2 }, sessionId: 'S' }))).toBeGreaterThan(1);
  expect(s.toClient.map((m) => JSON.parse(m).method)).toEqual(['Target.attachedToTarget', 'Page.screencastFrame']);
});

test('an agent\'s message the gate cannot read is refused while a handoff is active, not forwarded unread', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  _test.gates.set('sbx_A', handoff());
  // The review's gateprobe.ts texts: Chromium reads `\v`, JSON.parse does not.
  const typed = '{"id":902,"method":"Input.insertText","sessionId":"S","params":{"text":"typed-during-handoff\\v"}}';
  const nav = '{"id":903,"method":"Page.navigate","sessionId":"S","params":{"url":"data:text/html,x","z":"\\v"}}';
  expect(cdpMessage(ws, typed)).toBe(true);
  expect(cdpMessage(ws, Buffer.from(nav))).toBe(true);
  expect(s.toGuest).toEqual([]);
  expect(s.toClient.map((m) => JSON.parse(m).error.code)).toEqual([-32700, -32700]);
});

test('an agent\'s events while a handoff is active: Network and Fetch lose bodies, headers and cookies; tunnelled messages go', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const post = msg({ method: 'Network.requestWillBeSent', sessionId: 'S', params: { requestId: '9.1',
    request: { url: 'https://a.example/login', method: 'POST', headers: { Cookie: 'sid=1' }, postData: 'otp=482913', hasPostData: true } } });
  // No handoff: as Chromium sent it.
  client.send(post);
  expect(s.toClient[0]).toBe(post);
  _test.gates.set('sbx_A', handoff());
  client.send(post);
  expect(s.toClient[1]).not.toContain('482913');
  expect(s.toClient[1]).not.toContain('sid=1');
  expect(JSON.parse(s.toClient[1]!).params.requestId).toBe('9.1');
  expect(client.send(msg({ method: 'Target.receivedMessageFromTarget', params: { sessionId: 'N', message: post } }))).toBe(1);
  expect(s.toClient.length).toBe(2);
  const frame = msg({ method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://a.example/' } } });
  client.send(frame);
  expect(s.toClient[2]).toBe(frame);
  // Another sandbox's handoff is not this one's.
  _test.gates.delete('sbx_A');
  _test.gates.set('sbx_B', handoff({ sandbox_id: 'sbx_B' }));
  client.send(post);
  expect(s.toClient[3]).toBe(post);
});

test('a control link with no handoff binding (the dashboard\'s viewer) is not held either: only the agent\'s CDP URL is', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', k: 'lvl_dash' }));
  _test.gates.set('sbx_A', settled({ block: 'all' }));
  openLive(ws, s).send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'operator' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Input.insertText']);
});

test('a live link judges a session as its target is now: a tab that moves to chrome://newtab takes no more input', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'http://localhost:3001/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'a' }, sessionId: 'S' }));
  // The viewer discovers targets, so Chromium tells it of the move.
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'chrome://newtab/' } } }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'b' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('chrome://newtab/, which is not a web page');
});

test('a live link discovers targets itself: its own setDiscoverTargets goes first, the client waits, and sees discovery only once it asks', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = ws.data.wrapClient(ws);
  const own = JSON.parse(s.toGuest[0]!);
  expect(own).toMatchObject({ method: 'Target.setDiscoverTargets', params: { discover: true } });
  expect(own.id).toBeLessThan(0);
  // The client's first command waits for that answer.
  cdpMessage(ws, msg({ id: 1, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } }));
  expect(s.toGuest.length).toBe(1);
  // What discovery reports is the relay's, not the client's, and so is the answer.
  const tab = { targetId: 'T', type: 'page', title: 'a', url: 'https://a.example/', attached: false, canAccessOpener: false };
  expect(client.send(msg({ method: 'Target.targetCreated', params: { targetInfo: tab } }))).toBe(1);
  expect(client.send(msg({ id: own.id, result: {} }))).toBe(1);
  expect(s.toClient).toEqual([]);
  expect(s.toGuest.slice(1).map((m) => JSON.parse(m).id)).toEqual([1]);
  // The client turns discovery on: answered here, every known target reported first, nothing sent on.
  cdpMessage(ws, msg({ id: 2, method: 'Target.setDiscoverTargets', params: { discover: true } }));
  expect(s.toClient.map((m) => JSON.parse(m))).toEqual([{ method: 'Target.targetCreated', params: { targetInfo: tab } }, { id: 2, result: {} }]);
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { ...tab, title: 'b' } } }));
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Target.targetInfoChanged');
  // And off: the relay's discovery stays on, the client hears no more of it.
  cdpMessage(ws, msg({ id: 3, method: 'Target.setDiscoverTargets', params: { discover: false } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 3, result: {} });
  const before = s.toClient.length;
  expect(client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { ...tab, title: 'c' } } }))).toBe(1);
  expect(s.toClient.length).toBe(before);
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toEqual(['Target.setDiscoverTargets', 'Target.attachToTarget']);
});

test('the review\'s liveprobe, no client discovery: a tab moved to chrome://newtab by the page takes no screenshot and no input', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/back' } } }));
  expect(cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', x: 9, y: 9, button: 'left', clickCount: 1 }, sessionId: 'S' }))).toBe(true);
  // The page's own back link: Chromium tells the relay's discovery, the client never asked.
  expect(client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'chrome://newtab/' } } }))).toBe(1);
  cdpMessage(ws, msg({ id: 2, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 3, method: 'Input.insertText', params: { text: 'file:///etc/hostname' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1]);
  const errors = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error);
  expect(errors.map((m) => m.id)).toEqual([2, 3]);
  expect(errors.every((m) => m.error.message.includes('chrome://newtab/, which is not a web page'))).toBe(true);
});

test('a live link whose discovery is refused, or never answered, closes', async () => {
  const refusedLink = socket();
  await tagCdpSocket(refusedLink.ws.data, link());
  const c = refusedLink.ws.data.wrapClient(refusedLink.ws);
  c.send(msg({ id: JSON.parse(refusedLink.s.toGuest[0]!).id, error: { code: -32000, message: 'no' } }));
  expect(refusedLink.s.closed).toEqual([1011, 'live link: the browser refused target discovery']);
  _test.setDiscoveryStartMs(30);
  const silent = socket();
  await tagCdpSocket(silent.ws.data, link());
  silent.ws.data.wrapClient(silent.ws);
  cdpMessage(silent.ws, msg({ id: 1, method: 'Target.getTargets', params: {} }));
  await Bun.sleep(80);
  expect(silent.s.closed).toEqual([1011, 'live link: the browser did not start target discovery']);
  expect(silent.s.toGuest.length).toBe(1);
});

test('block "all": the agent\'s screencast frames are dropped and acked by the relay; console, bindings and dialogs go; page state stays', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const frame = (n: number) => msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AAAA', metadata: {}, sessionId: n } });
  _test.gates.set('sbx_A', handoff({ block: 'input' }));
  client.send(frame(1));
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Page.screencastFrame');
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  const n = s.toClient.length;
  expect(client.send(frame(2))).toBe(1);
  const ack = JSON.parse(s.toGuest.at(-1)!);
  expect(ack).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 2 }, sessionId: 'S' });
  expect(ack.id).toBeLessThan(0);
  for (const e of [
    { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'typed: 482913' }] } },
    { method: 'Runtime.bindingCalled', params: { name: 'agentHook', payload: '482913' } },
    { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: '482913' } } },
    { method: 'Log.entryAdded', params: { entry: { text: '482913' } } },
    { method: 'Page.javascriptDialogOpening', params: { message: 'code 482913?' } },
    { method: 'DOM.characterDataModified', params: { nodeId: 1, characterData: '482913' } },
    { method: 'Accessibility.nodesUpdated', params: { nodes: [{ name: { value: '482913' } }] } },
    { method: 'DOMStorage.domStorageItemAdded', params: { key: 'k', newValue: '482913' } },
  ]) expect(client.send(msg({ ...e, sessionId: 'S' }))).toBe(1);
  expect(s.toClient.length).toBe(n);
  for (const e of [
    { method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://a.example/' } } },
    { method: 'Runtime.executionContextCreated', params: { context: { id: 3, origin: 'https://a.example' } } },
    { method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } },
  ]) client.send(msg(e));
  client.send(msg({ method: 'Network.requestWillBeSent', params: { requestId: '1', request: { url: 'https://a.example/', method: 'POST', headers: {}, postData: 'c=482913' } } }));
  expect(s.toClient.length).toBe(n + 4);
  expect(s.toClient.slice(n).join('')).not.toContain('482913');
  // The answer to the relay's ack is the relay's, during the handoff and after it.
  expect(client.send(msg({ id: ack.id, result: {}, sessionId: 'S' }))).toBe(1);
  client.send(frame(3));
  const ack2 = JSON.parse(s.toGuest.at(-1)!);
  _test.gates.delete('sbx_A');
  expect(client.send(msg({ id: ack2.id, result: {}, sessionId: 'S' }))).toBe(1);
  client.send(frame(4));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(4);
});

test('the review\'s liveprobe4: an escaped Target.setDiscoverTargets is the relay\'s to answer; the relay\'s discovery stays on', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/back' } } }));
  const off = [
    '{"id":901,"method":"Target.setDiscoverTarget\\u0073","params":{"discover":false}}',
    '{"id":902,"\\u006dethod":"Target.setDiscoverTargets","params":{"discover":false}}',
    '{"id":903,"method":"Target\\u002esetDiscoverTargets","\\u0070arams":{"\\u0064iscover":false}}',
  ];
  for (const t of off) cdpMessage(ws, t);
  expect(s.toClient.slice(-3).map((m) => JSON.parse(m))).toEqual([{ id: 901, result: {} }, { id: 902, result: {} }, { id: 903, result: {} }]);
  // Nothing reached the guest: no spelling of setDiscoverTargets is forwarded, so Chromium keeps reporting.
  expect(s.toGuest).toEqual([]);
  // With a session (escaped key), it is the scope's, which refuses it.
  cdpMessage(ws, '{"id":904,"method":"Target.setDiscoverTargets","\\u0073essionId":"S","params":{"discover":false}}');
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('Target.setDiscoverTargets is refused');
  expect(s.toGuest).toEqual([]);
  // The page moves the tab; the relay's discovery tells it (an escaped event method is the same event).
  client.send('{"method":"Target.target\\u0049nfoChanged","params":{"targetInfo":{"targetId":"T","type":"page","url":"chrome://newtab/"}}}');
  cdpMessage(ws, msg({ id: 905, method: 'Input.insertText', params: { text: 'file:///etc/os-release' }, sessionId: 'S' }));
  expect(s.toGuest).toEqual([]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('chrome://newtab/, which is not a web page');
});

test('escaped spellings of the relay\'s own decisions: Platinum calls, its answers and discovery are judged on the parsed message', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = ws.data.wrapClient(ws);
  const own = JSON.parse(s.toGuest[0]!).id as number;
  // The page's own call, escaped, before discovery is even answered: answered here.
  cdpMessage(ws, '{"id":7,"method":"Platinum\\u002egetLiveInfo"}');
  expect(JSON.parse(s.toClient[0]!)).toMatchObject({ id: 7, result: { mode: 'view' } });
  cdpMessage(ws, '{"id":8,"\\u006dethod":"Platinum.completeHandoff","params":{"result":"done"}}');
  expect(JSON.parse(s.toClient[1]!).error.message).toContain('needs a handoff\'s live link');
  // The guest's answer to the relay's own discovery, spelled with an escaped key: still the relay's.
  expect(client.send(`{"\\u0069d":${own},"result":{}}`)).toBe(1);
  expect(s.toClient.length).toBe(2);
  cdpMessage(ws, msg({ id: 9, method: 'Target.getTargets', params: {} }));
  expect(JSON.parse(s.toGuest.at(-1)!).id).toBe(9);
  // An agent's escaped command during a handoff, and an escaped frame under block "all".
  const agent = socket();
  _test.markFresh();
  await tagCdpSocket(agent.ws.data);
  const ac = agent.ws.data.wrapClient(agent.ws);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  cdpMessage(agent.ws, '{"id":1,"method":"Input.insert\\u0054ext","params":{"text":"x"},"sessionId":"S"}');
  expect(agent.s.toGuest).toEqual([]);
  expect(ac.send('{"method":"Page.screencast\\u0046rame","sessionId":"S","params":{"data":"AA","metadata":{},"sessionId":4}}')).toBe(1);
  expect(JSON.parse(agent.s.toGuest.at(-1)!)).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 4 } });
  expect(ac.send('{"method":"Runtime.console\\u0041PICalled","params":{"args":[]}}')).toBe(1);
  expect(agent.s.toClient.filter((m) => !JSON.parse(m).error)).toEqual([]);
});

test('block "all": an answer to a command sent before the handoff is withheld; one sent during it passes, URLs and titles stripped', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // Sent before the handoff: no gate, the gateway forwards it as it is.
  expect(cdpMessage(ws, msg({ id: 39, method: 'DOM.getOuterHTML', params: { nodeId: 1 }, sessionId: 'S' }))).toBe(false);
  expect(cdpMessage(ws, msg({ id: 40, method: 'Runtime.evaluate', params: { expression: 'waitForCode()', awaitPromise: true, returnByValue: true }, sessionId: 'S' }))).toBe(false);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  cdpMessage(ws, msg({ id: 41, method: 'Target.getTargets', params: {} }));
  // Sent on under an id of the relay's own, so its answer is told from any earlier one.
  const relayId = JSON.parse(s.toGuest.at(-1)!).id;
  expect(relayId).toBeLessThan(0);
  client.send(msg({ id: 40, sessionId: 'S', result: { result: { type: 'string', value: '482913' } } }));
  // An evaluation's answer is withheld as its script throwing the refusal (a CDP error there
  // Playwright reports as a navigation); any other answer as a CDP error.
  const why = 'the answer is withheld: a person has control of this browser (handoff hnd_A); retry once it ends';
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual(thrown(40, why, 'S'));
  client.send(msg({ id: 39, sessionId: 'S', result: { outerHTML: '<input value=482913>' } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 39, sessionId: 'S', error: { code: -32000, message: why } });
  client.send(msg({ id: relayId, result: { targetInfos: [{ targetId: 'T', type: 'page', title: 'Code 482913', url: 'https://a.example/cb?code=482913' }] } }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 41, result: { targetInfos: [{ targetId: 'T', type: 'page', title: '', url: 'https://a.example/cb' }] } });
  // Under block "input" answers pass as they are.
  _test.gates.set('sbx_A', handoff({ id: 'hnd_B', block: 'input' }));
  client.send(msg({ id: 42, sessionId: 'S', result: { result: { value: '482913' } } }));
  expect(JSON.parse(s.toClient.at(-1)!).result.result.value).toBe('482913');
});


test('block "all": an id reused during the handoff does not let the earlier command\'s answer through', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // Before the handoff: id 7 on session S waits for the code to be typed.
  expect(cdpMessage(ws, msg({ id: 7, method: 'Runtime.evaluate', params: { expression: 'waitForCode()', awaitPromise: true }, sessionId: 'S' }))).toBe(false);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  // During it, an allowed command with the same id on the same session.
  cdpMessage(ws, msg({ id: 7, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' }));
  const sent = JSON.parse(s.toGuest.at(-1)!);
  expect(sent).toMatchObject({ method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' });
  expect(sent.id).toBeLessThan(0);
  // Chromium answers the evaluate (id 7) with what the person typed: withheld.
  client.send(msg({ id: 7, sessionId: 'S', result: { result: { type: 'string', value: '482913' } } }));
  expect(s.toClient.join('')).not.toContain('482913');
  expect(JSON.parse(s.toClient.at(-1)!).result.exceptionDetails.text).toContain('the answer is withheld');
  // And the release's answer comes back under the agent's id 7.
  client.send(msg({ id: sent.id, sessionId: 'S', result: {} }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 7, sessionId: 'S', result: {} });
  // A relay id answered after the handoff ends is mapped back too.
  cdpMessage(ws, msg({ id: 8, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'S' }));
  const late = JSON.parse(s.toGuest.at(-1)!).id;
  _test.gates.delete('sbx_A');
  client.send(msg({ id: late, sessionId: 'S', result: {} }));
  expect(JSON.parse(s.toClient.at(-1)!)).toEqual({ id: 8, sessionId: 'S', result: {} });
});

test('block "all": right after refusing a Runtime.evaluate in a named context, the relay announces the context again, as Chromium announced it', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const ctx = (id: number, frameId: string, over: object = {}) => ({
    id, origin: 'https://a.example', name: '', uniqueId: `-1.${id}`, auxData: { isDefault: true, type: 'default', frameId }, ...over,
  });
  const utility = ctx(6, 'F', { name: '__utility', auxData: { isDefault: false, type: 'isolated', frameId: 'F' } });
  // Before the handoff: the main world and an isolated one on page session S, and a context on session D.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(5, 'F') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: utility }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'G') }, sessionId: 'D' }));
  _test.started(handoff({ block: 'all' }));
  // During it, one made by the person's navigation.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(7, 'F') }, sessionId: 'S' }));
  const refuse = (id: number, params: object, sessionId: string) => {
    const n = s.toClient.length;
    expect(cdpMessage(ws, msg({ id, method: 'Runtime.evaluate', params, sessionId }))).toBe(true);
    const out = s.toClient.slice(n).map((m) => JSON.parse(m));
    expect(out[0]).toEqual(thrown(id, 'Runtime.evaluate is refused: a person has control of this browser (handoff hnd_A); retry once it ends', sessionId));
    return out.slice(1);
  };
  const again = (context: object, sessionId: string) => [{ method: 'Runtime.executionContextCreated', params: { context }, sessionId }];
  expect(refuse(1, { expression: 'setUp()', contextId: 5 }, 'S')).toEqual(again(ctx(5, 'F'), 'S'));
  expect(refuse(2, { expression: 'setUp()', uniqueContextId: '-1.6' }, 'S')).toEqual(again(utility, 'S'));
  expect(refuse(3, { expression: 'setUp()', contextId: 7 }, 'S')).toEqual(again(ctx(7, 'F'), 'S'));
  // Not again: the session's default context (none named), and one Chromium has since destroyed,
  // cleared, or whose session detached.
  expect(refuse(4, { expression: '1' }, 'S')).toEqual([]);
  client.send(msg({ method: 'Runtime.executionContextDestroyed', params: { executionContextId: 7, executionContextUniqueId: '-1.7' }, sessionId: 'S' }));
  expect(refuse(5, { expression: 'setUp()', contextId: 7 }, 'S')).toEqual([]);
  client.send(msg({ method: 'Target.detachedFromTarget', params: { sessionId: 'D', targetId: 'TD' } }));
  expect(refuse(6, { expression: 'setUp()', contextId: 1 }, 'D')).toEqual([]);
  client.send(msg({ method: 'Runtime.executionContextsCleared', params: {}, sessionId: 'S' }));
  expect(refuse(7, { expression: 'setUp()', contextId: 5 }, 'S')).toEqual([]);
  expect(s.toGuest).toEqual([]);
});

test('block "input": the agent\'s refused click carries to its next handle lookup in that handoff, and no further', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const h = handoff({ id: 'hnd_I', block: 'input' });
  _test.started(h);
  const call = (id: number) => msg({ id, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'o' }, sessionId: 'S' });
  expect(cdpMessage(ws, call(1))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 2, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 1 }, sessionId: 'S' }))).toBe(true);
  // Playwright's cleanup of the attempt (a call that returns a value) runs; its next lookup is refused.
  expect(cdpMessage(ws, msg({ id: 8, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '(h) => h.stop()', objectId: 'i', returnByValue: true }, sessionId: 'S' }))).toBe(true);
  expect(cdpMessage(ws, call(3))).toBe(true);
  expect(cdpMessage(ws, call(4))).toBe(true);
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1, 8, 4]);
  const why = 'Input.dispatchMouseEvent is refused: a person has control of this browser (handoff hnd_I); retry once it ends';
  expect(s.toClient.map((m) => JSON.parse(m))).toEqual([{ id: 2, sessionId: 'S', error: { code: -32000, message: why } }, thrown(3, why, 'S')]);
  // Refused again, then the handoff ends: the read after it is the agent's, untouched, and the
  // next handoff's first read is not answered with the last one's refusal.
  cdpMessage(ws, msg({ id: 5, method: 'Input.insertText', params: { text: 'x' }, sessionId: 'S' }));
  _test.ended({ ...h, status: 'done' });
  expect(cdpMessage(ws, call(6))).toBe(false);
  _test.started({ ...h, id: 'hnd_J' });
  expect(cdpMessage(ws, call(7))).toBe(true);
  expect(JSON.parse(s.toGuest.at(-1)!).id).toBe(7);
  // The review's carry probe: a key refused on tab A does not answer a lookup on tab B, then or
  // 5 s later; nor tab A's own, 5 s later.
  const onB = (id: number) => msg({ id, method: 'Runtime.callFunctionOn', params: { functionDeclaration: 'function(){ return this.body }', objectId: 'b' }, sessionId: 'B' });
  cdpMessage(ws, msg({ id: 9, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  expect(cdpMessage(ws, onB(10))).toBe(true);
  try {
    setSystemTime(new Date(Date.now() + 5000));
    expect(cdpMessage(ws, onB(11))).toBe(true);
    expect(cdpMessage(ws, call(12))).toBe(true);
  } finally { setSystemTime(); }
  expect(s.toGuest.slice(-3).map((m) => JSON.parse(m).id)).toEqual([10, 11, 12]);
});

test('an agent\'s execution contexts are kept small: Chromium\'s fields only, no outsized event, at most CONTEXTS_MAX per connection, charged to its sandbox', async () => {
  const { ws } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const kept = () => [...ws.data.cdp.agent.contexts.values()] as { sessionId: string; context: any; bytes: number }[];
  const bytes = () => kept().reduce((n, v) => n + JSON.stringify(v.context).length, 0);
  // The review's PoC: an isolated world named with 1 MiB, announced on 64 sessions (each attach + Runtime.enable re-announces).
  const name = 'W'.repeat(1 << 20);
  for (let i = 0; i < 64; i++) {
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: '://', name: '', uniqueId: `u${i}`, auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: `S${i}` }));
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 2, origin: '://', name, uniqueId: `w${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: `S${i}` }));
  }
  expect(kept().length).toBe(64);
  expect(kept().some((v) => v.context.name === name)).toBe(false);
  expect(bytes()).toBeLessThan(64 * 200);
  // Only the fields an announcement needs.
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, origin: 'https://a.example', name: 'w', uniqueId: 'u', extra: 'x'.repeat(100), auxData: { isDefault: false, type: 'isolated', frameId: 'F', extra: 'y' } } }, sessionId: 'S0' }));
  expect(kept().at(-1)!.context).toEqual({ id: 3, origin: 'https://a.example', name: 'w', uniqueId: 'u', auxData: { isDefault: false, type: 'isolated', frameId: 'F' } });
  // However many sessions: at most CONTEXTS_MAX, the oldest going first, each event at most CONTEXT_EVENT_MAX.
  const near = 'n'.repeat(CONTEXT_EVENT_MAX - 300);
  for (let i = 0; i < 3 * CONTEXTS_MAX; i++) {
    client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 10 + i, origin: '://', name: near, uniqueId: `x${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: `T${i % 700}` }));
  }
  expect(kept().length).toBe(CONTEXTS_MAX);
  expect(kept().at(-1)!.context.id).toBe(10 + 3 * CONTEXTS_MAX - 1);
  expect(bytes()).toBeLessThanOrEqual(CONTEXTS_MAX * CONTEXT_EVENT_MAX);
  // What it keeps is charged to its sandbox: exactly what it holds.
  const held = kept().reduce((n, v) => n + v.bytes, 0);
  expect(_test.contextBudget().heldBytes).toBe(held);
  // A detached session's go with it, and their charge.
  const t5 = kept().filter((v) => v.sessionId === 'T5');
  expect(t5.length).toBeGreaterThan(0);
  client.send(msg({ method: 'Target.detachedFromTarget', params: { sessionId: 'T5' } }));
  expect(kept().filter((v) => v.sessionId === 'T5').length).toBe(0);
  expect(_test.contextBudget().heldBytes).toBe(held - t5.reduce((n, v) => n + v.bytes, 0));
  // Many connections to one sandbox: together at most CONTEXT_BYTES_PER_SANDBOX; a closed one gives its share back.
  const more = [];
  for (let c = 0; c < 8; c++) {
    const o = socket();
    await tagCdpSocket(o.ws.data);
    const oc = o.ws.data.wrapClient(o.ws);
    for (let i = 0; i < CONTEXTS_MAX; i++) {
      oc.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: near, uniqueId: `c${c}.${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
    }
    more.push(o.ws);
  }
  expect(_test.contextBudget().busiestSandboxBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_SANDBOX);
  expect(_test.contextBudget().refusedSandbox).toBeGreaterThan(0);
  for (const w of [ws, ...more]) w.readyState = 3;
  _test.sweep();
  expect(_test.contextBudget().heldBytes).toBe(0);
});

test('block "all": a withheld answer is followed by the one context its evaluation named announced again, once in the handoff; other contexts, and their handles, stay', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const ctx = (id: number, sessionId: string) => ({ id, origin: 'https://a.example', name: '', uniqueId: `-1.${id}`, auxData: { isDefault: true, type: 'default', frameId: `F${sessionId}` } });
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'S') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(2, 'S') }, sessionId: 'S' }));
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: ctx(3, 'D') }, sessionId: 'D' }));
  // In flight when the handoff starts: Playwright setting context 1 up (a Runtime.evaluate naming it),
  // Puppeteer setting context 3 up (a callFunctionOn naming it), an evaluate on an object (no
  // context named: Playwright's page.evaluate), and a DOM read.
  cdpMessage(ws, msg({ id: 40, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 43, method: 'Runtime.callFunctionOn', params: { functionDeclaration: 'setUp', executionContextId: 3 }, sessionId: 'D' }));
  cdpMessage(ws, msg({ id: 42, method: 'Runtime.callFunctionOn', params: { functionDeclaration: '() => 1', objectId: 'utility' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 41, method: 'DOM.getDocument', params: {}, sessionId: 'S' }));
  _test.started(handoff({ block: 'all' }));
  const why = 'the answer is withheld: a person has control of this browser (handoff hnd_A); retry once it ends';
  const out = (send: () => void) => { const n = s.toClient.length; send(); return s.toClient.slice(n).map((m) => JSON.parse(m)); };
  expect(out(() => client.send(msg({ id: 40, sessionId: 'S', result: { result: { type: 'object', className: 'UtilityScript', objectId: 'o1' } } })))).toEqual([
    thrown(40, why, 'S'), { method: 'Runtime.executionContextCreated', params: { context: ctx(1, 'S') }, sessionId: 'S' },
  ]);
  expect(out(() => client.send(msg({ id: 43, sessionId: 'D', result: { result: { type: 'object', objectId: 'u3' } } })))).toEqual([
    thrown(43, why, 'D'), { method: 'Runtime.executionContextCreated', params: { context: ctx(3, 'D') }, sessionId: 'D' },
  ]);
  // No context named: nothing announced, so the handles the agent holds in its contexts stay.
  expect(out(() => client.send(msg({ id: 42, sessionId: 'S', result: { result: { type: 'number', value: 1 } } })))).toEqual([thrown(42, why, 'S')]);
  expect(out(() => client.send(msg({ id: 41, sessionId: 'S', result: { root: { nodeId: 1 } } })))).toEqual([{ id: 41, sessionId: 'S', error: { code: -32000, message: why } }]);
});

test('block "all": withheld answers do not amplify: many evaluations in flight naming contexts announce each context at most once in the handoff', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  // The review's withheld-amp shape: 250 worlds on one session, 1000 evaluations in flight before the handoff.
  for (let i = 1; i <= 250; i++) client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: `w${i}`, uniqueId: `u${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
  for (let i = 0; i < 1000; i++) {
    cdpMessage(ws, msg({ id: 1000 + i, method: 'Runtime.evaluate', params: { expression: 'new Promise(r => setTimeout(r, 1500))', awaitPromise: true, ...(i % 2 ? { contextId: 1 + (i % 250) } : {}) }, sessionId: 'S' }));
  }
  _test.started(handoff({ block: 'all' }));
  const n = s.toClient.length;
  for (let i = 0; i < 1000; i++) client.send(msg({ id: 1000 + i, sessionId: 'S', result: { result: { type: 'undefined' } } }));
  const sent = s.toClient.slice(n).map((m) => JSON.parse(m));
  const again = sent.filter((m) => m.method === 'Runtime.executionContextCreated');
  expect(sent.length - again.length).toBe(1000);
  // 500 named a context, the last 256 of them are kept (INFLIGHT_MAX), 125 distinct contexts among those.
  expect(again.length).toBe(new Set(again.map((m) => m.params.context.id)).size);
  expect(again.length).toBeLessThanOrEqual(256);
  // A later handoff announces again: once per context per handoff.
  _test.ended(handoff({ block: 'all', status: 'done' }));
  cdpMessage(ws, msg({ id: 5000, method: 'Runtime.evaluate', params: { expression: '1', contextId: 7 }, sessionId: 'S' }));
  _test.started(handoff({ id: 'hnd_B', block: 'all' }));
  const m = s.toClient.length;
  client.send(msg({ id: 5000, sessionId: 'S', result: { result: { type: 'number', value: 1 } } }));
  expect(s.toClient.slice(m).map((x) => JSON.parse(x).method ?? 'answer')).toEqual(['answer', 'Runtime.executionContextCreated']);
});

test('what an agent can make one connection keep of its own strings is bounded: no long id is noted or carried, an answer settles its note, at most INFLIGHT_MAX wait', async () => {
  const { ws } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const agent = ws.data.cdp.agent;
  const kept = () => [...agent.inflight].reduce((n: number, [k, v]: [string, any]) => n + k.length + (v.uniqueContextId?.length ?? 0) + (v.sessionId?.length ?? 0), 0)
    + [...agent.gate.refusedAction].reduce((n: number, [k, v]: [string, any]) => n + k.length + v.message.length, 0);
  // The review's PoC (no handoff): 256 evaluates naming a 1 MiB unique context id, and 64 more on 1 MiB session ids.
  const big = 'u'.repeat(1 << 20);
  for (let i = 0; i < 256; i++) cdpMessage(ws, msg({ id: i + 1, method: 'Runtime.evaluate', params: { expression: '1', uniqueContextId: big + i } }));
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 1000 + i, method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: big + i }));
  expect(agent.inflight.size).toBe(0);
  // The carry PoC: 64 refused `Input.<1 MiB>` (and 64 refused inputs on 1 MiB sessions) during a handoff.
  const h = handoff({ id: 'hnd_M', block: 'input' });
  _test.started(h);
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 2000 + i, method: `Input.${'x'.repeat(1 << 20)}`, params: {}, sessionId: `S${i}` }));
  for (let i = 0; i < 64; i++) cdpMessage(ws, msg({ id: 3000 + i, method: 'Input.insertText', params: { text: 'x' }, sessionId: big + i }));
  _test.ended({ ...h, status: 'done' });
  expect(agent.gate.refusedAction.size).toBe(0);
  expect(kept()).toBe(0);
  // Chromium's own shapes are noted, and settled by their answers, with or without a handoff.
  cdpMessage(ws, msg({ id: 4000, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 3 }, sessionId: 'A'.repeat(32) }));
  cdpMessage(ws, msg({ id: 4001, method: 'Runtime.evaluate', params: { expression: 'setUp()', uniqueContextId: '-4105553476254093939.-5466496442315839416' } }));
  expect(agent.inflight.size).toBe(2);
  client.send(msg({ id: 4000, result: { result: { type: 'object', objectId: 'o' } }, sessionId: 'A'.repeat(32) }));
  client.send(msg({ id: 4001, result: { result: { type: 'object', objectId: 'p' } } }));
  expect(agent.inflight.size).toBe(0);
  _test.started({ ...h, id: 'hnd_N' });
  cdpMessage(ws, msg({ id: 4002, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 4 }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(1);
  client.send(msg({ id: 4002, result: { result: { type: 'object', objectId: 'q' } }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(0);
  _test.ended({ ...h, id: 'hnd_N', status: 'done' });
  // Never answered: at most INFLIGHT_MAX wait, the latest.
  for (let i = 0; i < 1000; i++) cdpMessage(ws, msg({ id: 5000 + i, method: 'Runtime.evaluate', params: { expression: '1', contextId: 1 }, sessionId: 'S' }));
  expect(agent.inflight.size).toBe(256);
  expect([...agent.inflight.keys()].at(-1)).toBe('S\n5999');
});

test('one org cannot take the process\'s context budget: each org keeps at most CONTEXT_BYTES_PER_ORG, the others keep theirs, and refusals are logged', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const conns: any[] = [];
  try {
    const near = 'n'.repeat(CONTEXT_EVENT_MAX - 300);
    const fill = async (org: string, sbx: string, n: number) => {
      const o = socket(3000, sbx);
      o.ws.data.orgId = org;
      await tagCdpSocket(o.ws.data);
      const c = o.ws.data.wrapClient(o.ws);
      for (let i = 0; i < n; i++) c.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: i, origin: '://', name: near, uniqueId: `${sbx}.${i}`, auxData: { isDefault: false, type: 'isolated', frameId: 'F' } } }, sessionId: 'S' }));
      conns.push(o.ws);
      return o.ws.data.cdp.agent;
    };
    // The review's PoC: one org, many sandboxes, each connection at its cap.
    for (let x = 0; x < 16; x++) for (let j = 0; j < 4; j++) await fill('org_attacker', `sbx_X${x}`, CONTEXTS_MAX);
    expect(_test.orgContextBudget().busiestSandboxBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_ORG);
    expect(_test.orgContextBudget().heldBytes).toBeLessThanOrEqual(CONTEXT_BYTES_PER_ORG);
    // Another org's agent still keeps its contexts.
    const victim = await fill('org_victim', 'sbx_V', 10);
    expect(victim.contexts.size).toBe(10);
    expect(warn.mock.calls.some((c) => String(c[0]).startsWith('[browsers] live contexts, per org:'))).toBe(true);
  } finally {
    for (const w of conns) w.readyState = 3;
    _test.sweep();
    warn.mockRestore();
  }
  expect(_test.orgContextBudget().heldBytes).toBe(0);
  expect(_test.contextBudget().heldBytes).toBe(0);
});

test('block "all": the once-per-hold record of contexts announced again starts afresh after a time with no hold, even under the same hold id (a fence\'s)', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u1', auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: 'S' }));
  const episode = () => {
    cdpMessage(ws, msg({ id: 7, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }));
    _test.gates.set('sbx_A', handoff({ id: 'unconfirmed', block: 'all' }));
    const n = s.toClient.length;
    client.send(msg({ id: 7, sessionId: 'S', result: { result: { type: 'object', objectId: 'o' } } }));
    const out = s.toClient.slice(n).map((m) => JSON.parse(m).method ?? 'answer');
    _test.gates.delete('sbx_A');
    // The agent's client sees a message with no hold.
    client.send(msg({ method: 'Page.frameStoppedLoading', params: { frameId: 'F' }, sessionId: 'S' }));
    return out;
  };
  expect(episode()).toEqual(['answer', 'Runtime.executionContextCreated']);
  expect(episode()).toEqual(['answer', 'Runtime.executionContextCreated']);
});

test('block "all": the once-per-hold record also starts afresh when the agent sends something with no hold, though Chromium sends it nothing meanwhile', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  client.send(msg({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, origin: 'https://a.example', name: '', uniqueId: 'u1', auxData: { isDefault: true, type: 'default', frameId: 'F' } } }, sessionId: 'S' }));
  const episode = (id: number) => {
    // Sent with no hold (it is also what is noted), and nothing from Chromium between holds.
    expect(cdpMessage(ws, msg({ id, method: 'Runtime.evaluate', params: { expression: 'setUp()', contextId: 1 }, sessionId: 'S' }))).toBe(false);
    _test.gates.set('sbx_A', handoff({ id: 'unconfirmed', block: 'all' }));
    const n = s.toClient.length;
    client.send(msg({ id, sessionId: 'S', result: { result: { type: 'object', objectId: 'o' } } }));
    _test.gates.delete('sbx_A');
    return s.toClient.slice(n).map((m) => JSON.parse(m).method ?? 'answer');
  };
  expect(episode(7)).toEqual(['answer', 'Runtime.executionContextCreated']);
  expect(episode(8)).toEqual(['answer', 'Runtime.executionContextCreated']);
});

test('a drive link opens and moves web pages, steps only to history it was shown, and is never held by a handoff', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  // A handoff every process has read (its input open): a drive link acts through it, as the agent cannot.
  // Before input_at its input waits, as a control link's does (the next test of a handoff's first seconds).
  _test.gates.set('sbx_A', settled());
  cdpMessage(ws, msg({ id: 1, method: 'Page.navigate', params: { url: 'https://b.example/' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 2, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  cdpMessage(ws, msg({ id: 3, method: 'Page.navigate', params: { url: 'file:///etc/passwd' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 4, method: 'Page.navigateToHistoryEntry', params: { entryId: 7 }, sessionId: 'S' }));
  // The history the guest answers, read on its way back: entry 7 may be stepped to after it.
  cdpMessage(ws, msg({ id: 5, method: 'Page.getNavigationHistory', params: {}, sessionId: 'S' }));
  client.send(msg({ id: 5, sessionId: 'S', result: { currentIndex: 1, entries: [{ id: 6, url: 'chrome://newtab/' }, { id: 7, url: 'https://a.example/' }] } }));
  cdpMessage(ws, msg({ id: 6, method: 'Page.navigateToHistoryEntry', params: { entryId: 7 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 7, method: 'Page.navigateToHistoryEntry', params: { entryId: 6 }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1, 2, 5, 6]);
  const refusedIds = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error).map((m) => m.id);
  expect(refusedIds).toEqual([3, 4, 7]);
  // A control link's answers are not read for history: it steps nowhere, whatever it was shown.
  // (With no handoff: a control link's history read waits for a handoff's input_at, which the tests
  // of a handoff's first seconds below cover.)
  _test.gates.delete('sbx_A');
  const c = socket();
  await tagCdpSocket(c.ws.data, link({ m: 'control', k: 'lvl_C' }));
  const cc = openLive(c.ws, c.s);
  cc.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(c.ws, msg({ id: 1, method: 'Page.getNavigationHistory', params: {}, sessionId: 'S' }));
  cc.send(msg({ id: 1, sessionId: 'S', result: { currentIndex: 0, entries: [{ id: 7, url: 'https://a.example/' }] } }));
  cdpMessage(c.ws, msg({ id: 2, method: 'Page.navigateToHistoryEntry', params: { entryId: 7 }, sessionId: 'S' }));
  expect(c.s.toGuest.map((m) => JSON.parse(m).id)).toEqual([1]);
});

test('frames of a page a link does not watch are dropped and acked by the relay; the stream goes on when the tab is back', async () => {
  _test.setHoldMs(0);   // the hold after a return has a test of its own
  const port = (await import('./liveScope')).filter.DEVTOOLS_PORT;
  const run = async (mode: 'control' | 'drive', url: string) => {
    const { ws, s } = socket();
    await tagCdpSocket(ws.data, link({ m: mode, k: `lvl_${mode}` }));
    const client = openLive(ws, s);
    client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
    const frame = (n: number) => client.send(msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: `F${n}`, sessionId: n, metadata: {} } }));
    frame(1);
    // A public page redirects the tab (discovery reports the move); its next frames show where it landed.
    client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url } } }));
    frame(2);
    client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/back' } } }));
    frame(3);
    const shown = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.method === 'Page.screencastFrame').map((m) => m.params.data);
    const acked = s.toGuest.map((m) => JSON.parse(m)).filter((m) => m.method === 'Page.screencastFrameAck').map((m) => m.params.sessionId);
    return { shown, acked };
  };
  // The DevTools port: no link shows it.
  expect(await run('control', `http://127.0.0.1:${port}/json/version`)).toEqual({ shown: ['F1', 'F3'], acked: [2] });
  expect(await run('drive', `http://127.0.0.1:${port}/json/version`)).toEqual({ shown: ['F1', 'F3'], acked: [2] });
  // A loopback app: a control link watches it (an agent may work there); a drive link, which could send the tab there, does not.
  expect(await run('control', 'http://127.0.0.1:3000/')).toEqual({ shown: ['F1', 'F2', 'F3'], acked: [] });
  expect(await run('drive', 'http://127.0.0.1:3000/')).toEqual({ shown: ['F1', 'F3'], acked: [2] });
  expect(await run('drive', 'http://192.168.1.10/')).toEqual({ shown: ['F1', 'F3'], acked: [2] });
});

test('a link whose mode this process has no policy for takes nothing, not the restricted default', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'owner' as never }));
  openLive(ws, s);
  cdpMessage(ws, msg({ id: 4, method: 'Page.navigate', params: { url: 'https://a.example/' } }));
  cdpMessage(ws, msg({ id: 5, method: 'Runtime.evaluate', params: { expression: '1' } }));
  expect(s.toGuest).toEqual([]);
  expect(s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id).map((m) => [m.id, m.error?.code])).toEqual([[4, -32601], [5, -32601]]);
});

test('a still answers where its tab is now: one asked on a public page and answered after a redirect to loopback is an error', async () => {
  _test.setHoldMs(0);
  const port = (await import('./liveScope')).filter.DEVTOOLS_PORT;
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive', k: 'lvl_still' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 7, method: 'Page.captureScreenshot', params: { format: 'png' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 8, method: 'Page.captureScreenshot', params: { format: 'png' }, sessionId: 'S' }));
  expect(s.toGuest.map((m) => JSON.parse(m).id)).toEqual([7, 8]);
  // The first is answered while the tab is still public; then a redirect to the DevTools port; then the second.
  client.send(msg({ id: 7, sessionId: 'S', result: { data: 'PUBLIC' } }));
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: `http://127.0.0.1:${port}/json/version` } } }));
  client.send(msg({ id: 8, sessionId: 'S', result: { data: 'DEVTOOLS-JSON' } }));
  const answers = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id);
  expect(answers.map((a) => [a.id, a.result?.data ?? a.error?.message])).toEqual([[7, 'PUBLIC'], [8, 'the tab is on a page this live link does not show']]);
});

test('after a tab was on a hidden page, its frames and stills stay held for holdMs: a tab flipping between a public page and loopback shows neither', async () => {
  _test.setHoldMs(120);
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive', k: 'lvl_flip' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  const at = (url: string) => client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url } } }));
  let n = 0;
  const frame = (tag: string) => client.send(msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: tag, sessionId: ++n, metadata: {} } }));
  frame('A0');
  for (let i = 0; i < 4; i++) {
    at('http://127.0.0.1:3000/'); frame(`L${i}`);
    at('https://a.example/'); frame(`back${i}`);   // discovery says public again; this frame may still be of loopback
    cdpMessage(ws, msg({ id: 100 + i, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
    client.send(msg({ id: 100 + i, sessionId: 'S', result: { data: `still${i}` } }));
  }
  await Bun.sleep(160);
  frame('A1');
  const shown = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.method === 'Page.screencastFrame').map((m) => m.params.data);
  const stills = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id >= 100).map((m) => m.result?.data ?? 'refused');
  expect(shown).toEqual(['A0', 'A1']);
  expect(stills).toEqual(['refused', 'refused', 'refused', 'refused']);
});

test('reusing a still\'s id cannot carry a hidden page\'s picture past the check', async () => {
  _test.setHoldMs(0);
  const port = (await import('./liveScope')).filter.DEVTOOLS_PORT;
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive', k: 'lvl_reuse' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  // The review's attack: a still as id 9, then another command under id 9.
  cdpMessage(ws, msg({ id: 9, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 9, method: 'Browser.getVersion', params: {} }));                    // browser level: another key, goes on
  cdpMessage(ws, msg({ id: 9, method: 'Page.getLayoutMetrics', params: {}, sessionId: 'S' }));  // same session and id: refused while pending
  expect(s.toGuest.map((m) => [JSON.parse(m).id, JSON.parse(m).method])).toEqual([[9, 'Page.captureScreenshot'], [9, 'Browser.getVersion']]);
  // getVersion's answer comes first and must not clear the still; the tab moves; the still's answer comes.
  client.send(msg({ id: 9, result: { product: 'Chrome/155' } }));
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: `http://127.0.0.1:${port}/json/version` } } }));
  client.send(msg({ id: 9, sessionId: 'S', result: { data: 'DEVTOOLS-JSON' } }));
  // Any answer that carries picture data is judged by where its tab is, recorded or not.
  client.send(msg({ id: 4242, sessionId: 'S', result: { data: 'UNASKED' } }));
  const answers = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id);
  expect(answers.map((a) => [a.id, a.result?.data ?? a.result?.product ?? a.error?.message])).toEqual([
    [9, 'id 9 is still waiting for its answer on this session; use another'],
    [9, 'Chrome/155'],
    [9, 'the tab is on a page this live link does not show'],
    [4242, 'the tab is on a page this live link does not show'],
  ]);
  // Once answered, the id is free again: the next command under it is judged as any other (here, refused
  // because the tab is on the DevTools page, not because of its id).
  cdpMessage(ws, msg({ id: 9, method: 'Page.getLayoutMetrics', params: {}, sessionId: 'S' }));
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('which is not a web page');
});

test('back from a hidden page, a tab\'s stills wait for its first shown frame after the hold', async () => {
  _test.setHoldMs(30);
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive', k: 'lvl_wait' }));
  const client = openLive(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  const at = (url: string) => client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url } } }));
  let id = 300;
  const still = () => { const i = ++id; cdpMessage(ws, msg({ id: i, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' })); client.send(msg({ id: i, sessionId: 'S', result: { data: `still${i}` } })); };
  at('http://127.0.0.1:3000/'); at('https://a.example/');
  await Bun.sleep(50);
  still();                                                   // the hold is over, but no shown frame yet
  client.send(msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'A', sessionId: 1, metadata: {} } }));
  still();                                                   // after the first shown frame
  const stills = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id > 300).map((m) => m.result?.data ?? 'refused');
  expect(stills).toEqual(['refused', 'still302']);
});

// ── a handoff's first seconds: every other process reads it on its next poll ─────────────────

const attached = (client: any, url = 'https://a.example/') =>
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url } } }));
const guestMethods = (s: Sent) => s.toGuest.map((m) => [JSON.parse(m).id, JSON.parse(m).method]);

test('a control link\'s input waits for the handoff\'s input_at, then goes on in order; watching before it is not held', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', h: 'hnd_A' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 150).toISOString() }));
  attached(openLive(ws, s));
  cdpMessage(ws, msg({ id: 2, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 3, method: 'Input.insertText', params: { text: 'bc' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 4, method: 'Page.bringToFront', params: {}, sessionId: 'S' }));
  expect(guestMethods(s)).toEqual([[2, 'Page.captureScreenshot']]);
  expect(s.toClient.filter((m) => JSON.parse(m).id)).toEqual([]);
  await Bun.sleep(200);
  expect(guestMethods(s)).toEqual([[2, 'Page.captureScreenshot'], [1, 'Input.dispatchKeyEvent'], [3, 'Input.insertText'], [4, 'Page.bringToFront']]);
  // Past input_at, input goes straight on.
  cdpMessage(ws, msg({ id: 5, method: 'Input.insertText', params: { text: 'd' }, sessionId: 'S' }));
  expect(guestMethods(s).at(-1)).toEqual([5, 'Input.insertText']);
});

test('a drive link\'s input (the dashboard\'s viewer) waits for input_at as a control link\'s does; its tab calls wait only behind held input', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'drive' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 150).toISOString() }));
  attached(openLive(ws, s));
  // Opening a tab is not input: it goes at once while nothing is held.
  cdpMessage(ws, msg({ id: 1, method: 'Target.createTarget', params: { url: 'about:blank' } }));
  expect(guestMethods(s)).toEqual([[1, 'Target.createTarget']]);
  // The person's keys wait, and the address bar's navigation after them waits behind them, in order.
  cdpMessage(ws, msg({ id: 2, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 3, method: 'Page.navigate', params: { url: 'https://b.example/' }, sessionId: 'S' }));
  expect(guestMethods(s)).toEqual([[1, 'Target.createTarget']]);
  await Bun.sleep(200);
  expect(guestMethods(s)).toEqual([[1, 'Target.createTarget'], [2, 'Input.dispatchKeyEvent'], [3, 'Page.navigate']]);
  // Past input_at, input goes straight on.
  cdpMessage(ws, msg({ id: 4, method: 'Input.insertText', params: { text: 'd' }, sessionId: 'S' }));
  expect(guestMethods(s).at(-1)).toEqual([4, 'Input.insertText']);
});

test('held input is judged as it goes: a tab that moved to chrome://newtab meanwhile refuses it', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 100).toISOString() }));
  const client = openLive(ws, s);
  attached(client);
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'a' }, sessionId: 'S' }));
  client.send(msg({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T', type: 'page', url: 'chrome://newtab/' } } }));
  await Bun.sleep(150);
  expect(s.toGuest).toEqual([]);
  expect(JSON.parse(s.toClient.at(-1)!)).toMatchObject({ id: 1, error: { message: expect.stringContaining('which is not a web page') } });
});

test('a record without input_at holds input until HANDOFF_SETTLE_MS after its start; no handoff, or a view link, holds nothing', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  attached(openLive(ws, s));
  // No handoff: straight on.
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'a' }, sessionId: 'S' }));
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
  // Started HANDOFF_SETTLE_MS - 100 ms ago: held for about 100 ms more.
  _test.gates.set('sbx_A', handoff({ started_at: new Date(Date.now() - HANDOFF_SETTLE_MS + 100).toISOString() }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'b' }, sessionId: 'S' }));
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
  await Bun.sleep(150);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText'], [2, 'Input.insertText']]);
  // A view link's input is refused at once, never held.
  const v = socket();
  await tagCdpSocket(v.ws.data, link());
  attached(openLive(v.ws, v.s));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 60_000).toISOString() }));
  cdpMessage(v.ws, msg({ id: 3, method: 'Input.insertText', params: { text: 'c' }, sessionId: 'S' }));
  expect(JSON.parse(v.s.toClient.at(-1)!).error.message).toContain('this live link is view only');
});

test('held input dies with its connection; too much held is refused with when input opens', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const at = new Date(Date.now() + 100).toISOString();
  _test.gates.set('sbx_A', handoff({ input_at: at }));
  attached(openLive(ws, s));
  for (let i = 1; i <= 1025; i++) cdpMessage(ws, msg({ id: i, method: 'Input.dispatchKeyEvent', params: { type: i % 2 ? 'keyDown' : 'keyUp', key: 'a' }, sessionId: 'S' }));
  const refused = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error);
  expect(refused.map((m) => m.id)).toEqual([1025]);
  expect(refused[0].error.message).toContain(`a handoff is taking control of this browser, input waits until ${at}`);
  ws.close(1000, 'gone');
  await Bun.sleep(150);
  expect(s.toGuest).toEqual([]);
});

test('the page learns when its input opens: Platinum.getLiveInfo and handoffStarted carry input_at', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', h: 'hnd_A' }));
  openLive(ws, s);
  const started = new Date(Date.now() - 1000).toISOString();
  _test.started(handoff({ started_at: started }));
  const pushed = JSON.parse(s.toClient.at(-1)!);
  expect(pushed.method).toBe('Platinum.handoffStarted');
  expect(pushed.params.input_at).toBe(new Date(Date.parse(started) + HANDOFF_SETTLE_MS).toISOString());
  const at = new Date(Date.now() + 2000).toISOString();
  _test.gates.set('sbx_A', handoff({ input_at: at }));
  cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
  expect(JSON.parse(s.toClient.at(-1)!).result.handoff.input_at).toBe(at);
});

test('block "all": a binary message to the agent is judged as the text it carries, never passed on unread', async () => {
  const { ws, s } = socket();
  _test.markFresh();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  const bin = (m: object) => new TextEncoder().encode(msg(m));
  // No handoff: as it came.
  const before = bin({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AAAA', metadata: {}, sessionId: 1 } });
  client.send(before);
  expect(s.toClient.at(-1)).toBe(before as any);
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  const n = s.toClient.length;
  expect(client.send(bin({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AAAA', metadata: {}, sessionId: 2 } }))).toBe(1);
  expect(JSON.parse(s.toGuest.at(-1)!)).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 2 } });
  expect(client.send(bin({ method: 'Runtime.consoleAPICalled', sessionId: 'S', params: { args: [{ value: 'typed: 482913' }] } }))).toBe(1);
  expect(client.send(new Uint8Array([0xff, 0x00, 0x01]))).toBe(1);
  expect(s.toClient.length).toBe(n);
});

test('held input for a handoff that ends before input_at is refused, never sent: at its end, or when another took its place', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const h = handoff({ id: 'hnd_GONE', input_at: new Date(Date.now() + 60_000).toISOString() });
  _test.started(h);
  attached(openLive(ws, s));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'otp-1' }, sessionId: 'S' }));
  _test.ended({ ...h, status: 'done' });
  const refused = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id === 1);
  expect(refused[0].error.message).toContain('the handoff it waited for (hnd_GONE) ended before it took control; it was not sent');
  // Another handoff took the browser while input waited for the first: at release, refused too.
  _test.gates.set('sbx_A', handoff({ id: 'hnd_ONE', input_at: new Date(Date.now() + 80).toISOString() }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'otp-2' }, sessionId: 'S' }));
  _test.gates.set('sbx_A', handoff({ id: 'hnd_TWO', input_at: new Date(Date.now() - 1).toISOString() }));
  await Bun.sleep(120);
  expect(s.toGuest).toEqual([]);
  expect(JSON.parse(s.toClient.at(-1)!).error.message).toContain('(hnd_ONE) ended before it took control');
});

test('held input is capped in bytes as well as messages', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 60_000).toISOString() }));
  attached(openLive(ws, s));
  const big = 'x'.repeat(200 << 10);
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: big }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: big }, sessionId: 'S' }));
  const refused = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error);
  expect(refused.map((m) => m.id)).toEqual([2]);
  expect(refused[0].error.message).toContain('too much is waiting');
});

test('input held for the expiry until input_at is written goes on at the input_at a later read brings', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  const first = handoff({ input_at: new Date(Date.now() + 600_000).toISOString() });
  _test.started(first);
  attached(openLive(ws, s));
  cdpMessage(ws, msg({ id: 1, method: 'Input.insertText', params: { text: 'a' }, sessionId: 'S' }));
  await Bun.sleep(50);
  expect(s.toGuest).toEqual([]);
  // The same handoff read again, its input_at now set: told to the page, and the held input follows it.
  const at = new Date(Date.now() + 60).toISOString();
  _test.started({ ...first, input_at: at });
  expect(s.toClient.map((m) => JSON.parse(m)).filter((m) => m.method === 'Platinum.handoffStarted').at(-1).params.input_at).toBe(at);
  await Bun.sleep(120);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
});

// ── acks and the fence: across processes (the invariant at the top of liveRelay.ts) ──────────

const dialect = new PgDialect();
type AckKind = 'read' | 'mark' | 'idle';
/**
 * The relay's database, routed by each statement's tag, as the real one answers (the database's
 * clock is Date.now()):
 *   poll      the active handoffs (`active()`), read_at now, and counts: begun within ACK_GAP_MS of
 *             the ack time it was given; `pollRow` overrides fields (a standby's answer, say)
 *   ack       an ack write: `ackBefore` runs before it does (a lock wait, retries), its time is then
 *             now, `ack` runs after (a slow answer; it may throw)
 *   acks      the ack check: `waiting(n)` (n: the check's number; an Error throws, 'standby' answers
 *             from a standby), `due()` (the database's clock past input_at), the row's `times()`
 *   expire / ended / revoked / ack-gc: what a poll does after its ack (`tidy(tag)` answers them; []);
 *             the ended check's rows come with the primary's flag (`endedStandby()`, false)
 * `hold` holds every statement until it resolves; `ms` delays each; `fail` fails each. `log` is
 * every statement, in order.
 */
function fakeDb(o: {
  active?: () => HandoffRecord[]; pollRow?: () => Record<string, unknown>;
  ackBefore?: (k: AckKind) => unknown; ack?: (k: AckKind) => unknown;
  waiting?: (n: number) => number | Error | 'standby'; due?: () => boolean; times?: () => { written_at?: string; input_at?: string };
  waitingOn?: (n: number) => string[];
  mine?: () => boolean; tidy?: (tag: string) => unknown; endedStandby?: () => unknown; hold?: Promise<void>; ms?: number; fail?: boolean;
} = {}) {
  const log: string[] = [];
  let checks = 0;
  return {
    log,
    checks: () => checks,
    async execute(q: SQL) {
      const { sql: text, params } = dialect.sqlToQuery(q);
      const tag = /\/\* live\.([a-z-]+) \*\//.exec(text)?.[1] ?? 'other';
      const patch = tag === 'ack' ? JSON.parse(String(params[1])) : null;
      const kind = patch ? `ack:${patch.idle ? 'idle' : patch.read_at ? 'read' : 'mark'}` : tag;
      log.push(kind);
      if (o.hold) await o.hold;
      if (o.ms) await Bun.sleep(o.ms);
      if (o.fail) throw new Error('the database did not answer');
      if (patch) {
        await o.ackBefore?.(kind.slice(4) as AckKind);
        const at = new Date().toISOString();
        await o.ack?.(kind.slice(4) as AckKind);
        return [{ acked_at: at }];
      }
      if (tag === 'poll') {
        const after = params[0] as string | null;
        return [{ counts: after !== null && Date.now() - Date.parse(after) < _test.ACK_GAP_MS, read_at: new Date().toISOString(),
          standby: false, active: o.active?.() ?? [], ...o.pollRow?.() }];
      }
      if (tag === 'acks') {
        const n = checks++;
        const w = o.waiting?.(n) ?? 0;
        if (w instanceof Error) throw w;
        return [{ standby: w === 'standby', mine: o.mine?.() ?? true, ...o.times?.(), due: o.due?.() ?? false, waiting: w === 'standby' ? 0 : w,
          waiting_on: o.waitingOn?.(n) ?? [] }];
      }
      const rows = await o.tidy?.(tag);
      if (tag === 'ended') return [{ standby: o.endedStandby ? o.endedStandby() : false, rows: Array.isArray(rows) ? rows : [] }];
      return Array.isArray(rows) ? rows : [];
    },
  };
}
/** An agent's socket and its client, on a process with the poll on. */
async function agentOn(fake: ReturnType<typeof fakeDb>) {
  _test.setPolling(true);
  _test.setPollDb(fake);
  const { ws, s } = socket();
  const t0 = Date.now();
  await tagCdpSocket(ws.data);
  return { ws, s, client: ws.data.wrapClient(ws), openedMs: Date.now() - t0 };
}
/** A control link on a process with the poll on, its last read and ack just now; the handoff in
 *  `gates`, written just now (the database's clock), its input_at `inputInMs` away. */
async function personOn(fake: ReturnType<typeof fakeDb>, id: string, inputInMs = 60_000, over: Partial<HandoffRecord> = {}) {
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.markFresh();
  _test.setAcked();
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control', h: id }));
  const h = handoff({ id, written_at: new Date().toISOString(), input_at: new Date(Date.now() + inputInMs).toISOString(), ...over });
  _test.gates.set('sbx_A', h);
  attached(openLive(ws, s));
  return { ws, s, h };
}
const type = (ws: any, id: number, text: string) => cdpMessage(ws, msg({ id, method: 'Input.insertText', params: { text }, sessionId: 'S' }));
const frameMsg = (n: number) => msg({ method: 'Page.screencastFrame', sessionId: 'S', params: { data: 'AAAA', metadata: { timestamp: Date.now() / 1000 }, sessionId: n } });
const consoleMsg = msg({ method: 'Runtime.consoleAPICalled', sessionId: 'S', params: { type: 'log', args: [{ type: 'string', value: 'typed: 482913' }] } });

test('early open: every other process acked a read after the write, so held input goes on at once, long before input_at', async () => {
  const fake = fakeDb({ active: () => [..._test.gates.values()], waiting: () => 0 });
  const { ws, s } = await personOn(fake, 'hnd_EARLY');
  expect(type(ws, 1, 'a')).toBe(true);
  type(ws, 2, 'b');
  // The first check goes out at once; nothing reached the guest before its answer.
  expect(guestMethods(s)).toEqual([]);
  await Bun.sleep(30);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText'], [2, 'Input.insertText']]);
  expect(_test.opened.has('hnd_EARLY')).toBe(true);
  // Open now: no more holding, no more checks.
  type(ws, 3, 'c');
  expect(guestMethods(s).at(-1)).toEqual([3, 'Input.insertText']);
  expect(fake.log.filter((k) => k === 'acks').length).toBe(1);
});

test('a held handoff says, once, how long the person\'s input waited, how it opened and which process it waited on', async () => {
  // Dev 12-05 (#4097): the first input after Take control waited ~5 s, and nothing said which process held it.
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try {
    const lagging = 'cp-b.4242.9f3e read 2026-12-05T01:00:57.100000Z, written 900 ms ago';
    const fake = fakeDb({ active: () => [..._test.gates.values()], waiting: (n) => (n < 2 ? 1 : 0), waitingOn: (n) => (n < 2 ? [lagging] : []) });
    const { ws } = await personOn(fake, 'hnd_LOGACK');
    type(ws, 1, 'a');
    type(ws, 2, 'b');
    await Bun.sleep(450);
    const mine = lines.filter((l) => l.includes('handoff hnd_LOGACK'));
    expect(mine).toHaveLength(1);
    // It names the process it waited on, though the check that let it go waited on none.
    expect(mine[0]!.replace(/waited \d+ ms/, 'waited N ms')).toBe(
      `[browsers] live: handoff hnd_LOGACK: the person's input waited N ms, opened on every other process's ack; 3 ack check(s), 0 failed; it waited on ${lagging}`);
    // Still stuck: the line names the process, and says the database's clock opened it.
    lines.length = 0;
    _test.reset();
    let due = false;
    const stuck = fakeDb({ active: () => [..._test.gates.values()], waiting: () => 1, due: () => due, waitingOn: () => [lagging] });
    const p = await personOn(stuck, 'hnd_LOGDUE');
    type(p.ws, 1, 'a');
    await Bun.sleep(200);
    due = true;
    await Bun.sleep(250);
    const line = lines.find((l) => l.includes('handoff hnd_LOGDUE'));
    expect(line).toContain('opened at input_at, on the database\'s clock');
    expect(line).toContain(`it waited on ${lagging}`);
    // A handoff that ends first: its line says the input was refused.
    lines.length = 0;
    _test.reset();
    const never = fakeDb({ active: () => [..._test.gates.values()], waiting: () => 1, waitingOn: () => [lagging] });
    const q = await personOn(never, 'hnd_LOGEND');
    type(q.ws, 1, 'a');
    await Bun.sleep(200);
    _test.ended({ ...q.h, status: 'done' });
    expect(lines.filter((l) => l.includes('handoff hnd_LOGEND'))).toEqual([
      expect.stringMatching(/the person's input waited \d+ ms, refused \(the handoff it waited for \(hnd_LOGEND\) ended before it took control\); \d+ ack check\(s\), 0 failed; it waited on cp-b\.4242\.9f3e/),
    ]);
  } finally { spy.mockRestore(); }
});

test('a lagging ack holds the input: the acks are read every ACK_CHECK_MS until every one is past the write, then it goes on in order', async () => {
  const fake = fakeDb({ active: () => [..._test.gates.values()], waiting: (n) => (n < 3 ? 1 : 0) });
  const { ws, s } = await personOn(fake, 'hnd_LAG');
  type(ws, 1, 'a');
  await Bun.sleep(220);
  type(ws, 2, 'b');
  expect(guestMethods(s)).toEqual([]);
  expect(fake.checks()).toBeGreaterThanOrEqual(2);
  await Bun.sleep(400);
  expect(fake.checks()).toBe(4);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText'], [2, 'Input.insertText']]);
});

test('an ack that never catches up opens at input_at on the database\'s clock; a failed check or a standby\'s answer opens localSlackMs later on this one; the checks stop', async () => {
  let T = 0;
  // [handoff, the check's answer, this process's slack]: with 5 s of slack only the database can open it by 600 ms.
  const cases: [string, () => number | Error | 'standby', number][] = [
    ['hnd_STUCK', () => 1, 5000], ['hnd_FAIL', () => new Error('timeout'), 150], ['hnd_STANDBY', () => 'standby', 150],
  ];
  for (const [id, waiting, slack] of cases) {
    _test.reset();
    _test.setLocalSlackMs(slack);
    const fake = fakeDb({ active: () => [..._test.gates.values()], waiting, due: () => Date.now() >= T });
    const { ws, s } = await personOn(fake, id, 400);
    T = Date.parse(_test.gates.get('sbx_A')!.input_at!);
    type(ws, 1, id);
    await Bun.sleep(300);
    expect(guestMethods(s)).toEqual([]);
    expect(fake.checks()).toBeGreaterThanOrEqual(2);
    await Bun.sleep(300);
    expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
    const n = fake.checks();
    await Bun.sleep(400);
    expect(fake.checks()).toBe(n);
  }
});

test('the bound is the database\'s clock: a person\'s process whose clock is ahead keeps the input held until the database says input_at has passed', async () => {
  let due = false;
  const fake = fakeDb({ active: () => [..._test.gates.values()], waiting: () => 1, due: () => due });
  // This process's clock already reads past input_at; the database's does not.
  const { ws, s } = await personOn(fake, 'hnd_CLOCK', -1000);
  expect(type(ws, 1, 'a')).toBe(true);
  await Bun.sleep(320);
  expect(guestMethods(s)).toEqual([]);
  due = true;
  await Bun.sleep(200);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
});

test('a record read before input_at was written, and no poll lands after: the check reads the row\'s own times and opens the input', async () => {
  const writtenAt = new Date().toISOString(), inputAt = new Date(Date.now() + 8500).toISOString();
  const fake = fakeDb({ waiting: () => 0, times: () => ({ written_at: writtenAt, input_at: inputAt }) });
  const { ws, s } = await personOn(fake, 'hnd_LATE', 600_000, { written_at: undefined });
  // The poll fails from here on: only the check can tell.
  _test.setPollDb({ execute: (q: SQL) => (/live\.acks/.test(dialect.sqlToQuery(q).sql) ? fake.execute(q) : Promise.reject(new Error('down'))) });
  type(ws, 1, 'a');
  await Bun.sleep(40);
  expect(guestMethods(s)).toEqual([[1, 'Input.insertText']]);
  expect(fake.checks()).toBe(1);
  // The page is told the row's input_at.
  const told = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.method === 'Platinum.handoffStarted').at(-1);
  expect(told.params.input_at).toBe(inputAt);
  expect(_test.gates.get('sbx_A')?.written_at).toBe(writtenAt);
});

test('a poll: an ack write first after a pause, then the read, then its ack; the read counts (lastReadAt) only once its ack commits', async () => {
  let fail = false;
  const rec = handoff({ id: 'hnd_POLL' });
  const fake = fakeDb({ active: () => [rec], ack: (k) => { if (fail && k === 'read') throw new Error('the database did not answer'); } });
  _test.setPolling(true);
  _test.setPollDb(fake);
  // Never written: the row first; the GC, after the poll, off its path.
  await _test.pollOnce();
  await _test.tidied();
  expect(fake.log).toEqual(['ack:mark', 'poll', 'ack:read', 'ack-gc']);
  const first = _test.lastReadAt();
  expect(first).toBeGreaterThan(0);
  // A second right after: within ACK_GAP_MS of the last ack, no write before the read.
  fake.log.length = 0;
  await Bun.sleep(5);
  await _test.pollOnce();
  expect(fake.log).toEqual(['poll', 'ack:read']);
  // The ack write fails: the read's handoffs hold all the same, but the read does not count.
  _test.gates.clear();
  fail = true;
  const before = _test.lastReadAt();
  await Bun.sleep(5);
  await _test.pollOnce();
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_POLL');
  expect(_test.lastReadAt()).toBe(before);
  // After a pause: the row is written first again.
  fail = false;
  fake.log.length = 0;
  _test.setAckSentAt(Date.now() - _test.ACK_GAP_MS);
  await _test.pollOnce();
  expect(fake.log.slice(0, 3)).toEqual(['ack:mark', 'poll', 'ack:read']);
  expect(_test.lastReadAt()).toBeGreaterThan(before);
});

test('a read counts on the database\'s clock: an ack write that waits longer than ACK_GAP_MS before it runs (a lock, retries) still lets the read after it count', async () => {
  const fake = fakeDb({ active: () => [], ackBefore: (k) => (k === 'mark' ? Bun.sleep(_test.ACK_GAP_MS + 500) : undefined) });
  _test.setPolling(true);
  _test.setPollDb(fake);
  await _test.pollOnce();
  expect(fake.log.slice(0, 3)).toEqual(['ack:mark', 'poll', 'ack:read']);
  expect(_test.lastReadAt()).toBeGreaterThan(0);
  expect(_test.fenced()).toBe(false);
}, 15_000);

test('a read that begins ACK_GAP_MS or more after the last ack write (its answer was that slow) does not count: its handoffs hold, it is acked', async () => {
  const rec = handoff({ id: 'hnd_SLOW' });
  // The write before the read ran at once, but its answer took longer than ACK_GAP_MS to come back.
  const fake = fakeDb({ active: () => [rec], ack: (k) => (k === 'mark' ? Bun.sleep(_test.ACK_GAP_MS + 100) : undefined) });
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.setLastReadAt(1234);
  await _test.pollOnce();
  expect(fake.log.slice(0, 3)).toEqual(['ack:mark', 'poll', 'ack:read']);
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_SLOW');
  expect(_test.lastReadAt()).toBe(1234);
  // The next one, right after its ack: counts.
  await _test.pollOnce();
  expect(_test.lastReadAt()).toBeGreaterThan(1234);
}, 10_000);

test('an answer that is not strictly the primary\'s (a standby, or an unreadable flag) is a failed poll', async () => {
  for (const standby of [true, 'f', null, undefined]) {
    _test.reset();
    _test.setPolling(true);
    _test.setPollDb(fakeDb({ active: () => [handoff({ id: 'hnd_STBY' })], pollRow: () => ({ standby }) }));
    _test.setLastReadAt(1234);
    await _test.pollOnce();
    expect(_test.lastReadAt()).toBe(1234);
    expect(_test.gates.size).toBe(0);
  }
});

test('what a poll does after its ack is off its path: expiry, ends and revokes that never answer hold up no poll, and come one round at a time', async () => {
  const fake = fakeDb({ active: () => [handoff({ id: 'hnd_OLD', sandbox_id: 'sbx_X', expires_at: new Date(Date.now() - 1000).toISOString() })], tidy: () => new Promise(() => {}) });
  const { ws } = await personOn(fake, 'hnd_GONE');
  void ws;
  _test.setAcked();
  // hnd_GONE is in `gates` but not read active (ended elsewhere); hnd_OLD is past its timeout.
  for (let i = 0; i < 3; i++) {
    const before = _test.lastReadAt();
    await Bun.sleep(2);
    await Promise.race([_test.pollOnce(), Bun.sleep(500).then(() => { throw new Error('the poll waited for what comes after it'); })]);
    expect(_test.lastReadAt()).toBeGreaterThan(before);
  }
  // One round, stuck on its first statement (the read of the fitted ones, whose windows go back before the
  // expiry): once for every handoff, nothing more.
  expect(fake.log.filter((k) => k.startsWith('expire'))).toEqual(['expire-fitted']);
  expect(fake.log.filter((k) => k === 'ended' || k === 'revoked').length).toBe(0);
});

test('expiry and the ended check are one statement each, however many handoffs', async () => {
  const many = Array.from({ length: 300 }, (_, i) => handoff({ id: `hnd_M${i}`, sandbox_id: `sbx_M${i}` }));
  const expired = Array.from({ length: 300 }, (_, i) => handoff({ id: `hnd_E${i}`, sandbox_id: `sbx_E${i}`, expires_at: new Date(Date.now() - 1000).toISOString() }));
  // Every one of the 300 in `gates` reads as completed.
  const fake = fakeDb({ active: () => expired,
    tidy: (tag) => (tag === 'ended' ? many.map((h) => ({ key: `browser.handoff.${h.sandbox_id}`, value: { ...h, status: 'done' } })) : []) });
  _test.setPolling(true);
  _test.setPollDb(fake);
  for (const h of many) _test.gates.set(h.sandbox_id, h);
  await _test.pollOnce();
  await _test.tidied();
  expect(fake.log.filter((k) => k === 'expire').length).toBe(1);
  expect(fake.log.filter((k) => k === 'ended').length).toBe(1);
  expect(_test.gates.size).toBe(0);
});

test('the watchdog: a statement that never settles (a silent socket) drops its client; the next poll opens a new one, and the ack check never waits on the poll\'s', async () => {
  _test.setWatchdogMs(200);
  const made: string[] = [];
  const ended: string[] = [];
  const good = fakeDb({ waiting: () => 0 });
  _test.setRawDb((role) => {
    const n = made.push(role);
    // The first client of the poll's goes silent.
    const silent = role === 'poll' && made.filter((r) => r === 'poll').length === 1;
    return { db: silent ? { execute: () => new Promise(() => {}) } : good, end: () => { ended.push(`${role}#${n}`); } };
  });
  _test.setPolling(true);
  const t0 = Date.now();
  await _test.pollOnce();
  expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(ended).toEqual(['poll#1']);
  expect(_test.lastReadAt()).toBe(0);
  // The queue is free and the next poll has a client of its own.
  await _test.pollOnce();
  expect(_test.lastReadAt()).toBeGreaterThan(0);
  expect(made.slice(0, 2)).toEqual(['poll', 'poll']);
  // A silent poll client does not hold up the ack check: it is on the other one.
  _test.setRawDb((role) => ({ db: role === 'poll' ? { execute: () => new Promise(() => {}) } : good, end: () => {} }));
  _test.setWatchdogMs(5000);
  void _test.pollOnce();
  const t1 = Date.now();
  expect((await _test.acksAllow('sbx_A', 'hnd_A')).allow).toBe(true);
  expect(Date.now() - t1).toBeLessThan(100);
});

test('idle: no CDP connection left clears lastReadAt and says idle; the next poll writes the row again before it reads', async () => {
  const fake = fakeDb();
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.markFresh();
  _test.setAcked();
  await _test.goIdle();
  expect(fake.log).toEqual(['ack:idle']);
  expect(_test.lastReadAt()).toBe(0);
  expect(_test.fenced()).toBe(true);
  expect(_test.ackedAt()).toBe(null);
  fake.log.length = 0;
  await _test.pollOnce();
  expect(fake.log.slice(0, 3)).toEqual(['ack:mark', 'poll', 'ack:read']);
  expect(_test.fenced()).toBe(false);
});

test('the fence: a cold process whose database does not answer opens the agent held, until a read lands', async () => {
  let release: () => void = () => {};
  const fake = fakeDb({ hold: new Promise<void>((r) => { release = r; }) });
  const { ws, s, client, openedMs } = await agentOn(fake);
  // ensureFresh waited for a read, then let the connection open: held, not refused.
  expect(openedMs).toBeGreaterThanOrEqual(1900);
  expect(_test.fenced()).toBe(true);
  expect(client.send(frameMsg(1))).toBe(1);
  expect(JSON.parse(s.toGuest.at(-1)!)).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 1 } });
  expect(client.send(consoleMsg)).toBe(1);
  expect(s.toClient).toEqual([]);
  // A command waits for a read (agentWaits), then, none landing, is refused as fenced.
  _test.setAgentWaitMs(150);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' }))).toBe(true);
  expect(s.toClient).toEqual([]);
  await Bun.sleep(300);
  expect(JSON.parse(s.toClient.at(-1)!).result.exceptionDetails.text).toBe('Runtime.evaluate is refused: this control plane cannot rule out that a person has control of this '
    + 'browser: it has no read of the handoffs yet (its database is not answering), so it holds every agent until a read lands; retry in a few seconds');
  // The stalled poll lands at last: its ack write ran when the database answered, and the read
  // right after it counts. The agent is let go.
  release();
  await _test.pollOnce();
  expect(_test.fenced()).toBe(false);
  client.send(frameMsg(2));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(2);
});

test('an agent that reconnects as this process goes idle waits for the read its connection starts, and is not refused (Prod 2026-12-05)', async () => {
  // Prod: a second connection within a second of the first one's close was refused
  // "Browser.setDownloadBehavior is refused: ... it has no read of the handoffs yet" (2 of 12).
  // The connect saw a fresh read (ensureFresh returned at once), then the poll timer found no socket
  // and went idle (lastReadAt 0) before the new socket was tracked.
  const fake = fakeDb({ ms: 20 });
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.markFresh();
  _test.setAcked();
  const { ws, s } = socket();
  await tagCdpSocket(ws.data);
  await _test.goIdle();
  expect(_test.fenced()).toBe(true);
  ws.data.wrapClient(ws);
  // Playwright's and agent-browser's connect sends these at once.
  expect(cdpMessage(ws, msg({ id: 1, method: 'Browser.getVersion' }))).toBe(true);
  expect(cdpMessage(ws, msg({ id: 2, method: 'Browser.setDownloadBehavior', params: { behavior: 'allowAndName', downloadPath: '/tmp', eventsEnabled: true } }))).toBe(true);
  expect(s.toClient).toEqual([]);
  await Bun.sleep(200);
  expect(_test.fenced()).toBe(false);
  // Both went on to the browser, in order, under the agent's own ids; nothing was refused.
  expect(s.toGuest.map((m) => [JSON.parse(m).id, JSON.parse(m).method])).toEqual([[1, 'Browser.getVersion'], [2, 'Browser.setDownloadBehavior']]);
  expect(s.toClient).toEqual([]);
  // Read now: the next command goes straight on.
  expect(cdpMessage(ws, msg({ id: 3, method: 'Browser.getVersion' }))).toBe(false);
});

test('a first read slower than the connect\'s own 2 s wait: the agent opens fenced, and its commands wait for that read instead of being refused', async () => {
  // A process's first read opens its own database client: it can outlast ensureFresh's 2 s.
  const fake = fakeDb({ ms: 900 });
  const { ws, s, openedMs } = await agentOn(fake);
  expect(openedMs).toBeGreaterThanOrEqual(1900);
  expect(_test.fenced()).toBe(true);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Browser.setDownloadBehavior', params: { behavior: 'default' } }))).toBe(true);
  expect(s.toClient).toEqual([]);
  // The read (an ack write, the read, its ack: 3 x 0.9 s) lands; the command goes on.
  await Bun.sleep(1500);
  expect(_test.fenced()).toBe(false);
  expect(s.toGuest.map((m) => JSON.parse(m).method)).toContain('Browser.setDownloadBehavior');
  expect(s.toClient).toEqual([]);
});

test('a read that shows a handoff holds the waiting commands under it, never lets them through unjudged', async () => {
  const fake = fakeDb({ ms: 20, active: () => [handoff({ block: 'all' })] });
  _test.setPolling(true);
  _test.setPollDb(fake);
  const { ws, s } = socket();
  _test.setAgentWaitMs(1000);
  await tagCdpSocket(ws.data);
  await _test.goIdle();
  ws.data.wrapClient(ws);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Runtime.evaluate', params: { expression: 'document.cookie' } }))).toBe(true);
  await Bun.sleep(200);
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_A');
  expect(s.toGuest.filter((m) => JSON.parse(m).method === 'Runtime.evaluate')).toEqual([]);
  expect(JSON.stringify(JSON.parse(s.toClient.at(-1)!))).toContain('a person has control of this browser (handoff hnd_A)');
});

test('no fence before FENCE_AFTER_MS (8 s): a process whose reads stop landing keeps its agents for 8 s after the last one was sent, then holds them', async () => {
  expect(_test.FENCE_AFTER_MS).toBe(8000);
  const { s, client } = await agentOn(fakeDb());
  expect(_test.fenced()).toBe(false);
  // A hiccup: the last read that landed was sent 7.9 s ago. Free.
  _test.setLastReadAt(Date.now() - 7900);
  client.send(frameMsg(1));
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Page.screencastFrame');
  client.send(consoleMsg);
  expect(JSON.parse(s.toClient.at(-1)!).method).toBe('Runtime.consoleAPICalled');
  await Bun.sleep(150);
  // An outage: past 8 s, held, whatever this process knows of handoffs (none).
  const n = s.toClient.length;
  expect(client.send(frameMsg(2))).toBe(1);
  expect(client.send(consoleMsg)).toBe(1);
  expect(s.toClient.length).toBe(n);
  // A failed read changes nothing; one that lands lifts it.
  _test.setPollDb(fakeDb({ fail: true }));
  await _test.pollOnce();
  expect(_test.fenced()).toBe(true);
  _test.setPollDb(fakeDb());
  await _test.pollOnce();
  expect(_test.fenced()).toBe(false);
  client.send(frameMsg(3));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(3);
});

test('the fence: a read counts from when it was sent, not when it landed; a handoff in it holds as itself', async () => {
  const rec = handoff({ id: 'hnd_READ', block: 'all' });
  _test.setAcked();
  const sent = Date.now();
  const { ws, s } = await agentOn(fakeDb({ active: () => [rec], ms: 300 }));
  expect(_test.lastReadAt()).toBeGreaterThanOrEqual(sent);
  expect(_test.lastReadAt()).toBeLessThan(sent + 100);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' }))).toBe(true);
  expect(JSON.parse(s.toClient.at(-1)!).result.exceptionDetails.text).toContain('a person has control of this browser (handoff hnd_READ)');
});

// ── held input: order, a moving pointer, a replaced handoff ──────────────────────────────────

test('once input is held, every later command waits behind it (a detach cannot overtake the keys), but the screencast\'s acks', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 100).toISOString() }));
  attached(openLive(ws, s));
  // Watching before any input is not held.
  cdpMessage(ws, msg({ id: 1, method: 'Page.captureScreenshot', params: {}, sessionId: 'S' }));
  type(ws, 2, 'secret');
  cdpMessage(ws, msg({ id: 3, method: 'Target.detachFromTarget', params: { sessionId: 'S' } }));
  cdpMessage(ws, msg({ id: 4, method: 'Page.screencastFrameAck', params: { sessionId: 7 }, sessionId: 'S' }));
  expect(guestMethods(s)).toEqual([[1, 'Page.captureScreenshot'], [4, 'Page.screencastFrameAck']]);
  await Bun.sleep(150);
  expect(guestMethods(s)).toEqual([[1, 'Page.captureScreenshot'], [4, 'Page.screencastFrameAck'], [2, 'Input.insertText'], [3, 'Target.detachFromTarget']]);
});

test('a moving pointer while input is held: consecutive mouse moves are one (the last), answered as done, and never fill the queue', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 200).toISOString() }));
  attached(openLive(ws, s));
  const move = (id: number, x: number) => cdpMessage(ws, msg({ id, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x, y: 1 }, sessionId: 'S' }));
  let id = 0;
  // 8.5 s of a 120 Hz pointer around two keys: over a thousand moves.
  for (let i = 0; i < 600; i++) move(++id, i);
  cdpMessage(ws, msg({ id: ++id, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'a' }, sessionId: 'S' }));
  const key1 = id;
  for (let i = 0; i < 600; i++) move(++id, 1000 + i);
  type(ws, ++id, 'b');
  const key2 = id;
  const errors = s.toClient.map((m) => JSON.parse(m)).filter((m) => m.error);
  expect(errors).toEqual([]);
  // Every move that was replaced is answered as done.
  expect(s.toClient.map((m) => JSON.parse(m)).filter((m) => m.result && !m.error).length).toBe(1198);
  await Bun.sleep(260);
  const sent = s.toGuest.map((m) => JSON.parse(m));
  expect(sent.map((m) => [m.id, m.method, m.params.x ?? m.params.key ?? m.params.text])).toEqual([
    [600, 'Input.dispatchMouseEvent', 599], [key1, 'Input.dispatchKeyEvent', 'a'], [key1 + 600, 'Input.dispatchMouseEvent', 1599], [key2, 'Input.insertText', 'b'],
  ]);
});

test('a handoff replaced by another, its end missed (between reads): its pages are told it ended, its own link closes, its held input is refused', async () => {
  const own = socket(), viewer = socket();
  await tagCdpSocket(own.ws.data, link({ m: 'control', k: 'lvl_H', h: 'hnd_FIRST' }));
  await tagCdpSocket(viewer.ws.data, link({ m: 'control', k: 'lvl_V' }));
  attached(openLive(own.ws, own.s));
  attached(openLive(viewer.ws, viewer.s));
  _test.started(handoff({ id: 'hnd_FIRST', input_at: new Date(Date.now() + 60_000).toISOString() }));
  type(viewer.ws, 1, 'held');
  _test.started(handoff({ id: 'hnd_SECOND', input_at: new Date(Date.now() + 60_000).toISOString() }));
  const told = viewer.s.toClient.map((m) => JSON.parse(m));
  const endedAt = told.findIndex((m) => m.method === 'Platinum.handoffEnded' && m.params.id === 'hnd_FIRST');
  const startedAt = told.findIndex((m) => m.method === 'Platinum.handoffStarted' && m.params.id === 'hnd_SECOND');
  expect(endedAt).toBeGreaterThan(-1);
  expect(startedAt).toBeGreaterThan(endedAt);
  expect(told.find((m) => m.id === 1).error.message).toContain('the handoff it waited for (hnd_FIRST) ended before it took control');
  expect(own.s.closed).toEqual([1000, 'handoff done']);
  expect(viewer.s.closed).toBeUndefined();
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_SECOND');
});

// ── follow-ups: a lagging ended check, a dropped connection, a replaced handoff, a drag, a gone row ──

test('the ended check answered by anything but the primary ends nothing: the round is skipped', async () => {
  for (const standby of [true, null]) {
    _test.reset();
    const fake = fakeDb({ active: () => [], endedStandby: () => standby,
      tidy: (tag) => (tag === 'ended' ? [{ key: 'browser.handoff.sbx_A', value: { ...handoff({ id: 'hnd_LAGEND' }), status: 'done' } }] : []) });
    _test.setPolling(true);
    _test.setPollDb(fake);
    _test.gates.set('sbx_A', handoff({ id: 'hnd_LAGEND' }));
    await _test.pollOnce();
    await _test.tidied();
    expect(fake.log).toContain('ended');
    expect(_test.gates.get('sbx_A')?.id).toBe('hnd_LAGEND');
  }
});

test('the ended check never ends a handoff a later poll read active', async () => {
  const h = handoff({ id: 'hnd_LATER' });
  let reads = 0;
  let answer: () => void = () => {};
  const late = new Promise<void>((r) => { answer = r; });
  // The first poll's read misses it (a lagging read); its ended check answers only after the next poll read it active.
  const fake = fakeDb({ active: () => (reads++ === 0 ? [] : [h]),
    tidy: async (tag) => { if (tag !== 'ended') return []; await late; return [{ key: 'browser.handoff.sbx_A', value: { ...h, status: 'done' } }]; } });
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.gates.set('sbx_A', h);
  await _test.pollOnce();
  await Bun.sleep(5);
  await _test.pollOnce();
  answer();
  await _test.tidied();
  expect(_test.gates.get('sbx_A')?.id).toBe('hnd_LATER');
});

test('the watchdog dropped the poll\'s connection: the next poll goes at once, on a new one, not at the next tick', async () => {
  _test.setWatchdogMs(150);
  let polls = 0;
  const good = fakeDb();
  _test.setRawDb((role) => ({ db: role === 'poll' && ++polls === 1 ? { execute: () => new Promise(() => {}) } : good, end: () => {} }));
  _test.setPolling(true);
  const t0 = Date.now();
  await _test.pollOnce();
  expect(_test.lastReadAt()).toBe(0);
  // Nobody asks for another poll: it runs by itself.
  for (let i = 0; i < 50 && !_test.lastReadAt(); i++) await Bun.sleep(5);
  expect(_test.lastReadAt()).toBeGreaterThan(0);
  expect(Date.now() - t0).toBeLessThan(500);
  expect(polls).toBe(2);
});

test('a replaced handoff is reported as it really ended: the new row keeps it (previous)', async () => {
  const viewer = socket();
  await tagCdpSocket(viewer.ws.data, link({ m: 'control', k: 'lvl_V' }));
  attached(openLive(viewer.ws, viewer.s));
  _test.started(handoff({ id: 'hnd_FAILED' }));
  _test.started(handoff({ id: 'hnd_NEXT', previous: { id: 'hnd_FAILED', status: 'failed', note: 'could not log in', ended_at: '2026-12-04T10:00:00.000Z' } }));
  const end = viewer.s.toClient.map((m) => JSON.parse(m)).find((m) => m.method === 'Platinum.handoffEnded');
  expect(end.params).toEqual({ id: 'hnd_FAILED', status: 'failed', note: 'could not log in' });
});

test('a drag while input is held keeps every point: mouse moves with a button down are never merged', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ m: 'control' }));
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() + 100).toISOString() }));
  attached(openLive(ws, s));
  const mouse = (id: number, type: string, x: number, extra: object) =>
    cdpMessage(ws, msg({ id, method: 'Input.dispatchMouseEvent', params: { type, x, y: 1, ...extra }, sessionId: 'S' }));
  mouse(1, 'mousePressed', 0, { button: 'left', buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 5; i++) mouse(1 + i, 'mouseMoved', i * 10, { button: 'none', buttons: 1 });
  mouse(7, 'mouseReleased', 60, { button: 'left', buttons: 0, clickCount: 1 });
  await Bun.sleep(150);
  expect(s.toGuest.map((m) => [JSON.parse(m).params.type, JSON.parse(m).params.x])).toEqual([
    ['mousePressed', 0], ['mouseMoved', 10], ['mouseMoved', 20], ['mouseMoved', 30], ['mouseMoved', 40], ['mouseMoved', 50], ['mouseReleased', 60],
  ]);
});

test('the check says the row is no longer this handoff\'s: what waited is refused, and this process\'s clock never lets it go', async () => {
  _test.setLocalSlackMs(100);
  const fake = fakeDb({ active: () => [..._test.gates.values()], waiting: () => 1, mine: () => false });
  const { ws, s } = await personOn(fake, 'hnd_TAKEN', 200);
  type(ws, 1, 'secret');
  await Bun.sleep(500);
  expect(s.toGuest).toEqual([]);
  const refused = s.toClient.map((m) => JSON.parse(m)).find((m) => m.id === 1);
  expect(refused.error.message).toContain('the handoff it waited for (hnd_TAKEN) ended before it took control; it was not sent');
});

// ── shutdown: gracefulShutdown retires the relay (server.ts) ─────────────────────────────────

test('shutdown: retireLiveRelay holds every agent from that moment, for good; the row says idle, after a poll in flight', async () => {
  let release: () => void = () => {};
  const fake = fakeDb({ hold: new Promise<void>((r) => { release = r; }) });
  _test.setPolling(true);
  _test.setPollDb(fake);
  _test.markFresh();
  _test.setAcked();
  const { ws, s } = socket();
  await tagCdpSocket(ws.data);
  const client = ws.data.wrapClient(ws);
  client.send(frameMsg(1));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(1);
  // A poll in flight (its statements held), then the shutdown.
  const inflight = _test.pollOnce();
  const retired = retireLiveRelay(5_000);
  const n = s.toClient.length;
  expect(client.send(frameMsg(2))).toBe(1);
  expect(client.send(consoleMsg)).toBe(1);
  expect(s.toClient.length).toBe(n);
  expect(cdpMessage(ws, msg({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'S' }))).toBe(true);
  expect(JSON.parse(s.toClient.at(-1)!).result.exceptionDetails.text).toBe('Runtime.evaluate is refused: this control plane cannot rule out that a person has '
    + 'control of this browser: it is shutting down and no longer reads the handoffs, so it holds every agent; retry in a few seconds');
  // The poll lands, its read sent in time: it does not count. The idle note goes after its ack.
  release();
  await inflight;
  expect(await retired).toBe(true);
  expect(fake.log.filter((k) => k === 'ack:idle').length).toBe(1);
  expect(fake.log.indexOf('ack:idle')).toBeGreaterThan(fake.log.indexOf('ack:read'));
  expect(_test.fenced()).toBe(true);
  // No more reads: not from a poll, nor a new connection (which opens held).
  await _test.tidied();
  const before = fake.log.length;
  await _test.pollOnce();
  const other = socket();
  await tagCdpSocket(other.ws.data);
  other.ws.data.wrapClient(other.ws);
  expect(fake.log.length).toBe(before);
  expect(client.send(frameMsg(3))).toBe(1);
  expect(_test.fenced()).toBe(true);
});

test('shutdown on a database that does not answer: retireLiveRelay gives up at its bound and never throws; with no row it writes nothing', async () => {
  _test.setPolling(true);
  _test.setPollDb(fakeDb({ hold: new Promise<void>(() => {}) }));
  _test.setAcked();
  const t0 = Date.now();
  expect(await retireLiveRelay(200)).toBe(false);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  expect(Date.now() - t0).toBeLessThan(700);
  expect(_test.fenced()).toBe(true);
  // A write that fails: false, at once.
  _test.reset();
  _test.setPolling(true);
  _test.setPollDb(fakeDb({ fail: true }));
  _test.setAcked();
  const t1 = Date.now();
  expect(await retireLiveRelay(5_000)).toBe(false);
  expect(Date.now() - t1).toBeLessThan(500);
  // A process that never polled has no row: nothing to write, nothing waits for it.
  _test.reset();
  _test.setPolling(true);
  expect(await retireLiveRelay(200)).toBe(true);
  expect(_test.fenced()).toBe(true);
});

test('fenced, a handoff known here holds as block "all": it may have ended, and a stricter one started, since the last read', async () => {
  const { s, client } = await agentOn(fakeDb());
  _test.gates.set('sbx_A', handoff({ id: 'hnd_OLD', block: 'input' }));
  // Not fenced: block "input" lets frames and console messages through.
  client.send(frameMsg(1));
  expect(JSON.parse(s.toClient.at(-1)!).params.sessionId).toBe(1);
  _test.setLastReadAt(Date.now() - _test.FENCE_AFTER_MS - 100);
  const n = s.toClient.length;
  expect(client.send(frameMsg(2))).toBe(1);
  expect(client.send(consoleMsg)).toBe(1);
  expect(s.toClient.length).toBe(n);
});

test('gracefulShutdown retires the relay before it closes the live WebSockets, and waits for it (bounded) before the pools close', () => {
  const src = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('async function gracefulShutdown('), src.indexOf("process.on('SIGTERM'"));
  const retire = fn.indexOf('const liveRetired = retireLiveRelay(1_000);');
  const close = fn.indexOf("for (const ws of liveWS) { try { ws.close(1012, 'server restarting'); } catch {} }");
  const wait = fn.indexOf('await liveRetired;');
  const pools = fn.indexOf('sql.end(');
  expect(retire, 'gracefulShutdown does not retire the live relay').toBeGreaterThan(-1);
  expect(close).toBeGreaterThan(retire);
  expect(wait).toBeGreaterThan(close);
  expect(pools).toBeGreaterThan(wait);
  // One shutdown path: SIGTERM and SIGINT both reach it through gracefulShutdown, nothing else retires.
  expect(src).toMatch(/import \{[^}]*retireLiveRelay[^}]*\} from '\.\/browsers\/liveRelay';/);
  expect(src.match(/retireLiveRelay\(/g)?.length).toBe(1);
  expect(src).toContain("process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));");
});

// ── the display stream (rfbScope.ts) ────────────────────────────────────────

/** A display stream's socket: what reaches the guest and the viewer, as bytes. */
function screenSocket(sbx = 'sbx_A') {
  const s = { toGuest: [] as Uint8Array[], toClient: [] as (string | Uint8Array)[], closed: undefined as [number, string] | undefined };
  const data: any = {
    kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0,
    upstream: { readyState: WebSocket.OPEN, bufferedAmount: 0, send: (m: Uint8Array) => s.toGuest.push(m) },
  };
  const ws: any = {
    data, readyState: 1,
    send: (m: string | Uint8Array) => { s.toClient.push(m); return m.length; },
    close: (code: number, reason: string) => { s.closed = [code, reason]; ws.readyState = 3; },
    getBufferedAmount: () => 0,
  };
  return { ws, s };
}
const B = (...x: number[]) => Uint8Array.from(x);
const V = new TextEncoder().encode(RFB_VERSION);
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((a, x) => a + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const serverInit = () => { const b = new Uint8Array(24 + 7); const v = new DataView(b.buffer); v.setUint16(0, 1920); v.setUint16(2, 1080);
  b.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8], 4); v.setUint32(20, 7); b.set(new TextEncoder().encode('browser'), 24); return b; };
const key = (k: number, down = true) => { const b = new Uint8Array(8); b[0] = 4; b[1] = down ? 1 : 0; new DataView(b.buffer).setUint32(4, k); return b; };
const ptr = (mask: number, x: number, y: number) => { const b = new Uint8Array(6); const v = new DataView(b.buffer); b[0] = 5; b[1] = mask; v.setUint16(2, x); v.setUint16(4, y); return b; };
/** A display stream through its handshake, as noVNC and Xvnc make it. */
async function openScreen(mode: 'view' | 'control' | 'drive', over: Partial<LiveClaims> = {}) {
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: mode, ...over }), { screen: true });
  const guest = ws.data.wrapClient(ws);
  guest.send(V);
  cdpMessage(ws, V);
  guest.send(B(1, 1));
  cdpMessage(ws, B(1));
  guest.send(B(0, 0, 0, 0));
  cdpMessage(ws, B(0));
  guest.send(serverInit());
  s.toGuest.length = 0; s.toClient.length = 0;
  return { ws, s, guest };
}

test('a display stream: RFB both ways through the filter, the client\'s shared flag forced, never a CDP message', async () => {
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: 'view' }), { screen: true });
  const guest = ws.data.wrapClient(ws);
  expect(guest.send(V)).toBe(V.length);
  expect(cdpMessage(ws, V)).toBe(true);
  guest.send(B(2, 2, 1));
  expect(s.toClient.slice(-1)).toEqual([B(1, 1)]);
  cdpMessage(ws, B(1));
  guest.send(B(0, 0, 0, 0));
  cdpMessage(ws, B(0));
  expect(s.toGuest).toEqual([V, B(1), B(1)]);
  expect(s.toClient.every((m) => typeof m !== 'string')).toBe(true);
  expect(_test.sockets.has(ws)).toBe(true);
});

test('view and control streams carry pixels only: keys, pointer and clipboard never reach the guest; a guest text frame never reaches the viewer', async () => {
  for (const mode of ['view', 'control'] as const) {
    const { ws, s, guest } = await openScreen(mode);
    cdpMessage(ws, cat(key(0xff09), key(0xff09, false), key(0x61), key(0x61, false), ptr(4, 600, 600), ptr(0, 600, 600), ptr(1, 600, 600)));
    cdpMessage(ws, cat(B(6, 0, 0, 0, 0, 0, 0, 4), new TextEncoder().encode('pass')));
    expect(s.toGuest).toEqual([]);
    expect(s.closed).toBeUndefined();
    expect(guest.send('{"pt":"page","x":0,"y":0,"w":1920,"h":1080}')).toBe(1);
    expect(s.toClient).toEqual([]);
  }
});

test('the page\'s clipboard never reaches a viewer: the guest\'s ServerCutText is dropped, the bell beside it goes', async () => {
  const { s, guest } = await openScreen('control');
  const text = new TextEncoder().encode('copied secret');
  const cut = cat(B(3, 0, 0, 0), (() => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, text.length); return b; })(), text);
  // Split: the cut's header in one frame, its text and a Bell in the next.
  expect(guest.send(cut.subarray(0, 5))).toBe(1);
  guest.send(cat(cut.subarray(5), B(2)));
  expect(s.toClient).toEqual([B(2)]);
});

test('a text frame from the viewer, or a message type off the list, closes the stream', async () => {
  const a = await openScreen('control');
  cdpMessage(a.ws, '{"id":1,"method":"Runtime.evaluate","params":{"expression":"document.cookie"}}');
  expect(a.s.closed).toEqual([1003, 'display stream: RFB is binary']);
  expect(a.s.toGuest).toEqual([]);
  const b = await openScreen('control');
  cdpMessage(b.ws, B(255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
  expect(b.s.closed).toEqual([1008, 'display stream: client message type 255 is not allowed']);
  expect(b.s.toGuest).toEqual([]);
});

test('a display stream closes when its link is revoked, and when its handoff ends; another link\'s stays', async () => {
  const a = await openScreen('control', { k: 'lvl_R' });
  _test.revoked('sbx_A', 'lvl_R');
  expect(a.s.closed).toEqual([1008, 'live link revoked']);

  _test.gates.set('sbx_A', handoff());
  const own = await openScreen('control', { k: 'lvl_H', h: 'hnd_A' });
  const other = await openScreen('control', { k: 'lvl_O' });
  _test.ended(handoff({ status: 'done' }));
  expect(own.s.closed).toEqual([1000, 'handoff done']);
  expect(other.s.closed).toBeUndefined();
  // A stream carries RFB only: no Platinum.* text reaches it.
  expect(other.s.toClient.filter((m) => typeof m === 'string')).toEqual([]);
});

test('a display stream is never closed or blanked by a handoff that is not its own: it is the person\'s view, like a live link', async () => {
  _test.gates.set('sbx_A', handoff({ block: 'all' }));
  const { ws, s, guest } = await openScreen('control');
  cdpMessage(ws, B(3, 1, 0, 0, 0, 0, 7, 128, 4, 56));
  expect(s.toGuest).toEqual([B(3, 1, 0, 0, 0, 0, 7, 128, 4, 56)]);
  guest.send(B(2));
  expect(s.toClient).toEqual([B(2)]);
  expect(s.closed).toBeUndefined();
});

test('a browser whose display does not answer RFB (an older template) closes the stream', async () => {
  _test.setScreenGreetingMs(30);
  const { ws, s } = screenSocket();
  await tagCdpSocket(ws.data, link({ m: 'view' }), { screen: true });
  ws.data.wrapClient(ws);
  await Bun.sleep(80);
  expect(s.closed?.[0]).toBe(1011);
  // And a CDP endpoint answering in its place is not RFB either.
  const b = screenSocket();
  await tagCdpSocket(b.ws.data, link({ m: 'view' }), { screen: true });
  b.ws.data.wrapClient(b.ws).send(new TextEncoder().encode('{"id":1,"result":{}}'));
  expect(b.s.closed).toEqual([1011, 'display stream: the browser\'s display does not speak RFB 3.8']);
});

test('a stream opened for a drive link carries pixels only: its keys and pointer never reach the guest, even during a handoff', async () => {
  // liveUpgrade never opens one (a drive link has no display stream); were one opened, it is a control stream.
  const { ws, s } = await openScreen('drive');
  const fbur = B(3, 1, 0, 0, 0, 0, 7, 128, 4, 56);
  cdpMessage(ws, cat(key(0x61), ptr(1, 10, 10), key(0x61, false), ptr(0, 10, 10), fbur));
  expect(s.toGuest).toEqual([fbur]);
  _test.gates.set('sbx_A', handoff({ input_at: new Date(Date.now() - 1).toISOString() }));
  cdpMessage(ws, cat(key(0xffe3), key(0x74), ptr(4, 50, 50)));
  expect(s.toGuest).toEqual([fbur]);
  expect(s.closed).toBeUndefined();
});

test('a viewer\'s message over 64 KiB closes the stream and nothing of it reaches the guest; a flood of small ones closes it at the budget', async () => {
  const { ws, s } = await openScreen('view');
  const fbur = B(3, 1, 0, 0, 0, 0, 7, 128, 4, 56);
  cdpMessage(ws, new Uint8Array(SCREEN_MESSAGE_MAX + 1).fill(3));
  expect(s.toGuest).toEqual([]);
  expect(s.closed).toEqual([1009, `display stream: a message over ${SCREEN_MESSAGE_MAX} bytes`]);
  // 6,553 update requests in one 64 KiB message: the stream's first 2,000 messages go on (the handshake's
  // three among them), then it closes.
  const b = await openScreen('view', { k: 'lvl_2' });
  const many = new Uint8Array(Math.floor(SCREEN_MESSAGE_MAX / 10) * 10);
  for (let i = 0; i < many.length; i += 10) many.set(fbur, i);
  cdpMessage(b.ws, many);
  expect(b.s.toGuest.reduce((a, x) => a + x.length, 0)).toBe(1998 * 10);
  expect(b.s.closed).toEqual([1008, 'display stream: the viewer sent more than 2000 messages in a second']);
});

test('a flood from the display is parsed a slice at a time, in order, at later turns of the event loop, and closes at the budget', async () => {
  const { ws, s, guest } = await openScreen('view');
  // 200,000 Bells in one guest message: one slice now, the rest in later turns, never all at once.
  guest.send(new Uint8Array(200_000).fill(2));
  const first = s.toClient.reduce((a, x) => a + (x as Uint8Array).length, 0);
  expect(first).toBe(RFB_SLICE_STEPS);
  const total = () => s.toClient.reduce((a, x) => a + (x as Uint8Array).length, 0);
  for (let i = 0; i < 300 && total() < 200_000; i++) await Bun.sleep(10);
  // Every Bell, once all turns ran: under the 250,000 a second.
  expect(total()).toBe(200_000);
  expect(s.closed).toBeUndefined();
  // 300,000 more: over the budget in any one second, so closed.
  guest.send(new Uint8Array(300_000).fill(2));
  for (let i = 0; i < 300 && !s.closed; i++) await Bun.sleep(10);
  expect(s.closed).toEqual([1008, 'display stream: the display sent more than 250000 parts in a second']);
});

test('switching display streaming off closes the open streams of that org at the next poll; another org\'s stay', async () => {
  __setConfigValueForTest(K.BROWSER_DISPLAY_STREAM, true);
  try {
    const a = await openScreen('view', { o: 'org_A' });
    const b = await openScreen('view', { o: 'org_B', k: 'lvl_B' });
    _test.closeStreamsOff();
    expect([a.s.closed, b.s.closed]).toEqual([undefined, undefined]);
    __setConfigValueForTest(K.ORG_OVERRIDES, { org_A: { browserDisplayStream: false } });
    _test.closeStreamsOff();
    expect(a.s.closed).toEqual([1008, 'display stream: display streaming is off']);
    expect(b.s.closed).toBeUndefined();
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    __setConfigValueForTest(K.BROWSER_DISPLAY_STREAM, undefined);
  }
});

test('the display stream\'s path opens for a live link only: a preview token there is refused, in any spelling', () => {
  const req = (path: string, host = '3000-01kxa0000000000000000000aa.sbx.example', headers: Record<string, string> = {}) =>
    new Request(`https://${host}${path}`, { headers: { host, upgrade: 'websocket', ...headers } });
  for (const p of ['/.pt/screen?t=preview.sig', '/.pt/screen', '/.PT/screen?t=x', '/.pt/%73creen?t=x', '/x/%2e%70%74/screen?t=x', '/.pt%2fscreen?t=x', '/a/.pt']) {
    const r = screenRefusal(req(p, undefined, { 'x-pt-token': 'preview.sig' }));
    expect(r?.status).toBe(404);
    expect(r?.headers.get('x-pt-edge-verdict')).toBe('live-screen-needs-live-link');
  }
  // CDP paths, another port, and a live token (liveUpgrade's to judge) are not this check's.
  expect(screenRefusal(req('/devtools/browser/x?t=preview.sig'))).toBeNull();
  expect(screenRefusal(req('/?t=preview.sig'))).toBeNull();
  expect(screenRefusal(req('/.pt/screen?t=p', '8080-01kxa0000000000000000000aa.sbx.example'))).toBeNull();
  expect(screenRefusal(req('/.pt/screen?t=lv1.a.b'))).toBeNull();
  expect(screenPathLike('/.ptx/screen')).toBe(false);
  expect(screenPathLike('/apt/screen')).toBe(false);
});

test('Platinum.getLiveInfo says whether the browser streams its display', async () => {
  for (const display of [true, false]) {
    const { ws, s } = socket();
    await tagCdpSocket(ws.data, link(), { display });
    openLive(ws, s);
    cdpMessage(ws, msg({ id: 7, method: 'Platinum.getLiveInfo' }));
    expect(JSON.parse(s.toClient.at(-1)!).result.screen).toBe(display);
  }
});
