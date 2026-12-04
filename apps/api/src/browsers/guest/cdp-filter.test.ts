// The restricted-CDP frame filter (cdp-filter.cjs) on its own: which commands reach Chromium,
// what a refused one answers, what is cut from Chromium's events, and the WebSocket relay over
// real sockets (a fake Chromium on one side, a raw client on the other).

import { afterEach, expect, test } from 'bun:test';
import { createServer, connect, type Socket } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';

type Verdict = { forward?: string; reply?: string };
type Target = { targetId?: string; type?: string; url?: string };
type Sessions = Map<string, Target>;
type State = { sessions: Sessions; targets: Map<string, Target>; history: Map<string, Map<number, string>>; asked: Map<string, number>; paused: Map<string, string>; requests: Map<string, string> };
type Watch = (port: number, onReady: () => void, onLost: (why: string) => void) => { targets: Map<string, Target>; close(): void };
const filter = require('./cdp-filter.cjs') as {
  command(text: string, sessions: Sessions, st?: State): Verdict;
  event(text: string, sessions: Sessions, st?: State): string | null;
  historyAnswer(text: string, st: State): void;
  newState(sessions?: Sessions): State;
  relay(client: Socket, upstream: Socket, head: Buffer, log?: (...a: unknown[]) => void, opts?: { watch?: Watch; prove?: () => Promise<boolean> }): void;
  webUrl(u: unknown): boolean;
  METHODS: Set<string>;
  MAX_CLIENT_MESSAGE: number;
  DOWNLOAD_DIR: string;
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
  // The history step names an entry the session was shown, as goBack does after getNavigationHistory.
  const st = filter.newState(web);
  st.history.set('S', new Map([[3, 'https://example.com/before']]));
  // Bodies are read for requests the session's Network events named (Playwright and Puppeteer enable Network first).
  st.requests.set('S R1', 'https://example.com/app.js');
  for (const method of [...CLIENT_METHODS, ...LIVE_VIEW]) {
    const params = method === 'Page.navigate' ? { url: 'https://example.com/' }
      : method === 'Network.getResponseBody' ? { requestId: 'R1' }
      : method === 'Target.attachToTarget' ? { targetId: 'T', flatten: true }
      : method === 'Target.setAutoAttach' ? { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }
      : method === 'Page.navigateToHistoryEntry' ? { entryId: 3 }
      : method === 'DOM.getDocument' ? { depth: -1, pierce: true } : {};
    const m = { id: 1, method, params, sessionId: 'S' };
    expect(filter.command(JSON.stringify(m), web, st)).toEqual({ forward: JSON.stringify(m) });
  }
});

