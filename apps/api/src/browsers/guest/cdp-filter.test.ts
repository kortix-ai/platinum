// The restricted-CDP frame filter (cdp-filter.cjs) on its own: which commands reach Chromium,
// what a refused one answers, what is cut from Chromium's events, and the WebSocket relay over
// real sockets (a fake Chromium on one side, a raw client on the other).

import { afterEach, expect, test } from 'bun:test';
import { createServer, connect, type Socket } from 'node:net';

type Verdict = { forward?: string; reply?: string };
type Sessions = Map<string, { type?: string; url?: string }>;
const filter = require('./cdp-filter.cjs') as {
  command(text: string, sessions: Sessions): Verdict;
  event(text: string, sessions: Sessions): string | null;
  relay(client: Socket, upstream: Socket, head: Buffer, log?: (...a: unknown[]) => void): void;
  METHODS: Set<string>;
  MAX_CLIENT_MESSAGE: number;
};

// Sessions on web pages, as their attach announced them.
const web: Sessions = new Map([['S', { type: 'page', url: 'https://a.example/' }], ['S1', { type: 'iframe', url: 'https://b.example/' }]]);
const cmd = (m: object, sessions: Sessions = web) => filter.command(JSON.stringify(m), sessions);
const ev = (m: object | string, sessions: Sessions = new Map()) => filter.event(typeof m === 'string' ? m : JSON.stringify(m), sessions);
const refusal = (v: Verdict) => (v.reply ? JSON.parse(v.reply) : null);

// What Playwright 1.65.2 connectOverCDP and Puppeteer 26.0.0 connect sent through a logging relay
// against Chromium 159 for connect plus goto, click, fill, type, press, select, check, hover,
// evaluate, content, screenshots, aria snapshot, frame click, setInputFiles (a buffer), drag and
// drop, wheel, viewport, dialog, route fulfill and continue, response bodies, goBack, reload,
// pdf, download, new page, init script, exposeFunction, newContext and newCDPSession (2026-12-02).
const CLIENT_METHODS = `Accessibility.getFullAXTree Audits.enable Browser.getVersion Browser.getWindowForTarget
  Browser.setDownloadBehavior Browser.setWindowBounds DOM.describeNode DOM.getBoxModel DOM.getContentQuads DOM.getFrameOwner
  DOM.resolveNode DOM.scrollIntoViewIfNeeded Emulation.setDeviceMetricsOverride Emulation.setEmulatedMedia
  Emulation.setFocusEmulationEnabled Emulation.setTouchEmulationEnabled Emulation.setUserAgentOverride Fetch.continueRequest
  Fetch.disable Fetch.enable Fetch.fulfillRequest IO.close IO.read Input.dispatchDragEvent Input.dispatchKeyEvent
  Input.dispatchMouseEvent Input.insertText Input.setInterceptDrags Inspector.enable Log.enable Network.deleteCookies
  Network.enable Network.getResponseBody Network.setCacheDisabled Network.setCookies Page.addScriptToEvaluateOnNewDocument
  Page.captureScreenshot Page.createIsolatedWorld Page.enable Page.getFrameTree Page.getLayoutMetrics Page.getNavigationHistory
  Page.handleJavaScriptDialog Page.navigate Page.navigateToHistoryEntry Page.printToPDF Page.reload Page.setFontFamilies
  Page.setLifecycleEventsEnabled Performance.enable Runtime.addBinding Runtime.callFunctionOn Runtime.enable Runtime.evaluate
  Runtime.getProperties Runtime.releaseObject Runtime.runIfWaitingForDebugger Storage.clearCookies Storage.setCookies
  Target.attachToBrowserTarget Target.attachToTarget Target.closeTarget Target.createBrowserContext Target.createTarget
  Target.detachFromTarget Target.disposeBrowserContext Target.getBrowserContexts Target.getTargetInfo Target.setAutoAttach
  Target.setDiscoverTargets WebMCP.enable`.split(/\s+/);
