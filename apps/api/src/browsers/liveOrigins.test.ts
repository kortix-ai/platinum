// A live link limited to origins, on the control plane's side (liveOrigins.ts, liveScope.ts
// policyFor, liveRelay.ts limitUpstream and the guard's handshake, live.ts token), on fake sockets:
// what the link's own commands become, which tabs it shows, and that it never runs unlimited.
// The guest's half (guest/origin-guard.cjs) has its own tests and the real-browser e2e
// (live.origins.e2e.test.ts); the HTTP surface is browserLive.int.test.ts.

import { beforeEach, expect, test } from 'bun:test';
import { _test, cdpMessage, limitUpstream, tagCdpSocket } from './liveRelay';
import { POLICIES, policyFor } from './liveScope';
import { originLimit } from './liveOrigins';
import { mintLiveToken, readLiveToken, type LiveClaims } from './live';

process.env.PREVIEW_TOKEN_SECRET ??= 'live-origins-test-secret';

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
const RULES = ['https://www.example.com', 'https://*.example.org'];
const link = (over: Partial<LiveClaims> = {}): LiveClaims => ({
  s: 'sbx_A', b: 'brw_A', o: 'org_a', m: 'drive', k: 'lvl_A', g: 0, x: Math.floor(Date.now() / 1000) + 600, a: RULES, ...over,
});
const msg = (m: object) => JSON.stringify(m);
const methods = (s: Sent) => s.toGuest.map((m) => JSON.parse(m).method);
const answers = (s: Sent) => s.toClient.map((m) => JSON.parse(m)).filter((m) => m.id !== undefined);
/** The guest's first message on a limited link, then the relay's own discovery answered. */
function openGuarded(ws: any, s: Sent, origins: unknown = RULES) {
  const client = ws.data.wrapClient(ws);
  client.send(msg({ method: 'Platinum.originGuard', params: { origins } }));
  const d = s.toGuest.findIndex((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  if (d >= 0) { const id = JSON.parse(s.toGuest[d]!).id; s.toGuest.splice(d, 1); client.send(msg({ id, result: {} })); }
  return client;
}

beforeEach(() => { _test.reset(); _test.setPolling(false); });

test('the link\'s own navigation and new tab go only to an allowed origin or a blank page', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = openGuarded(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://www.example.com/' } } }));
  const go = [
    'https://www.example.com/login', 'https://sso.example.org/x', 'https://example.org/', 'about:blank',
  ];
  const refused = [
    'https://evil.example/', 'https://example.com/', 'http://www.example.com/', 'https://www.example.com:8443/',
    'data:text/html,<a href=https://evil.example>x</a>', 'javascript:location="https://evil.example"',
    'blob:https://www.example.com/0b7e', 'file:///etc/passwd', 'chrome://settings', 'https://www.example.com.evil.example/',
  ];
  let id = 0;
  for (const url of [...go, ...refused]) cdpMessage(ws, msg({ id: ++id, method: 'Page.navigate', params: { url }, sessionId: 'S' }));
  for (const url of [...go, ...refused]) cdpMessage(ws, msg({ id: ++id, method: 'Target.createTarget', params: { url } }));
  const sent = s.toGuest.map((m) => JSON.parse(m)).filter((m) => ['Page.navigate', 'Target.createTarget'].includes(m.method));
  expect(sent.map((m) => m.params.url)).toEqual([...go, ...go]);
  const errors = answers(s).filter((a) => a.error);
  expect(errors).toHaveLength(refused.length * 2);
  for (const e of errors) expect(e.error.message).toContain('limited to its allowed origins (https://www.example.com, https://*.example.org)');
});

test('a history step only to an entry on an allowed origin; no Alt or Meta key (the browser\'s own shortcuts); a drop only of allowed URLs', async () => {
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = openGuarded(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://www.example.com/' } } }));
  // The history the browser answered to this connection.
  cdpMessage(ws, msg({ id: 1, method: 'Page.getNavigationHistory', params: {}, sessionId: 'S' }));
  client.send(msg({ id: 1, sessionId: 'S', result: { currentIndex: 1, entries: [{ id: 7, url: 'https://evil.example/' }, { id: 8, url: 'https://www.example.com/' }, { id: 9, url: 'https://www.example.com/next' }] } }));
  cdpMessage(ws, msg({ id: 2, method: 'Page.navigateToHistoryEntry', params: { entryId: 7 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 3, method: 'Page.navigateToHistoryEntry', params: { entryId: 9 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 4, method: 'Page.navigateToHistoryEntry', params: { entryId: 99 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 5, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'ArrowLeft', modifiers: 1 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 6, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: '[', modifiers: 4 }, sessionId: 'S' }));
  cdpMessage(ws, msg({ id: 7, method: 'Input.dispatchKeyEvent', params: { type: 'keyDown', key: 'A', modifiers: 8 }, sessionId: 'S' }));
  const drop = (url: string, id: number) => cdpMessage(ws, msg({ id, method: 'Input.dispatchDragEvent', sessionId: 'S',
    params: { type: 'drop', x: 5, y: 5, data: { items: [{ mimeType: 'text/uri-list', data: url }], dragOperationsMask: 1 } } }));
  drop('https://evil.example/', 8);
  drop('https://www.example.com/a', 9);
  const sent = s.toGuest.map((m) => JSON.parse(m)).filter((m) => m.id >= 2).map((m) => m.id);
  expect(sent).toEqual([3, 7, 9]);
  expect(answers(s).filter((a) => a.error).map((a) => a.id)).toEqual([2, 4, 5, 6, 8]);
});

test('a tab off the allowed origins shows nothing and takes no input; on them it does', async () => {
  const pol = policyFor('drive', RULES)!;
  const shows = (type: string, url: string) => pol.webTarget!({ type, url } as any);
  expect(shows('page', 'https://www.example.com/x')).toBe(true);
  expect(shows('page', 'about:blank')).toBe(true);
  expect(shows('page', 'https://evil.example/')).toBe(false);
  expect(shows('page', 'data:text/html,x')).toBe(false);
  expect(shows('page', 'blob:https://evil.example/1')).toBe(false);
  expect(shows('page', 'blob:https://www.example.com/1')).toBe(true);
  // A frame inside an allowed page is the page's (a captcha, an SSO widget).
  expect(shows('iframe', 'https://captcha.example.net/')).toBe(true);
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  const client = openGuarded(ws, s);
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'E', targetInfo: { targetId: 'TE', type: 'page', url: 'https://evil.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1 }, sessionId: 'E' }));
  cdpMessage(ws, msg({ id: 2, method: 'Input.insertText', params: { text: 'secret' }, sessionId: 'E' }));
  expect(methods(s)).not.toContain('Input.dispatchMouseEvent');
  expect(methods(s)).not.toContain('Input.insertText');
});

test('the link never runs unlimited: nothing goes on until the guest names exactly its rules, and anything else first closes it', async () => {
  // A guest whose proxy predates the guard answers discovery first.
  let { ws, s } = socket();
  await tagCdpSocket(ws.data, link());
  cdpMessage(ws, msg({ id: 1, method: 'Page.navigate', params: { url: 'https://www.example.com/' }, sessionId: 'S' }));
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.find((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  client.send(msg({ id: JSON.parse(d!).id, result: {} }));
  expect(s.closed?.[0]).toBe(1011);
  expect(s.closed?.[1]).toContain('cannot limit a live link to origins');
  expect(methods(s)).not.toContain('Page.navigate');
  // A guest that names other (wider) rules.
  ({ ws, s } = socket());
  await tagCdpSocket(ws.data, link());
  openGuarded(ws, s, ['https://*.example.com']);
  expect(s.closed?.[0]).toBe(1011);
  // Its own rules: the held navigation goes on once discovery is answered.
  ({ ws, s } = socket());
  await tagCdpSocket(ws.data, link());
  cdpMessage(ws, msg({ id: 1, method: 'Target.createTarget', params: { url: 'https://www.example.com/' } }));
  expect(methods(s)).not.toContain('Target.createTarget');
  openGuarded(ws, s);
  expect(s.closed).toBeUndefined();
  expect(methods(s)).toContain('Target.createTarget');
});

test('an unlimited link and the agent are untouched by any of it', async () => {
  expect(policyFor('drive')).toBe(POLICIES.drive);
  expect(policyFor('control')).toBe(POLICIES.control);
  expect(policyFor('drive', ['https://example.com/path'])).toBeUndefined();
  const { ws, s } = socket();
  await tagCdpSocket(ws.data, link({ a: undefined }));
  const client = ws.data.wrapClient(ws);
  const d = s.toGuest.find((m) => JSON.parse(m).method === 'Target.setDiscoverTargets');
  client.send(msg({ id: JSON.parse(d!).id, result: {} }));
  client.send(msg({ method: 'Target.attachedToTarget', params: { sessionId: 'S', targetInfo: { targetId: 'T', type: 'page', url: 'https://a.example/' } } }));
  cdpMessage(ws, msg({ id: 1, method: 'Page.navigate', params: { url: 'https://b.example/' }, sessionId: 'S' }));
  expect(s.closed).toBeUndefined();
  expect(methods(s)).toContain('Page.navigate');
});

test('the upstream asks the guest for the link\'s rules only, whatever the client put in the query', () => {
  const u = new URL('wss://9222-sbx.example/devtools/browser/x?t=tok&pt_origins=https://*.com&PT_Origins=x');
  limitUpstream(u, link());
  expect(u.searchParams.getAll('pt_origins')).toEqual([RULES.join(',')]);
  expect([...u.searchParams.keys()].filter((k) => k.toLowerCase() === 'pt_origins')).toEqual(['pt_origins']);
  const plain = new URL('wss://9222-sbx.example/devtools/browser/x?t=tok&pt_origins=https://evil.example');
  limitUpstream(plain, link({ a: undefined }));
  expect(plain.searchParams.has('pt_origins')).toBe(false);
});

test('the rules ride in the signed token, and a token whose rules are not rules is no token', () => {
  const t = mintLiveToken(link());
  expect(readLiveToken(t)?.a).toEqual(RULES);
  expect(readLiveToken(mintLiveToken(link({ a: ['https://example.com/login'] })))).toBeNull();
  expect(readLiveToken(mintLiveToken(link({ a: [] })))).toBeNull();
  expect(readLiveToken(mintLiveToken(link({ a: undefined })))?.a).toBeUndefined();
});

test('allowed origins become rules: exact by default, the registrable site with allow_subdomains', () => {
  expect(originLimit(['https://WWW.LinkedIn.com/', 'https://www.linkedin.com'])).toEqual({
    allowed_origins: ['https://www.linkedin.com'], allow_subdomains: false, origin_rules: ['https://www.linkedin.com'],
  });
  expect(originLimit(['https://www.linkedin.com', 'https://accounts.google.com', 'https://login.microsoftonline.com:443'], true).origin_rules)
    .toEqual(['https://*.linkedin.com', 'https://*.google.com', 'https://*.microsoftonline.com']);
  // A site on a private suffix is that site; an IP keeps its exact origin.
  expect(originLimit(['https://acme.github.io'], true).origin_rules).toEqual(['https://*.acme.github.io']);
  expect(originLimit(['https://93.184.215.14:8443'], true).origin_rules).toEqual(['https://93.184.215.14:8443']);
  for (const bad of [['https://github.io'], ['https://co.uk']]) expect(() => originLimit(bad, true)).toThrow('public suffix');
});