test('navigation goes to the web, data: or a blank page only', () => {
  for (const url of ['https://a.example/x', 'http://93.184.215.14:8080/', 'HTTPS://A.EXAMPLE', 'data:text/html,<p>x', 'about:blank', 'about:blank#top', 'http://[2606:4700::1]/']) {
    expect(cmd({ id: 1, method: 'Page.navigate', params: { url } }).forward).toBeDefined();
    expect(cmd({ id: 1, method: 'Target.createTarget', params: { url } }).forward).toBeDefined();
  }
  expect(cmd({ id: 1, method: 'Target.createTarget', params: {} }).forward).toBeDefined();
  for (const url of ['file:///var/lib/platinum-browser/profile/Default/Cookies', ' file:///etc/passwd', 'FILE:///etc/passwd',
    'chrome://settings', 'about:settings', 'about:version', 'devtools://devtools/bundled/inspector.html', 'view-source:https://a.example',
    'chrome-extension://x/y', 'javascript:alert(1)', 'blob:https://a.example/1', 'filesystem:https://a.example/x', 7, null, 'http://127.0.0.1:8080/', 'https://']) {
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
    ['wv', 'webview', 'https://a.example/'], ['blobui', 'worker', 'blob:chrome://newtab/1'],
    // The guest itself: Chromium's DevTools origin, loopback, a private network.
    ['devtools-origin', 'page', 'http://127.0.0.1:9222/json/version'], ['loop', 'iframe', 'http://127.0.0.1:8080/x'],
    ['lan', 'page', 'http://10.0.0.5/'], ['blobloop', 'worker', 'blob:http://localhost:9222/1']] as const) {
    attach(sid, type, url);
    for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Page.navigate', 'Page.reload', 'Input.dispatchMouseEvent', 'DOM.getDocument', 'Page.addScriptToEvaluateOnNewDocument']) {
      const r = refusal(cmd({ id: 1, method, params: { url: 'https://a.example/' }, sessionId: sid }, sessions));
      expect(r.error.message).toContain('which is not a web page');
    }
    expect(cmd({ id: 2, method: 'Runtime.runIfWaitingForDebugger', sessionId: sid }, sessions).forward).toBeDefined();
  }
  for (const [sid, type, url] of [['page', 'page', 'https://a.example/'], ['blank', 'page', 'about:blank'], ['new', 'page', ''],
    ['frame', 'iframe', 'http://93.184.215.14:8080/x'], ['data', 'page', 'data:text/html,x'], ['w', 'worker', 'blob:https://a.example/1'],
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

// ── review fixes (#3914): the guest as a destination, targets as they are now, history,
// rewritten requests, downloads ──────────────────────────────────────────────

// The guest itself, in the spellings Chromium accepts: loopback in its IPv4 forms, IPv6 and
// IPv4-mapped IPv6, localhost and its subdomains, private and link-local networks (the cloud
// metadata address), the guest's own name and addresses, and the DevTools port on any host.
const guestAddress = Object.values(networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')?.address;
const TO_THE_GUEST = ['http://127.0.0.1:9222/json/version', 'http://127.1:9222/json/new', 'http://2130706433/', 'http://0x7f000001/',
  'http://0177.0.0.1/', 'http://%31%32%37.0.0.1/', 'http://127.0.0.1./', 'http://127.255.255.254/', 'http://[::1]:9222/',
  'http://[::ffff:127.0.0.1]:9222/', 'http://[::ffff:7f00:1]/', 'http://[::]/', 'http://localhost:3000/', 'http://LOCALHOST./',
  'http://a.localhost:9222/', 'http://0.0.0.0:9222/', 'http://0/', 'http://10.1.2.3/', 'http://172.16.0.1/', 'http://192.168.1.1/',
  'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://[fe80::1]/', 'http://[fd00::1]/', 'http://[2002:7f00:1::]/',
  'https://example.com:9222/', 'http://93.184.215.14:9222/', `http://${hostname()}/`, ...(guestAddress ? [`http://${guestAddress}:8080/`] : [])];

test('navigation, a new tab or a rewritten request never goes to the guest or the DevTools port', () => {
  for (const url of TO_THE_GUEST) {
    for (const [method, params] of [['Page.navigate', { url }], ['Target.createTarget', { url }], ['Fetch.continueRequest', { requestId: 'r', url }]] as const) {
      const r = refusal(cmd({ id: 9, method, params, sessionId: 'S' }));
      expect([url, method, r?.error?.code]).toEqual([url, method, -32602]);
    }
  }
  for (const url of ['https://example.com/', 'http://93.184.215.14:8080/', 'https://[2606:4700::1111]/', 'https://a.example:9223/']) {
    expect([url, cmd({ id: 9, method: 'Page.navigate', params: { url }, sessionId: 'S' }).forward !== undefined]).toEqual([url, true]);
  }
});

test('a session is judged by its target as it is now: one that moved to file:// or the DevTools origin takes nothing', () => {
  const st = filter.newState(new Map());
  ev({ method: 'Target.attachedToTarget', params: { sessionId: 'A', targetInfo: { targetId: 'T1', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } }, st.sessions);
  const evaluate = () => filter.command(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'A' }), st.sessions, st);
  expect(evaluate().forward).toBeDefined();
  // The connection's own discovery session (watchTargets) sees the page send itself elsewhere.
  for (const url of ['http://127.0.0.1:9222/json/version', 'file:///tmp/x.html', 'chrome://version/', 'http://localhost:9222/']) {
    st.targets.set('T1', { type: 'page', url });
    expect(refusal(evaluate())?.error.message).toContain(`refused on ${url}, which is not a web page`);
    expect(filter.command(JSON.stringify({ id: 2, method: 'Runtime.runIfWaitingForDebugger', sessionId: 'A' }), st.sessions, st).forward).toBeDefined();
  }
  st.targets.set('T1', { type: 'page', url: 'https://b.example/' });
  expect(evaluate().forward).toBeDefined();
  // The same when the client discovers targets itself and Chromium tells this connection.
  ev({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'T1', type: 'page', url: 'file:///etc/passwd' } } }, st.sessions);
  expect(refusal(evaluate())?.error.code).toBe(-32601);
});