// The dashboard's live view (apps/web BrowsersTab.tsx) and the CAPTCHA tooling's needs.
const LIVE_VIEW = ['Target.setDiscoverTargets', 'Target.getTargets', 'Target.getTargetInfo', 'Target.attachToTarget', 'Target.detachFromTarget',
  'Page.startScreencast', 'Page.stopScreencast', 'Page.screencastFrameAck', 'Page.captureScreenshot', 'Page.bringToFront',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Runtime.evaluate', 'DOM.getDocument', 'DOM.getBoxModel', 'Page.getFrameTree'];

// Every method that hands out the cookie jar, stored site data, request bodies, the guest's
// files, or a channel this filter does not read.
const CREDENTIAL_EXPORT = [
  'Network.getCookies', 'Network.getAllCookies', 'Storage.getCookies', 'Network.getRequestPostData',
  'DOMStorage.enable', 'DOMStorage.getDOMStorageItems', 'IndexedDB.requestData', 'IndexedDB.requestDatabaseNames', 'IndexedDB.getMetadata',
  'CacheStorage.requestCacheNames', 'CacheStorage.requestEntries', 'CacheStorage.requestCachedResponse',
  'Page.captureSnapshot', 'Page.getCookies', 'Page.setDownloadBehavior', 'Network.loadNetworkResource', 'Network.replayXHR',
  'Storage.getTrustTokens', 'Storage.getStorageKey', 'Network.enableDeviceBoundSessions',
  'Target.exposeDevToolsProtocol', 'Target.sendMessageToTarget', 'Target.setRemoteLocations', 'Target.openDevTools',
  'Target.getDevToolsTarget', 'Target.autoAttachRelated', 'Tethering.bind', 'Browser.executeBrowserCommand',
  'Browser.getBrowserCommandLine', 'Extensions.getStorageItems', 'Extensions.loadUnpacked', 'Tracing.start',
  'HeapProfiler.takeHeapSnapshot', 'Memory.getDOMCounters', 'DOM.setFileInputFiles', 'DOM.getFileInfo', 'IO.resolveBlob',
  'WebAuthn.getCredentials', 'Autofill.trigger', 'ServiceWorker.enable', 'SystemInfo.getInfo', 'Schema.getDomains',
];

test('every method that exports credentials is answered with a CDP error and never forwarded', () => {
  for (const method of CREDENTIAL_EXPORT) {
    const v = cmd({ id: 7, method, params: {}, sessionId: 'S1' });
    expect(v.forward).toBeUndefined();
    const r = refusal(v);
    expect(r).toEqual({ id: 7, error: { code: -32601, message: `${method} is refused: this browser was created with cdp_access "restricted"` }, sessionId: 'S1' });
  }
});

test('what Playwright, Puppeteer, the live view and CAPTCHA tooling send is forwarded unchanged', () => {
  for (const method of [...CLIENT_METHODS, ...LIVE_VIEW]) {
    const params = method === 'Page.navigate' ? { url: 'https://example.com/' }
      : method === 'Target.attachToTarget' ? { targetId: 'T', flatten: true }
      : method === 'Target.setAutoAttach' ? { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }
      : method === 'DOM.getDocument' ? { depth: -1, pierce: true } : {};
    const m = { id: 1, method, params, sessionId: 'S' };
    expect(cmd(m)).toEqual({ forward: JSON.stringify(m) });
  }
});

test('navigation goes to the web, data: or a blank page only', () => {
  for (const url of ['https://a.example/x', 'http://127.0.0.1:8080/', 'HTTPS://A.EXAMPLE', 'data:text/html,<p>x', 'about:blank', 'about:blank#top']) {
    expect(cmd({ id: 1, method: 'Page.navigate', params: { url } }).forward).toBeDefined();
    expect(cmd({ id: 1, method: 'Target.createTarget', params: { url } }).forward).toBeDefined();
  }
  expect(cmd({ id: 1, method: 'Target.createTarget', params: {} }).forward).toBeDefined();
  for (const url of ['file:///var/lib/platinum-browser/profile/Default/Cookies', ' file:///etc/passwd', 'FILE:///etc/passwd',
    'chrome://settings', 'about:settings', 'about:version', 'devtools://devtools/bundled/inspector.html', 'view-source:https://a.example',
    'chrome-extension://x/y', 'javascript:alert(1)', 'blob:https://a.example/1', 'filesystem:https://a.example/x', 7, null]) {
    for (const method of ['Page.navigate', 'Target.createTarget']) {
      const r = refusal(cmd({ id: 2, method, params: { url } }));
      expect(r.error.code).toBe(-32602);
      expect(r.id).toBe(2);
    }
  }
});

test('parameters that reach past the page are refused', () => {
  const refused = [
    ['Target.attachToTarget', { targetId: 'T' }], ['Target.attachToTarget', { targetId: 'T', flatten: false }],
    ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false }],
    ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/var/lib/platinum-browser/profile/Default/Cookies'], dragOperationsMask: 1 } }],
    ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: 'x', dragOperationsMask: 1 } }],
    ['Fetch.continueRequest', { requestId: 'r', url: 'file:///etc/passwd' }],
  ] as const;
  for (const [method, params] of refused) expect(refusal(cmd({ id: 3, method, params })).error.code).toBe(-32602);
  const allowed = [
    ['Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false }],
    ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [{ mimeType: 'text/plain', data: 'x' }], dragOperationsMask: 1 } }],
    ['Input.dispatchDragEvent', { type: 'drop', x: 1, y: 1, data: { items: [], files: [], dragOperationsMask: 1 } }],
    ['Fetch.continueRequest', { requestId: 'r', url: 'https://a.example/' }], ['Fetch.continueRequest', { requestId: 'r' }],
  ] as const;
  for (const [method, params] of allowed) expect(cmd({ id: 3, method, params }).forward).toBeDefined();
});