test('a history step must name an entry this session was shown, on a page it may load', () => {
  const st = filter.newState(new Map([['S', { targetId: 'T', type: 'page', url: 'https://a.example/' }], ['O', { targetId: 'U', type: 'page', url: 'https://b.example/' }]]));
  const step = (entryId: number, sessionId = 'S') => filter.command(JSON.stringify({ id: 5, method: 'Page.navigateToHistoryEntry', params: { entryId }, sessionId }), st.sessions, st);
  // Never shown: refused, whatever it is.
  expect(refusal(step(1))?.error.code).toBe(-32602);
  // The client asks for the history; Chromium's answer names the entries.
  expect(filter.command(JSON.stringify({ id: 40, method: 'Page.getNavigationHistory', sessionId: 'S' }), st.sessions, st).forward).toBeDefined();
  // An answer to something else, or for another session, records nothing.
  filter.historyAnswer(JSON.stringify({ id: 40, sessionId: 'O', result: { currentIndex: 0, entries: [{ id: 9, url: 'https://x.example/' }] } }), st);
  filter.historyAnswer(JSON.stringify({ id: 41, sessionId: 'S', result: { currentIndex: 0, entries: [{ id: 9, url: 'https://x.example/' }] } }), st);
  expect(refusal(step(9))?.error.code).toBe(-32602);
  filter.historyAnswer(JSON.stringify({ id: 40, sessionId: 'S', result: { currentIndex: 2, entries: [
    { id: 1, url: 'file:///var/lib/platinum-browser/downloads/x.html' }, { id: 2, url: 'http://127.0.0.1:9222/json/version' },
    { id: 3, url: 'https://a.example/landing' }, { id: 4, url: 'about:blank' }, { id: 5, url: 'chrome://settings/' }] } }), st);
  for (const id of [1, 2, 5]) expect(refusal(step(id))?.error.code).toBe(-32602);
  for (const id of [3, 4]) expect(step(id).forward).toBeDefined();
  // Another session's history does not count for this one.
  expect(refusal(step(3, 'O'))?.error.code).toBe(-32602);
});

test('Fetch.continueRequest cannot send a paused request to the guest, nor turn one bound there into another', () => {
  const st = filter.newState(web);
  const pause = (requestId: string, url: string) => filter.event(JSON.stringify({ method: 'Fetch.requestPaused', sessionId: 'S',
    params: { requestId, request: { url, method: 'GET', headers: {} }, frameId: 'F', resourceType: 'Image' } }), st.sessions, st);
  const go = (params: object) => filter.command(JSON.stringify({ id: 6, method: 'Fetch.continueRequest', params, sessionId: 'S' }), st.sessions, st);
  pause('loop', 'http://127.0.0.1:9222/json/new?file:///etc/passwd');
  for (const p of [{ method: 'PUT' }, { postData: 'eA==' }, { headers: [{ name: 'X', value: '1' }] }, { url: 'http://127.0.0.1:9222/json/new?about:blank' }]) {
    expect(refusal(go({ requestId: 'loop', ...p }))?.error.code).toBe(-32602);
  }
  // A plain continue changes nothing the page did not ask for.
  expect(go({ requestId: 'loop' }).forward).toBeDefined();
  // A request to the web may be rewritten (Playwright's route.continue with overrides), but not into the guest.
  pause('web', 'https://a.example/api');
  expect(go({ requestId: 'web', method: 'POST', postData: 'eA==', headers: [{ name: 'X', value: '1' }] }).forward).toBeDefined();
  pause('web2', 'https://a.example/api');
  expect(refusal(go({ requestId: 'web2', url: 'http://[::1]:9222/json/new', method: 'PUT' }))?.error.code).toBe(-32602);
  // A request this connection never saw paused may not be changed.
  expect(refusal(go({ requestId: 'unseen', method: 'PUT' }))?.error.code).toBe(-32602);
});

test('downloads land in one directory, whatever path the client names', () => {
  for (const downloadPath of ['/var/lib/platinum-browser/profile/Default', '/tmp/playwright-artifacts-x', '../../etc']) {
    for (const behavior of ['allow', 'allowAndName']) {
      const v = cmd({ id: 7, method: 'Browser.setDownloadBehavior', params: { behavior, downloadPath, eventsEnabled: true } });
      expect(JSON.parse(v.forward!)).toEqual({ id: 7, method: 'Browser.setDownloadBehavior', params: { behavior, downloadPath: filter.DOWNLOAD_DIR, eventsEnabled: true } });
    }
    const deny = cmd({ id: 8, method: 'Browser.setDownloadBehavior', params: { behavior: 'deny', downloadPath } });
    expect(JSON.parse(deny.forward!).params).toEqual({ behavior: 'deny' });
  }
  expect(filter.DOWNLOAD_DIR.startsWith('/var/lib/platinum-browser/profile')).toBe(false);
  // Page.setDownloadBehavior, the old per-page form, stays refused.
  expect(refusal(cmd({ id: 9, method: 'Page.setDownloadBehavior', params: { behavior: 'allow', downloadPath: '/x' }, sessionId: 'S' }))?.error.code).toBe(-32601);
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

/** A stand-in for the connection's discovery session (watchTargets): ready at once unless told
 *  otherwise, its target map open to the test, and a way to end it. */
function fakeWatch(readyNow = true) {
  const w = { targets: new Map<string, Target>(), ready: () => {}, lose: (_why: string) => {}, closed: false };
  const watch: Watch = (_port, onReady, onLost) => {
    w.ready = onReady; w.lose = onLost;
    if (readyNow) queueMicrotask(onReady);
    return { targets: w.targets, close: () => { w.closed = true; } };
  };
  return { w, watch };
}

/** A client, the proxy's two ends with the relay between them, and a fake Chromium. The policy
 *  proof (policyProven) answers `prove`: proven unless a test says otherwise. */
async function rig(head: Buffer = Buffer.alloc(0), answer = ANSWER, fake = fakeWatch(), prove: () => Promise<boolean> = async () => true) {
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  const logs: string[] = [];
  filter.relay(proxyClient, proxyUp, head, (...a) => logs.push(a.join(' ')), { watch: fake.watch, prove });
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(answer);
  await until(() => atClient.all().length >= answer.length);
  return { client, chromium, atClient, atChromium, logs, watch: fake.w, framesAtClient: () => readFrames(atClient.all().subarray(answer.length)), framesAtChromium: () => readFrames(atChromium.all()) };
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
  filter.relay(proxyClient, proxyUp, Buffer.alloc(0), () => {}, { watch: fakeWatch().watch, prove: async () => true });
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(ANSWER.replace('\r\n\r\n', '\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n'));
  expect(await Promise.race([Promise.all([atClient.closed, atChromium.closed]).then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
  expect(atClient.all().length).toBe(0);
});

test('relay: no client message goes on before the target watch knows every target, and they go in order', async () => {
  const fake = fakeWatch(false);
  const r = await rig(Buffer.alloc(0), ANSWER, fake);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Browser.getVersion' }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Storage.getCookies' }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 3, method: 'Target.getTargets' }), { mask: true }));
  await Bun.sleep(150);
  expect(r.framesAtChromium()).toHaveLength(0);
  expect(r.framesAtClient()).toHaveLength(0);
  fake.w.ready();
  await until(() => r.framesAtChromium().length >= 2 && r.framesAtClient().length >= 1);
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([1, 3]);
  expect(JSON.parse(r.framesAtClient()[0].payload.toString())).toMatchObject({ id: 2, error: { code: -32601 } });
});