test('Chromium gets the message as checked: a duplicate key or an escape cannot smuggle a method', () => {
  // JSON.parse keeps the last of two keys; Chromium's parser might not, so only the parsed object goes on.
  expect(refusal(filter.command('{"id":1,"method":"Runtime.evaluate","method":"Network.getAllCookies"}', web)).error.code).toBe(-32601);
  expect(filter.command('{"id":1,"method":"Network.getAllCookies","method":"Runtime.evaluate","params":{}}', web))
    .toEqual({ forward: '{"id":1,"method":"Runtime.evaluate","params":{}}' });
  expect(refusal(filter.command('{"id":1,"method":"Network.getAll\\u0043ookies"}', web)).error.code).toBe(-32601);
  expect(refusal(filter.command('{"id":1,"meth\\u006fd":"Storage.getCookies"}', web)).error.code).toBe(-32601);
  expect(refusal(cmd({ id: 1, method: 'Runtime.evaluate.Network.getAllCookies' })).error.code).toBe(-32601);
  expect(refusal(cmd({ id: 1, method: '__proto__' })).error.code).toBe(-32601);
});

test('a session on one of Chromium\'s own pages takes no command but its release', () => {
  const sessions: Sessions = new Map();
  const attach = (sessionId: string, type: string, url: string) =>
    ev({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId: `T-${sessionId}`, type, url }, waitingForDebugger: true } }, sessions);
  for (const [sid, type, url] of [['ntp', 'page', 'chrome://newtab/'], ['popup', 'browser_ui', 'chrome://omnibox-popup.top-chrome/'],
    ['ext', 'service_worker', 'chrome-extension://abc/background.js'], ['dt', 'page', 'devtools://devtools/bundled/inspector.html'],
    ['untrusted', 'iframe', 'chrome-untrusted://new-tab-page/one-google-bar'], ['file', 'page', 'file:///etc/passwd'],
    ['wv', 'webview', 'https://a.example/'], ['blobui', 'worker', 'blob:chrome://newtab/1']] as const) {
    attach(sid, type, url);
    for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.navigate', 'Page.reload', 'Input.dispatchMouseEvent', 'DOM.getDocument', 'Page.addScriptToEvaluateOnNewDocument']) {
      const r = refusal(cmd({ id: 1, method, params: { url: 'https://a.example/' }, sessionId: sid }, sessions));
      expect(r.error.message).toContain('which is not a web page');
    }
    expect(cmd({ id: 2, method: 'Runtime.runIfWaitingForDebugger', sessionId: sid }, sessions).forward).toBeDefined();
  }
  for (const [sid, type, url] of [['page', 'page', 'https://a.example/'], ['blank', 'page', 'about:blank'], ['new', 'page', ''],
    ['frame', 'iframe', 'http://127.0.0.1:8080/x'], ['data', 'page', 'data:text/html,x'], ['w', 'worker', 'blob:https://a.example/1'],
    ['sw', 'service_worker', 'https://a.example/sw.js'], ['br', 'browser', ''], ['srcdoc', 'iframe', 'about:srcdoc']] as const) {
    attach(sid, type, url);
    expect(cmd({ id: 3, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: sid }, sessions).forward).toBeDefined();
  }
  // A session this connection never saw announced, or one that went away, takes nothing.
  expect(refusal(cmd({ id: 4, method: 'Runtime.evaluate', sessionId: 'never' }, sessions)).error.code).toBe(-32001);
  expect(refusal(cmd({ id: 4, method: 'Runtime.evaluate', sessionId: 5 }, sessions)).error.code).toBe(-32001);
  ev({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } }, sessions);
  expect(refusal(cmd({ id: 5, method: 'Runtime.evaluate', sessionId: 'page' }, sessions)).error.code).toBe(-32001);
});

test('malformed messages are answered, never forwarded', () => {
  const cases: [string, number, number][] = [
    ['not json', 0, -32700], ['', 0, -32700], ['[1,2]', 0, -32600], ['null', 0, -32600], ['"x"', 0, -32600],
    ['{"method":"Runtime.evaluate"}', 0, -32600], ['{"id":1.5,"method":"Runtime.evaluate"}', 0, -32600],
    ['{"id":"1","method":"Runtime.evaluate"}', 0, -32600], ['{"id":4,"method":7}', 4, -32600],
    ['{"id":5,"method":"Runtime.evaluate","params":[1]}', 5, -32602], ['{"id":6,"method":"Runtime.evaluate","params":"x"}', 6, -32602],
  ];
  for (const [text, id, code] of cases) {
    const v = filter.command(text, web);
    expect(v.forward).toBeUndefined();
    expect(refusal(v)).toMatchObject({ id, error: { code } });
  }
});

const SECRET = 'sid=s3cr3t-session-value';
test('cookie-bearing fields are cut from Network, Fetch and Audits events', () => {
  const extraReq = { method: 'Network.requestWillBeSentExtraInfo', sessionId: 'S', params: {
    requestId: '1', headers: { Cookie: SECRET, 'User-Agent': 'x', authorization: 'Basic dTpw' },
    associatedCookies: [{ blockedReasons: [], cookie: { name: 'sid', value: 's3cr3t-session-value', httpOnly: true } }],
    connectTiming: { requestTime: 1 } } };
  const out = JSON.parse(ev((extraReq))!);
  expect(out).toEqual({ method: 'Network.requestWillBeSentExtraInfo', sessionId: 'S', params: { requestId: '1', headers: { 'User-Agent': 'x' }, connectTiming: { requestTime: 1 } } });

  const extraRes = { method: 'Network.responseReceivedExtraInfo', params: {
    requestId: '1', statusCode: 200, headers: { 'Set-Cookie': `${SECRET}; HttpOnly`, 'content-type': 'text/html' },
    headersText: `HTTP/1.1 200 OK\r\nSet-Cookie: ${SECRET}\r\n`, blockedCookies: [{ cookieLine: SECRET, blockedReasons: ['SameSiteLax'] }],
    exemptedCookies: [{ cookie: { name: 'sid', value: 's3cr3t-session-value' } }], cookiePartitionKey: { topLevelSite: 'https://a.example' } } };
  const res = ev((extraRes))!;
  expect(res).not.toContain('s3cr3t');
  expect(JSON.parse(res).params).toEqual({ requestId: '1', statusCode: 200, headers: { 'content-type': 'text/html' }, cookiePartitionKey: { topLevelSite: 'https://a.example' } });

  const sent = { method: 'Network.requestWillBeSent', params: { requestId: '2', request: { url: 'https://a.example/login', method: 'POST',
    headers: { Authorization: 'Bearer tok', Accept: '*/*' }, postData: 'user=a&password=hunter2', hasPostData: true,
    postDataEntries: [{ bytes: 'dXNlcj1h' }] }, redirectResponse: { requestHeaders: { cookie: SECRET }, headersText: 'x' } } };
  const s = JSON.parse(ev((sent))!);
  expect(s.params.request).toEqual({ url: 'https://a.example/login', method: 'POST', headers: { Accept: '*/*' }, hasPostData: true });
  expect(s.params.redirectResponse).toEqual({ requestHeaders: {} });

  const paused = { method: 'Fetch.requestPaused', params: { requestId: 'f', request: { url: 'https://a.example/', headers: { Cookie: SECRET } },
    responseStatusCode: 200, responseHeaders: [{ name: 'Set-Cookie', value: SECRET }, { name: 'set-cookie', value: SECRET }, { name: 'Content-Type', value: 'text/html' }] } };
  const p = JSON.parse(ev((paused))!);
  expect(p.params.request.headers).toEqual({});
  expect(p.params.responseHeaders).toEqual([{ name: 'Content-Type', value: 'text/html' }]);

  const ws = { method: 'Network.webSocketHandshakeResponseReceived', params: { requestId: 'w', response: { status: 101,
    headers: { Upgrade: 'websocket' }, requestHeaders: { Cookie: SECRET }, requestHeadersText: `GET / HTTP/1.1\r\nCookie: ${SECRET}` } } };
  expect(ev((ws))).not.toContain('s3cr3t');

  const issue = { method: 'Audits.issueAdded', params: { issue: { code: 'CookieIssue', details: { cookieIssueDetails: {
    cookie: { name: 'sid', path: '/', domain: 'a.example' }, rawCookieLine: SECRET, cookieWarningReasons: ['WarnSameSiteUnspecifiedCrossSiteContext'] } } } } };
  expect(JSON.parse(ev((issue))!).params.issue.details.cookieIssueDetails).toEqual({ cookieWarningReasons: ['WarnSameSiteUnspecifiedCrossSiteContext'] });

  expect(ev(({ method: 'Target.receivedMessageFromTarget', params: { sessionId: 'x', message: '{}' } }))).toBeNull();
});