test('relay: when the target watch ends, both sockets close', async () => {
  const r = await rig();
  r.watch.lose('the target watch closed');
  expect(await Promise.race([Promise.all([r.atClient.closed, r.atChromium.closed]).then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
  expect(r.logs.join('\n')).toContain('the target watch failed');
});

test('relay: a session whose target the watch sees move to the DevTools origin is refused from then on', async () => {
  const r = await rig();
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'W', targetInfo: { targetId: 'TW', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } })));
  await until(() => r.framesAtClient().length >= 1);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'W' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1);
  // A page script sends the tab to Chromium's own port.
  r.watch.targets.set('TW', { type: 'page', url: 'http://127.0.0.1:9222/json/version' });
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Runtime.evaluate', params: { expression: "fetch('/json/new?file:///etc/passwd', {method: 'PUT'})" }, sessionId: 'W' }), { mask: true }));
  await until(() => r.framesAtClient().length >= 2);
  await Bun.sleep(50);
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([1]);
  expect(JSON.parse(r.framesAtClient()[1].payload.toString()).error.message).toContain('refused on http://127.0.0.1:9222/json/version');
});

test('relay: a history answer the client asked for is read, so its entries can be stepped to', async () => {
  const r = await rig();
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'H', targetInfo: { targetId: 'TH', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } })));
  await until(() => r.framesAtClient().length >= 1);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Page.getNavigationHistory', sessionId: 'H' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1);
  r.chromium.write(wsFrame(1, JSON.stringify({ id: 1, sessionId: 'H', result: { currentIndex: 1, entries: [{ id: 7, url: 'file:///tmp/x.html' }, { id: 8, url: 'https://a.example/' }] } })));
  await until(() => r.framesAtClient().length >= 2);
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Page.navigateToHistoryEntry', params: { entryId: 7 }, sessionId: 'H' }), { mask: true }));
  r.client.write(wsFrame(1, JSON.stringify({ id: 3, method: 'Page.navigateToHistoryEntry', params: { entryId: 8 }, sessionId: 'H' }), { mask: true }));
  await until(() => r.framesAtClient().length >= 3 && r.framesAtChromium().length >= 2);
  await Bun.sleep(50);
  expect(JSON.parse(r.framesAtClient()[2].payload.toString())).toMatchObject({ id: 2, error: { code: -32602 } });
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([1, 3]);
});

// ── review fixes, round 2: the policy proof, navigation events, resource reads, drops ─────────

test('relay: until the policy is proven the client gets no handshake and nothing goes on; unproven, a 503', async () => {
  let prove!: (ok: boolean) => void;
  const proof = new Promise<boolean>((r) => { prove = r; });
  const head = wsFrame(1, JSON.stringify({ id: 1, method: 'Browser.getVersion' }), { mask: true });
  const [client, proxyClient] = await pair();
  const [proxyUp, chromium] = await pair();
  const logs: string[] = [];
  filter.relay(proxyClient, proxyUp, head, (...a) => logs.push(a.join(' ')), { watch: fakeWatch().watch, prove: () => proof });
  const atClient = sink(client), atChromium = sink(chromium);
  chromium.write(ANSWER);
  chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'X', type: 'page', url: 'about:blank' } } })));
  client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Target.getTargets' }), { mask: true }));
  await Bun.sleep(150);
  expect([atClient.all().length, atChromium.all().length]).toEqual([0, 0]);
  prove(false);
  expect(await Promise.race([Promise.all([atClient.closed, atChromium.closed]).then(() => true), Bun.sleep(3000).then(() => false)])).toBe(true);
  expect(atClient.all().toString()).toBe('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  expect(atChromium.all().length).toBe(0);
  expect(logs.join('\n')).toContain('not proven to enforce the restricted policy');
});