test('every other message passes as Chromium sent it, the same text', () => {
  for (const m of [
    { method: 'Page.screencastFrame', params: { data: 'AAAA', sessionId: 1, metadata: {} } },
    { id: 4, result: { result: { type: 'string', value: 'a=1; b=2' } } },
    { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: 'Network.x {"cookie":1}' }] } },
    { method: 'Network.loadingFinished', params: { requestId: '1', timestamp: 1, encodedDataLength: 2 } },
  ]) {
    const text = JSON.stringify(m);
    expect(ev(text)).toBe(text);
  }
  expect(ev('not json')).toBe('not json');
});

// ── the relay, over real sockets ────────────────────────────────────────────

/** A WebSocket frame built here, not with the module's own encoder. */
function wsFrame(op: number, payload: Buffer | string, o: { mask?: boolean; fin?: boolean; rsv?: number } = {}): Buffer {
  const p = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const n = p.length;
  const len = n < 126 ? Buffer.from([n]) : n < 65536 ? Buffer.from([126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(9); b[0] = 127; b.writeBigUInt64BE(BigInt(n), 1); return b; })();
  const b0 = Buffer.from([(o.fin === false ? 0 : 0x80) | (o.rsv ?? 0) | op]);
  if (!o.mask) return Buffer.concat([b0, len, p]);
  len[0] |= 0x80;
  const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const body = Buffer.from(p.map((x, i) => x ^ key[i & 3]));
  return Buffer.concat([b0, len, key, body]);
}
/** Frames read off a buffer (unmasked as needed). */
function readFrames(buf: Buffer): { op: number; fin: boolean; masked: boolean; payload: Buffer }[] {
  const out = [];
  let i = 0;
  while (i + 2 <= buf.length) {
    const b0 = buf[i], b1 = buf[i + 1];
    let n = b1 & 127, off = i + 2;
    if (n === 126) { n = buf.readUInt16BE(off); off += 2; } else if (n === 127) { n = Number(buf.readBigUInt64BE(off)); off += 8; }
    const masked = !!(b1 & 0x80);
    const key = masked ? buf.subarray(off, off + 4) : null;
    if (masked) off += 4;
    if (off + n > buf.length) break;
    const payload = Buffer.from(buf.subarray(off, off + n));
    if (key) for (let j = 0; j < payload.length; j++) payload[j] ^= key[j & 3];
    out.push({ op: b0 & 15, fin: !!(b0 & 0x80), masked, payload });
    i = off + n;
  }
  return out;
}