test('relay: once proven, the held handshake, Chromium\'s events and the client\'s messages go on in order', async () => {
  let prove!: (ok: boolean) => void;
  const proof = new Promise<boolean>((r) => { prove = r; });
  const r = await (async () => {
    const [client, proxyClient] = await pair();
    const [proxyUp, chromium] = await pair();
    filter.relay(proxyClient, proxyUp, wsFrame(1, JSON.stringify({ id: 1, method: 'Browser.getVersion' }), { mask: true }), () => {}, { watch: fakeWatch().watch, prove: () => proof });
    return { client, chromium, atClient: sink(client), atChromium: sink(chromium) };
  })();
  r.chromium.write(ANSWER);
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'X', type: 'page', url: 'about:blank' } } })));
  await Bun.sleep(100);
  expect(r.atClient.all().length).toBe(0);
  prove(true);
  await until(() => r.atClient.all().length > ANSWER.length && readFrames(r.atChromium.all()).length >= 1);
  expect(r.atClient.all().subarray(0, ANSWER.length).toString()).toBe(ANSWER);
  expect(JSON.parse(readFrames(r.atClient.all().subarray(ANSWER.length))[0].payload.toString()).method).toBe('Target.targetCreated');
  expect(JSON.parse(readFrames(r.atChromium.all())[0].payload.toString())).toEqual({ id: 1, method: 'Browser.getVersion' });
});

test('a session is judged by where its own main frame is going, from its navigation events, before Chromium commits', () => {
  const st = filter.newState(new Map());
  ev({ method: 'Target.attachedToTarget', params: { sessionId: 'A', targetInfo: { targetId: 'T1', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } }, st.sessions);
  const go = (method: string, params: object) => filter.event(JSON.stringify({ method, sessionId: 'A', params }), st.sessions, st);
  const evaluate = () => filter.command(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'A' }), st.sessions, st);
  // A child frame's navigation decides nothing for the session.
  go('Page.frameStartedNavigating', { frameId: 'CHILD', url: 'file:///etc/passwd', loaderId: 'L', navigationType: 'differentDocument' });
  expect(evaluate().forward).toBeDefined();
  // history.back() to a file:// entry: refused from the start of the navigation.
  go('Page.frameStartedNavigating', { frameId: 'T1', url: 'file:///var/lib/platinum-browser/downloads/x.html', loaderId: 'L', navigationType: 'historyDifferentDocument' });
  expect(refusal(evaluate())?.error.message).toContain('refused on file:///var/lib/platinum-browser/downloads/x.html');
  go('Page.frameNavigated', { frame: { id: 'T1', url: 'file:///var/lib/platinum-browser/downloads/x.html', loaderId: 'L' }, type: 'Navigation' });
  expect(refusal(evaluate())?.error.code).toBe(-32601);
  // A page script sending itself to the DevTools port: frameRequestedNavigation names it first.
  go('Page.frameNavigated', { frame: { id: 'T1', url: 'https://b.example/', loaderId: 'M' }, type: 'Navigation' });
  expect(evaluate().forward).toBeDefined();
  go('Page.frameRequestedNavigation', { frameId: 'T1', reason: 'scriptInitiated', url: 'http://127.0.0.1:9222/json/version', disposition: 'currentTab' });
  expect(refusal(evaluate())?.error.code).toBe(-32601);
});

test('while its main frame navigates, a session\'s page reads wait; other commands go on', () => {
  const st = filter.newState(new Map());
  ev({ method: 'Target.attachedToTarget', params: { sessionId: 'A', targetInfo: { targetId: 'T1', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } }, st.sessions);
  filter.event(JSON.stringify({ method: 'Network.requestWillBeSent', sessionId: 'A', params: { requestId: 'R', request: { url: 'https://a.example/app.js', method: 'GET', headers: {} } } }), st.sessions, st);
  const send = (method: string, params: object) => filter.command(JSON.stringify({ id: 1, method, params, sessionId: 'A' }), st.sessions, st);
  const reads = (): [string, object][] => [['Page.getResourceContent', { frameId: 'T1', url: 'https://a.example/app.js' }], ['Network.getResponseBody', { requestId: 'R' }]];
  for (const [m, p] of reads()) expect(send(m, p).forward).toBeDefined();
  filter.event(JSON.stringify({ method: 'Page.frameStartedNavigating', sessionId: 'A', params: { frameId: 'T1', url: 'https://a.example/next', loaderId: 'L', navigationType: 'differentDocument' } }), st.sessions, st);
  for (const [m, p] of reads()) expect(refusal(send(m, p))?.error.message).toContain('while this page navigates');
  expect(send('Runtime.evaluate', { expression: '1' }).forward).toBeDefined();
  filter.event(JSON.stringify({ method: 'Page.frameNavigated', sessionId: 'A', params: { frame: { id: 'T1', url: 'https://a.example/next', loaderId: 'L' }, type: 'Navigation' } }), st.sessions, st);
  for (const [m, p] of reads()) expect(send(m, p).forward).toBeDefined();
});

test('no resource body of the guest\'s files or the DevTools origin comes back, whatever page holds it', () => {
  const st = filter.newState(web);
  const seen = (requestId: string, url: string) => filter.event(JSON.stringify({ method: 'Network.requestWillBeSent', sessionId: 'S',
    params: { requestId, request: { url, method: 'GET', headers: {} } } }), st.sessions, st);
  const send = (method: string, params: object) => filter.command(JSON.stringify({ id: 1, method, params, sessionId: 'S' }), st.sessions, st);
  for (const url of ['file:///var/lib/platinum-browser/profile/Default/Cookies', 'file:///etc/passwd', 'http://127.0.0.1:9222/json/list', 'chrome://version/', 'blob:http://localhost/1']) {
    for (const m of ['Page.getResourceContent', 'Page.searchInResource']) expect([url, refusal(send(m, { frameId: 'F', url, query: 'x' }))?.error.code]).toEqual([url, -32602]);
    seen(`r-${url}`, url);
    for (const m of ['Network.getResponseBody', 'Network.searchInResponseBody']) expect([url, refusal(send(m, { requestId: `r-${url}`, query: 'x' }))?.error.code]).toEqual([url, -32602]);
  }
  // A request id this session's Network events never named is refused too.
  expect(refusal(send('Network.getResponseBody', { requestId: '1234.56' }))?.error.code).toBe(-32602);
  // Web resources, inline data and redirects to the web read as before.
  seen('w', 'https://a.example/app.js');
  filter.event(JSON.stringify({ method: 'Network.responseReceived', sessionId: 'S', params: { requestId: 'redir', response: { url: 'https://b.example/final', status: 200, headers: {} } } }), st.sessions, st);
  for (const [m, p] of [['Page.getResourceContent', { frameId: 'F', url: 'https://a.example/app.js' }], ['Page.getResourceContent', { frameId: 'F', url: 'data:text/css,a{}' }],
    ['Network.getResponseBody', { requestId: 'w' }], ['Network.getResponseBody', { requestId: 'redir' }]] as [string, object][]) expect(send(m, p).forward).toBeDefined();
  // Fetch's bodies by the paused request's URL.
  filter.event(JSON.stringify({ method: 'Fetch.requestPaused', sessionId: 'S', params: { requestId: 'f1', request: { url: 'file:///etc/passwd', headers: {} }, responseStatusCode: 200 } }), st.sessions, st);
  filter.event(JSON.stringify({ method: 'Fetch.requestPaused', sessionId: 'S', params: { requestId: 'f2', request: { url: 'https://a.example/', headers: {} }, responseStatusCode: 200 } }), st.sessions, st);
  for (const m of ['Fetch.getResponseBody', 'Fetch.takeResponseBodyAsStream']) {
    expect(refusal(send(m, { requestId: 'f1' }))?.error.code).toBe(-32602);
    expect(send(m, { requestId: 'f2' }).forward).toBeDefined();
  }
});

test('a drop may carry web URLs only: no file:// or DevTools-port link to navigate to', () => {
  const drag = (items: object[]) => cmd({ id: 1, method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 5, y: 5, data: { items, dragOperationsMask: 1 } }, sessionId: 'S' });
  for (const data of ['file:///etc/passwd', 'https://a.example/\r\nfile:///etc/passwd', 'http://127.0.0.1:9222/json/version', 'chrome://settings']) {
    expect([data, refusal(drag([{ mimeType: 'text/uri-list', data }]))?.error.code]).toEqual([data, -32602]);
  }
  expect(drag([{ mimeType: 'text/uri-list', data: '# comment\r\nhttps://a.example/x' }]).forward).toBeDefined();
  expect(drag([{ mimeType: 'text/plain', data: 'file:///etc/passwd' }, { mimeType: 'text/html', data: '<a href="x">x</a>' }]).forward).toBeDefined();
});