const open: Socket[] = [];
afterEach(() => { for (const s of open.splice(0)) s.destroy(); });
/** Two connected sockets. */
async function pair(): Promise<[Socket, Socket]> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  const accepted = new Promise<Socket>((r) => srv.once('connection', r));
  const a = connect(port, '127.0.0.1');
  const b = await accepted;
  srv.close();
  await new Promise((r) => a.once('connect', r));
  open.push(a, b);
  return [a, b];
}
/** Collects what a socket receives. */
const sink = (s: Socket) => { const got: Buffer[] = []; s.on('data', (d) => got.push(Buffer.from(d))); return { all: () => Buffer.concat(got), closed: new Promise((r) => s.once('close', r)) }; };
const until = async (f: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await Bun.sleep(5); return f(); };
const ANSWER = 'HTTP/1.1 101 WebSocket Protocol Handshake\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n';

/** A client, the proxy's two ends with the relay between them, and a fake Chromium. */
async function rig(head: Buffer = Buffer.alloc(0), answer = ANSWER) {
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  const logs: string[] = [];
  filter.relay(proxyClient, proxyUp, head, (...a) => logs.push(a.join(' ')));
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(answer);
  await until(() => atClient.all().length >= answer.length);
  return { client, chromium, atClient, atChromium, logs, framesAtClient: () => readFrames(atClient.all().subarray(answer.length)), framesAtChromium: () => readFrames(atChromium.all()) };
}

test('relay: an allowed command reaches Chromium masked, a refused one is answered to the client only', async () => {
  const r = await rig();
  expect(r.atClient.all().toString()).toBe(ANSWER);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Storage.getCookies', params: {} }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1 && r.framesAtClient().length >= 1);
  await Bun.sleep(50);
  const up = r.framesAtChromium();
  expect(up).toHaveLength(1);
  expect(up[0].masked).toBe(true);
  expect(JSON.parse(up[0].payload.toString())).toEqual({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' } });
  const back = r.framesAtClient();
  expect(back).toHaveLength(1);
  expect(back[0].masked).toBe(false);
  expect(JSON.parse(back[0].payload.toString()).error.message).toContain('Storage.getCookies is refused');
});

test('relay: a fragmented client message is joined before it is judged', async () => {
  const r = await rig();
  const text = JSON.stringify({ id: 9, method: 'Network.getAllCookies' });
  r.client.write(Buffer.concat([wsFrame(1, text.slice(0, 10), { mask: true, fin: false }), wsFrame(9, 'p', { mask: true }),
    wsFrame(0, text.slice(10, 20), { mask: true, fin: false }), wsFrame(0, text.slice(20), { mask: true })]));
  await until(() => r.framesAtClient().length >= 1);
  await Bun.sleep(50);
  // The ping goes on to Chromium; the joined message is refused.
  expect(r.framesAtChromium().map((f) => f.op)).toEqual([9]);
  expect(JSON.parse(r.framesAtClient()[0].payload.toString())).toMatchObject({ id: 9, error: { code: -32601 } });
});

test('relay: a client binary message is judged like text', async () => {
  const r = await rig();
  r.client.write(wsFrame(2, JSON.stringify({ id: 3, method: 'Network.getCookies' }), { mask: true }));
  r.client.write(wsFrame(2, JSON.stringify({ id: 4, method: 'Browser.getVersion' }), { mask: true }));
  await until(() => r.framesAtClient().length >= 1 && r.framesAtChromium().length >= 1);
  expect(JSON.parse(r.framesAtClient()[0].payload.toString()).id).toBe(3);
  expect(r.framesAtChromium()[0]).toMatchObject({ op: 1 });
  expect(JSON.parse(r.framesAtChromium()[0].payload.toString())).toEqual({ id: 4, method: 'Browser.getVersion' });
});

test('relay: large and binary Chromium frames pass byte for byte; a cookie event is cut', async () => {
  const r = await rig();
  // A 6 MiB screenshot answer (64-bit length), written in small pieces.
  const big = Buffer.from(JSON.stringify({ id: 5, result: { data: 'A'.repeat(6 * 1024 * 1024) } }));
  const bigFrame = wsFrame(1, big);
  for (let i = 0; i < bigFrame.length; i += 65536) r.chromium.write(bigFrame.subarray(i, i + 65536));
  const bin = wsFrame(2, Buffer.from([0, 1, 2, 255]));
  r.chromium.write(bin);
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: '1', headers: { Cookie: SECRET } } })));
  await until(() => r.framesAtClient().length >= 3, 10_000);
  const got = r.framesAtClient();
  expect(got[0].payload.equals(big)).toBe(true);
  expect(r.atClient.all().subarray(ANSWER.length, ANSWER.length + bigFrame.length).equals(bigFrame)).toBe(true);
  expect(got[1]).toMatchObject({ op: 2 });
  expect([...got[1].payload]).toEqual([0, 1, 2, 255]);
  expect(JSON.parse(got[2].payload.toString())).toEqual({ method: 'Network.requestWillBeSentExtraInfo', params: { requestId: '1', headers: {} } });
});