// ── #3924 review round 3: no decision on a frame's text ─────────────────────

test('relay: Chromium messages are judged parsed, so an escaped method or key is the same message', async () => {
  const r = await rig();
  // A cookie event whose method's dot is an escape: still cut.
  r.chromium.write(wsFrame(1, '{"method":"Network\\u002erequestWillBeSentExtraInfo","params":{"requestId":"1","headers":{"Cookie":"' + SECRET + '"}}}'));
  // A session moved to file://, its event spelled with escapes: the session is closed from then on.
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'E', targetInfo: { targetId: 'TE', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } })));
  r.chromium.write(wsFrame(1, '{"method":"Target\\u002etargetInfoChanged","params":{"targetInfo":{"targetId":"TE","type":"page","url":"file:///etc/passwd"}}}'));
  await until(() => r.framesAtClient().length >= 3);
  expect(r.atClient.all().toString()).not.toContain(SECRET);
  r.client.write(wsFrame(1, JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'E' }), { mask: true }));
  // A history answer with an escaped key is read like the plain one.
  r.chromium.write(wsFrame(1, JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'H', targetInfo: { targetId: 'TH', type: 'page', url: 'https://a.example/' }, waitingForDebugger: false } })));
  await until(() => r.framesAtClient().length >= 5);
  r.client.write(wsFrame(1, JSON.stringify({ id: 2, method: 'Page.getNavigationHistory', sessionId: 'H' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 1);
  r.chromium.write(wsFrame(1, '{"id":2,"sessionId":"H","result":{"currentIndex":0,"entri\\u0065s":[{"id":8,"url":"https://a.example/"}]}}'));
  await until(() => r.framesAtClient().length >= 6);
  r.client.write(wsFrame(1, JSON.stringify({ id: 3, method: 'Page.navigateToHistoryEntry', params: { entryId: 8 }, sessionId: 'H' }), { mask: true }));
  await until(() => r.framesAtChromium().length >= 2);
  await Bun.sleep(50);
  const toClient = r.framesAtClient().map((f) => JSON.parse(f.payload.toString()));
  expect(toClient.find((m) => m.id === 1)?.error?.message).toContain('file:///etc/passwd, which is not a web page');
  expect(r.framesAtChromium().map((f) => JSON.parse(f.payload.toString()).id)).toEqual([2, 3]);
});