test('relay: a session is judged by the target its attach announced', async () => {
  const r = await rig();
  for (const [sessionId, url] of [['N', 'chrome://newtab/'], ['W', 'https://a.example/']]) {
    r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId: sessionId, type: 'page', url }, waitingForDebugger: false } })));
  }
  await until(() => r.framesAtClient().length >= 2);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'chrome.send' }, sessionId: 'N' }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'W' }), { mask: true }));
  await until(() => r.framesAtClient().length >= 3 && r.framesAtChromium().length >= 1);
  await Bun.sleep(50);
  expect(JSON.parse(r.framesAtClient()[2].payload.toString())).toMatchObject({ id: 1, sessionId: 'N', error: { code: -32601 } });
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([2]);
});

test('relay: a large client command passes whole', async () => {
  const r = await rig();
  const m = { id: 6, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: `/*${'x'.repeat(300_000)}*/` } };
  r.client.write(wsFrame(1, JSON.stringify(m), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1);
  expect(JSON.parse(r.framesAtChromium()[0].payload.toString())).toEqual(m);
});

test('relay: what the client sent with its upgrade request is filtered too', async () => {
  const r = await rig(wsFrame(1, JSON.stringify({ id: 1, method: 'Storage.getCookies' }), { mask: true }));
  await until(() => r.framesAtClient().length >= 1);
  expect(JSON.parse(r.framesAtClient()[0].payload.toString()).error.code).toBe(-32601);
  expect(r.framesAtChromium()).toHaveLength(0);
});

for (const [name, bytes, chromiumSide] of [
  ['an unmasked client frame', wsFrame(1, '{"id":1,"method":"Browser.getVersion"}'), false],
  ['a client frame with an RSV bit (compressed)', wsFrame(1, 'x', { mask: true, rsv: 0x40 }), false],
  ['a client message over the size limit', Buffer.concat([Buffer.from([0x81, 0xff]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(256 * 1024 * 1024 + 1)); return b; })(), Buffer.alloc(4)]), false],
  ['an unknown opcode', wsFrame(3, 'x', { mask: true }), false],
  ['a continuation with no message', wsFrame(0, 'x', { mask: true }), false],
  ['a masked Chromium frame', wsFrame(1, '{}', { mask: true }), true],
] as const) {
  test(`relay: ${name} closes both sockets`, async () => {
    const r = await rig();
    (chromiumSide ? r.chromium : r.client).write(bytes);
    expect(await Promise.race([Promise.all([r.atClient.closed, r.atChromium.closed]).then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
    expect(r.logs.join('\n')).toContain('restricted CDP: closing a connection');
  });
}

test('relay: a handshake answer that agrees to an extension closes both sockets', async () => {
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  filter.relay(proxyClient, proxyUp, Buffer.alloc(0));
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(ANSWER.replace('\r\n\r\n', '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n'));
  expect(await Promise.race([Promise.all([atClient.closed, atChromium.closed]).then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
  expect(atClient.all().length).toBe(0);
});
