// The shared live view session (app/dashboard/live-session.ts), on a scripted CDP socket: what it
// sends on connect, how it picks and follows the agent's tab, frames and acks, input and the
// Platinum.* calls a live link adds; the input mapping; and which socket a live page may open.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNER_CALL_MS, OWNER_METHODS, heldButton, isPasteKey, keyParams, refusal, linkFromFragment, modifiers, mouseParams, normalizeAddress, openLiveSession, ownerChannel, toPage, wheelParams,
  type LiveSnapshot, type OwnerChannel, type SocketLike,
} from '../app/dashboard/live-session';
import { addressTarget } from '../app/dashboard/browser-view';

type Sent = { id: number; method: string; params: any; sessionId?: string };

/** A CDP browser socket that answers from `reply` and records what the session sent. */
function harness(opts: { follow?: boolean; reply?: (m: Sent) => any; now?: number; owner?: OwnerChannel } = {}) {
  const sent: Sent[] = [];
  const timers: Array<() => void> = [];
  const frames: Array<[string, string]> = [];
  const platinum: Array<[string, any]> = [];
  let state: Partial<LiveSnapshot> = {};
  let follow = opts.follow ?? true;
  let sock!: SocketLike & { deliver(m: object): void };
  const session = openLiveSession('wss://3000-x.sbx.platinum.dev/?t=lv1.a.b', {
    open: () => {
      sock = {
        readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(data: string) {
          const m = JSON.parse(data) as Sent;
          sent.push(m);
          const result = opts.reply?.(m);
          if (result !== undefined) queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ id: m.id, ...result }) }));
        },
        close() { this.readyState = 3; },
        deliver(m: object) { this.onmessage?.({ data: JSON.stringify(m) }); },
      };
      return sock;
    },
    onChange: (p) => { state = { ...state, ...p }; },
    onFrame: (b64, sid) => frames.push([b64, sid]),
    onPlatinum: (m, p) => platinum.push([m, p]),
    following: () => follow,
    owner: opts.owner,
    now: () => opts.now ?? 10_000,
    setTimeout: (fn) => { timers.push(fn); return 0; },
    random: () => 0.5,
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { session, sent, frames, platinum, timers, get state() { return state; }, sock: () => sock, settle, setFollow: (v: boolean) => { follow = v; } };
}

const page = (targetId: string, url: string, title = '') => ({ targetId, type: 'page', url, title, attached: false });
const TARGETS = [page('A', 'https://a.example/', 'A'), page('B', 'about:blank'), { targetId: 'W', type: 'service_worker', url: 'https://a.example/sw.js' }];

/** Answers discovery, the two listed pages, the probe (A started at 5000), and attaches. */
const browser = (m: Sent) => {
  switch (m.method) {
    case 'Target.setDiscoverTargets': return { result: {} };
    case 'Target.getTargets': return { result: { targetInfos: TARGETS } };
    case 'Target.attachToTarget': return { result: { sessionId: `s-${m.params.targetId}` } };
    case 'Runtime.evaluate': return { result: { result: { value: 5000 } } };
    case 'Target.detachFromTarget': return { result: {} };
    case 'Page.captureScreenshot': return { result: { data: 'STILL' } };
    case 'Platinum.getLiveInfo': return { result: { mode: 'view' } };
    default: return undefined;
  }
};

test('on connect: discovery, the tab list, one probe per web page, then the agent\'s tab is watched', async () => {
  const h = harness({ reply: browser });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  const methods = h.sent.map((m) => m.method);
  assert.deepEqual(methods.slice(0, 2), ['Target.setDiscoverTargets', 'Target.getTargets']);
  // Only the web page is probed (about:blank has no navigation to date), with the exact probe a live link allows.
  const probe = h.sent.find((m) => m.method === 'Runtime.evaluate')!;
  assert.deepEqual(probe.params, { expression: 'performance.timeOrigin', returnByValue: true });
  assert.equal(probe.sessionId, 's-A');
  assert.deepEqual(h.state.tabs!.map((t) => [t.id, t.t]), [['A', 5000], ['B', 0]]);
  assert.equal(h.state.agent, 'A');
  assert.equal(h.state.watched, 'A');
  assert.deepEqual(h.state.trail!.map((r) => r.text), ['open: A', 'open: New tab']);
  // Watching: attach flat, screencast, and one still so an idle page is never blank.
  // Attached, screencast, its history read (for back and forward), and one still.
  const tail = h.sent.slice(-4);
  assert.deepEqual(tail.map((m) => [m.method, m.sessionId]), [
    ['Target.attachToTarget', undefined], ['Page.startScreencast', 's-A'], ['Page.getNavigationHistory', 's-A'], ['Page.captureScreenshot', 's-A'],
  ]);
  assert.equal(tail[0]!.params.flatten, true);
  assert.deepEqual(h.frames, [['STILL', 's-A']]);
  // Not live until the caller has painted the watched tab.
  assert.notEqual(h.state.state, 'live');
  h.session.painted('s-other');
  assert.notEqual(h.state.state, 'live');
  h.session.painted('s-A');
  assert.equal(h.state.state, 'live');
  assert.equal(h.state.switching, false);
});

test('frames: acked on the watched session, viewport read from their metadata; another session\'s are ignored', async () => {
  const h = harness({ reply: browser });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  h.sock().deliver({ method: 'Page.screencastFrame', sessionId: 's-A', params: { data: 'F1', sessionId: 7, metadata: { deviceWidth: 1280, deviceHeight: 720 } } });
  h.sock().deliver({ method: 'Page.screencastFrame', sessionId: 's-B', params: { data: 'F2', sessionId: 8, metadata: {} } });
  assert.deepEqual(h.frames.slice(1), [['F1', 's-A']]);
  const ack = h.sent.at(-1)!;
  assert.deepEqual([ack.method, ack.params, ack.sessionId], ['Page.screencastFrameAck', { sessionId: 7 }, 's-A']);
  assert.deepEqual(h.session.viewport, { w: 1280, h: 720 });
  assert.equal(h.session.current('s-A'), true);
  assert.equal(h.session.current('s-B'), false);
});

test('follow: a new tab the agent opens takes the view; with follow off it does not', async () => {
  for (const follow of [true, false]) {
    const h = harness({ reply: browser, follow, now: 20_000 });
    h.sock().onopen?.();
    for (let i = 0; i < 10; i++) await h.settle();
    h.sock().deliver({ method: 'Target.targetCreated', params: { targetInfo: page('C', 'https://c.example/', 'C') } });
    for (let i = 0; i < 5; i++) await h.settle();
    assert.equal(h.state.agent, 'C');
    assert.equal(h.state.watched, follow ? 'C' : 'A');
    if (follow) {
      // The old screencast stops and its session is let go before the new tab is attached.
      const i = h.sent.findIndex((m) => m.method === 'Page.stopScreencast');
      assert.deepEqual(h.sent.slice(i, i + 3).map((m) => m.method), ['Page.stopScreencast', 'Target.detachFromTarget', 'Target.attachToTarget']);
    }
    assert.equal(h.state.trail![0]!.text, 'opened C');
    // The title is read again a little after an open.
    assert.equal(h.timers.length >= 2, true);
  }
});

test('show a tab by hand, send input to it; nothing is sent without an attached page', async () => {
  const h = harness({ reply: browser });
  h.session.cmd('Input.insertText', { text: 'early' });
  assert.equal(h.sent.length, 0);
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  h.session.watch('B');
  await h.settle();
  h.session.cmd('Input.insertText', { text: 'hi' });
  const last = h.sent.at(-1)!;
  assert.deepEqual([last.method, last.params, last.sessionId], ['Input.insertText', { text: 'hi' }, 's-B']);
});

test('a live link\'s own calls and events; a closed socket answers what was waiting and says so', async () => {
  const h = harness({ reply: browser });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  const info = await h.session.call('Platinum.getLiveInfo');
  assert.deepEqual(info.result, { mode: 'view' });
  h.sock().deliver({ method: 'Platinum.handoffEnded', params: { id: 'hnd_1', status: 'done' } });
  assert.deepEqual(h.platinum, [['Platinum.handoffEnded', { id: 'hnd_1', status: 'done' }]]);
  const pending = h.session.call('Platinum.completeHandoff', { result: 'done' });
  h.sock().onclose?.();
  assert.equal((await pending).error.message, 'disconnected');
  assert.equal(h.state.state, 'closed');
});

test('input mapping: canvas pixels to the page\'s CSS viewport, buttons, clicks, keys and modifiers', () => {
  const r = { left: 10, top: 20, width: 800, height: 500 };
  const v = { w: 1600, h: 1000 };
  const ev = { clientX: 410, clientY: 270, button: 2, buttons: 2, detail: 2, shiftKey: true };
  assert.deepEqual(mouseParams('mousePressed', ev, r, v), { type: 'mousePressed', x: 800, y: 500, button: 'right', buttons: 2, clickCount: 2, modifiers: 8 });
  // A move with a button held carries it (a drag); with none held, none.
  assert.deepEqual(mouseParams('mouseMoved', { ...ev, button: 0, detail: 0 }, r, v), { type: 'mouseMoved', x: 800, y: 500, button: 'right', buttons: 2, clickCount: 0, modifiers: 8 });
  assert.equal(mouseParams('mouseMoved', { ...ev, buttons: 0, detail: 0 }, r, v).button, 'none');
  // The wheel's delta is scaled like the point: the canvas shows the page at half size here.
  assert.deepEqual(wheelParams({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 120 }, r, v), { type: 'mouseWheel', x: 0, y: 0, deltaX: 0, deltaY: 240, modifiers: 0 });
  assert.equal(modifiers({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }), 15);
  assert.deepEqual(keyParams('keyDown', { key: 'a', code: 'KeyA', keyCode: 65 }),
    { type: 'keyDown', text: 'a', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 0 });
  assert.equal(keyParams('keyDown', { key: 'Enter', code: 'Enter', keyCode: 13 })!.text, '\r');
  // A shortcut carries no text; a key going up never does; Escape stays with the viewer.
  assert.deepEqual([keyParams('keyDown', { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true })!.type, keyParams('keyUp', { key: 'a', code: 'KeyA', keyCode: 65 })!.type], ['rawKeyDown', 'keyUp']);
  assert.equal(keyParams('keyDown', { key: 'Escape', code: 'Escape', keyCode: 27 }), null);
});

test('a live page opens only a live link on an allowed host', () => {
  const ok = 'wss://3000-01kx.us-east.sbx.platinum.dev/?t=lv1.eyJzIjoxfQ.c2ln';
  assert.equal(linkFromFragment(`#${ok}`, ['platinum.dev']), ok);
  assert.equal(linkFromFragment(`#${encodeURIComponent(ok)}`, ['platinum.dev']), ok);
  assert.equal(linkFromFragment('#ws://localhost:3000/?t=lv1.a.b', ['platinum.dev']), 'ws://localhost:3000/?t=lv1.a.b');
  for (const bad of [
    '', '#', '#not a url',
    '#ws://3000-x.sbx.platinum.dev/?t=lv1.a.b',               // plain ws off localhost
    '#https://3000-x.sbx.platinum.dev/?t=lv1.a.b',            // not a socket
    '#wss://evil.example/?t=lv1.a.b',                         // another host
    '#wss://platinum.dev.evil.example/?t=lv1.a.b',            // a suffix that is not one
    '#wss://3000-x.sbx.platinum.dev/?t=eyJzIjoxfQ.c2ln',      // a preview token, not a live link
    '#wss://3000-x.sbx.platinum.dev/',                        // no token
    '#javascript:alert(1)',
  ]) assert.equal(linkFromFragment(bad, ['platinum.dev']), null, bad);
  assert.equal(linkFromFragment('#wss://3000-x.sbx.example.org/?t=lv1.a.b', ['platinum.dev', '.example.org']), 'wss://3000-x.sbx.example.org/?t=lv1.a.b');
});

test('the address bar opens web pages: a host gets https, other schemes and words are refused', () => {
  assert.equal(normalizeAddress('example.com'), 'https://example.com/');
  assert.equal(normalizeAddress('  news.ycombinator.com/item?id=1 '), 'https://news.ycombinator.com/item?id=1');
  assert.equal(normalizeAddress('localhost:3000/x'), 'https://localhost:3000/x');
  assert.equal(normalizeAddress('http://a.example/p'), 'http://a.example/p');
  assert.equal(normalizeAddress('HTTPS://A.example'), 'https://a.example/');
  assert.equal(normalizeAddress('about:blank'), 'about:blank');
  for (const bad of ['', '   ', 'javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'data:text/html,x', 'two words', 'nodot']) {
    assert.equal(normalizeAddress(bad), null, bad);
  }
});

test('navigation: open a tab and watch it, go to an address in the watched tab, step through history, reload', async () => {
  const h = harness({
    reply: (m) => {
      switch (m.method) {
        case 'Target.createTarget': return { result: { targetId: 'N' } };
        case 'Page.navigate': return { result: { frameId: 'f' } };
        case 'Page.getNavigationHistory': return { result: { currentIndex: 1, entries: [{ id: 11, url: 'https://a.example/' }, { id: 12, url: 'https://b.example/' }] } };
        default: return browser(m);
      }
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  // A new tab: created at about:blank, then attached and screencast.
  assert.equal(await h.session.openTab(), 'N');
  await h.settle();
  const created = h.sent.find((m) => m.method === 'Target.createTarget')!;
  assert.deepEqual(created.params, { url: 'about:blank' });
  assert.equal(created.sessionId, undefined);
  assert.ok(h.sent.some((m) => m.method === 'Target.attachToTarget' && m.params.targetId === 'N'));
  assert.equal(h.state.watched, 'N');
  // Typed address: normalized, sent to the watched tab's session.
  assert.equal(await h.session.navigate('example.com'), true);
  const nav = h.sent.filter((m) => m.method === 'Page.navigate').at(-1)!;
  assert.deepEqual([nav.params, nav.sessionId], [{ url: 'https://example.com/' }, 's-N']);
  // A refused address sends nothing.
  const before = h.sent.length;
  assert.equal(await h.session.navigate('javascript:alert(1)'), false);
  assert.equal(h.sent.length, before);
  // Back from entry 12 goes to entry 11; forward from the end goes nowhere.
  h.session.history(-1);
  await h.settle(); await h.settle();
  assert.deepEqual(h.sent.filter((m) => m.method === 'Page.navigateToHistoryEntry').map((m) => [m.params.entryId, m.sessionId]), [[11, 's-N']]);
  h.session.history(1);
  await h.settle(); await h.settle();
  assert.equal(h.sent.filter((m) => m.method === 'Page.navigateToHistoryEntry').length, 1);
  h.session.reload();
  assert.deepEqual([h.sent.at(-1)!.method, h.sent.at(-1)!.sessionId], ['Page.reload', 's-N']);
});

test('with no tab shown, an address opens a new tab on it; a refused tab says why', async () => {
  const h = harness({
    reply: (m) => {
      if (m.method === 'Target.getTargets') return { result: { targetInfos: [] } };
      if (m.method === 'Target.createTarget') return m.params.url === 'https://ok.example/' ? { result: { targetId: 'T' } } : { error: { message: 'refused by the filter' } };
      return browser(m);
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.state, 'empty');
  assert.equal(await h.session.navigate('ok.example'), true);
  assert.deepEqual(h.sent.find((m) => m.method === 'Target.createTarget')!.params, { url: 'https://ok.example/' });
  assert.equal(h.state.watched, 'T');
  assert.equal(await h.session.openTab('https://no.example/'), null);
  // The address it was for, and the browser's own reason; the address bar shows the same words.
  assert.match(String(h.state.note), /could not open https:\/\/no\.example\/: refused by the filter/);
  assert.equal(h.state.navError, h.state.note);
});

test('a browser whose only page is Chromium\'s own (not the New Tab) is empty, not connecting; the first web page leaves that state', async () => {
  // Before #3993 a fresh browser's lone chrome:// page left the panel on "no open page" with a waiting dot, forever.
  const h = harness({
    reply: (m) => (m.method === 'Target.getTargets' ? { result: { targetInfos: [page('S', 'chrome://settings/', 'Settings')] } } : browser(m)),
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.state, 'empty');
  assert.equal(h.state.watched, null);
  assert.deepEqual(h.state.tabs, []);
  // A page opens (the guest's keeper, the agent, or this view): it is watched, then live once painted.
  h.sock().deliver({ method: 'Target.targetCreated', params: { targetInfo: page('P', 'about:blank') } });
  for (let i = 0; i < 5; i++) await h.settle();
  assert.equal(h.state.watched, 'P');
  assert.equal(h.state.state, 'connecting');
  h.session.painted('s-P');
  assert.equal(h.state.state, 'live');
  // And the last page closing makes it empty again.
  h.sock().deliver({ method: 'Target.targetDestroyed', params: { targetId: 'P' } });
  assert.equal(h.state.state, 'empty');
});

/** A headful browser as Prod's owner saw it (#4016): one tab, Chromium's New Tab page, over a drive link. */
const ntpBrowser = (extra?: (m: Sent) => any) => (m: Sent) => extra?.(m) ?? (m.method === 'Target.getTargets'
  ? { result: { targetInfos: [page('NTP', 'chrome://newtab/', 'New Tab')] } }
  : m.method === 'Platinum.getLiveInfo' ? { result: { mode: 'drive' } } : browser(m));

test('a headful browser whose only tab is the New Tab page: listed, shown live at once, never attached or probed', async () => {
  // Prod showed a black screen with a waiting dot and "Take control" off: the view tried to attach to and
  // screencast chrome://newtab/, which no live link shows.
  const h = harness({ reply: ntpBrowser() });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.deepEqual(h.state.tabs!.map((t) => [t.id, t.url]), [['NTP', 'chrome://newtab/']]);
  assert.equal(h.state.agent, 'NTP');
  assert.equal(h.state.watched, 'NTP');
  assert.equal(h.state.state, 'live');
  assert.equal(h.state.switching, false);
  assert.deepEqual(h.state.nav, { back: false, forward: false });
  for (const method of ['Target.attachToTarget', 'Runtime.evaluate', 'Page.startScreencast', 'Page.captureScreenshot']) {
    assert.ok(!h.sent.some((m) => m.method === method), method);
  }
  // Nothing to send input to, nothing to reload: dropped, never sent.
  const before = h.sent.length;
  h.session.cmd('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a' });
  h.session.reload();
  assert.equal(h.sent.length, before);
  // Handing control back with the agent on the New Tab: nothing to bring forward, answered at once (no 3 s wait).
  assert.equal(await h.session.front('NTP'), false);
  assert.equal(h.sent.length, before);
  assert.equal(h.timers.length, 0);
});

test('the omnibox on the New Tab: google.com opens https://google.com/ in a tab of its own, shown and attached; the New Tab stays', async () => {
  const h = harness({ reply: ntpBrowser((m) => (m.method === 'Target.createTarget' ? { result: { targetId: 'G' } } : undefined)) });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  // What Enter in the omnibox sends (BrowserView.tsx Omnibox: addressTarget, then live.navigate).
  const to = addressTarget('google.com')!;
  assert.deepEqual(to, { url: 'https://google.com/', search: false });
  assert.equal(await h.session.navigate(to.url), true);
  const created = h.sent.filter((m) => m.method === 'Target.createTarget');
  assert.deepEqual(created.map((m) => [m.params, m.sessionId]), [[{ url: 'https://google.com/' }, undefined]]);
  // Never a Page.navigate on the New Tab (a live link refuses any command there).
  assert.ok(!h.sent.some((m) => m.method === 'Page.navigate'));
  assert.equal(h.state.watched, 'G');
  assert.ok(h.sent.some((m) => m.method === 'Target.attachToTarget' && m.params.targetId === 'G'));
  h.sock().deliver({ method: 'Target.targetCreated', params: { targetInfo: page('G', 'https://google.com/', 'Google') } });
  for (let i = 0; i < 5; i++) await h.settle();
  assert.deepEqual(h.state.tabs!.map((t) => [t.id, t.by]), [['NTP', undefined], ['G', 'person']]);
  // Words search, from the New Tab too.
  const words = addressTarget('platinum sandboxes')!;
  assert.equal(words.search, true);
  h.session.watch('NTP');
  assert.equal(h.state.watched, 'NTP');
  assert.equal(h.state.state, 'live');
  await h.session.navigate(words.url);
  assert.equal(h.sent.filter((m) => m.method === 'Target.createTarget').at(-1)!.params.url, 'https://duckduckgo.com/?q=platinum%20sandboxes');
});

test('the omnibox on a web page goes there in the same tab; + opens a real new tab (about:blank), shown and attached', async () => {
  const h = harness({
    reply: ntpBrowser((m) => {
      if (m.method === 'Target.getTargets') return { result: { targetInfos: [page('NTP', 'chrome://newtab/', 'New Tab'), page('A', 'https://a.example/', 'A')] } };
      if (m.method === 'Target.createTarget') return { result: { targetId: 'N2' } };
      if (m.method === 'Page.navigate') return { result: { frameId: 'f' } };
      return undefined;
    }),
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  h.session.watch('A');
  await h.settle();
  assert.equal(await h.session.navigate(addressTarget('google.com')!.url), true);
  const nav = h.sent.filter((m) => m.method === 'Page.navigate');
  assert.deepEqual(nav.map((m) => [m.params, m.sessionId]), [[{ url: 'https://google.com/' }, 's-A']]);
  assert.ok(!h.sent.some((m) => m.method === 'Target.createTarget'));
  // The tab strip's +: a real tab on about:blank (BrowserView.tsx newTab, which then focuses the omnibox).
  assert.equal(await h.session.openTab(), 'N2');
  await h.settle();
  assert.deepEqual(h.sent.filter((m) => m.method === 'Target.createTarget').map((m) => m.params), [{ url: 'about:blank' }]);
  assert.equal(h.state.watched, 'N2');
  assert.ok(h.sent.some((m) => m.method === 'Target.attachToTarget' && m.params.targetId === 'N2'));
});

test('the New Tab going to a web page (the agent typed there) is attached and screencast then', async () => {
  const h = harness({ reply: ntpBrowser() });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.watched, 'NTP');
  h.sock().deliver({ method: 'Target.targetInfoChanged', params: { targetInfo: page('NTP', 'https://agent.example/', 'Agent') } });
  for (let i = 0; i < 5; i++) await h.settle();
  assert.equal(h.state.watched, 'NTP');
  assert.deepEqual(h.sent.filter((m) => m.method === 'Target.attachToTarget').map((m) => m.params.targetId), ['NTP']);
  assert.ok(h.sent.some((m) => m.method === 'Page.startScreencast' && m.sessionId === 's-NTP'));
  h.session.painted('s-NTP');
  assert.equal(h.state.state, 'live');
});

test('a control link refuses opening and moving tabs: the first refusal sends that call and every later one to the owner\'s connection', async () => {
  // A control live link's scope (apps/api liveScope.ts) refuses Target.createTarget, Page.navigate and
  // Page.navigateToHistoryEntry: "a control live link sends input and watches, nothing else". A session given an
  // owner's connection (SessionDeps.owner) sends them there. No viewer passes one now: the dashboard's is a drive
  // link, which takes them itself (browser-parts.tsx; live-embed.test.ts holds that).
  const owned: Array<[string | null, string, any]> = [];
  const owner: OwnerChannel = async (targetId, run) => run(async (method, params) => {
    owned.push([targetId, method, params]);
    if (method === 'Target.createTarget') return { result: { targetId: 'N' } };
    if (method === 'Page.getNavigationHistory') return { result: { currentIndex: 1, entries: [{ id: 11 }, { id: 12 }] } };
    return { result: {} };
  });
  const LINK_REFUSES = new Set(['Target.createTarget', 'Page.navigate', 'Page.navigateToHistoryEntry', 'Target.closeTarget', 'Page.stopLoading']);
  const h = harness({
    owner,
    reply: (m) => (m.method === 'Target.getTargets' ? { result: { targetInfos: [] } }
      : LINK_REFUSES.has(m.method) ? { error: { code: -32601, message: `${m.method} is refused: a control live link sends input and watches, nothing else` } }
      : browser(m)),
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.state, 'empty');
  assert.equal(await h.session.openTab('https://a.example/'), 'N');
  await h.settle();
  assert.equal(h.state.watched, 'N');
  assert.equal(await h.session.navigate('b.example'), true);
  h.session.history(-1);
  for (let i = 0; i < 5; i++) await h.settle();
  assert.equal(await h.session.closeTab('N'), true);
  h.session.reload();
  assert.deepEqual(owned, [
    [null, 'Target.createTarget', { url: 'https://a.example/' }],
    ['N', 'Page.navigate', { url: 'https://b.example/' }],
    ['N', 'Page.getNavigationHistory', {}],
    ['N', 'Page.navigateToHistoryEntry', { entryId: 11 }],
    [null, 'Target.closeTarget', { targetId: 'N' }],
  ]);
  // The view's socket was asked once, refused once, and never again; reload is in a control link's scope (and
  // so is the history read that tells back from forward).
  const onView = h.sent.map((m) => m.method).filter((m) => LINK_REFUSES.has(m) || m === 'Page.reload');
  assert.deepEqual(onView, ['Target.createTarget', 'Page.reload']);
  // A refusal on the owner's connection says why.
  const failing = harness({ owner: async () => { throw new Error('could not connect'); },
    reply: (m) => (m.method === 'Target.getTargets' ? { result: { targetInfos: [] } } : LINK_REFUSES.has(m.method) ? { error: { code: -32601, message: 'refused: a control live link sends input and watches, nothing else' } } : browser(m)) });
  failing.sock().onopen?.();
  for (let i = 0; i < 10; i++) await failing.settle();
  assert.equal(await failing.session.openTab(), null);
  assert.match(String(failing.state.note), /could not open a tab: could not connect/);
});

test('a link that takes navigation keeps it: the owner\'s connection is never opened, and a browser\'s own refusal is not a link\'s', async () => {
  let opened = 0;
  const owner: OwnerChannel = async (_t, run) => { opened++; return run(async () => ({ result: {} })); };
  const h = harness({
    owner,
    reply: (m) => {
      if (m.method === 'Target.getTargets') return { result: { targetInfos: [] } };
      if (m.method === 'Target.createTarget') return { result: { targetId: 'N' } };
      // A restricted browser's own filter refusing a URL: the caller hears it, nothing is retried elsewhere.
      if (m.method === 'Page.navigate') return { error: { code: -32602, message: 'Page.navigate with these parameters is refused: this browser was created with cdp_access "restricted"' } };
      return browser(m);
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(await h.session.openTab(), 'N');
  await h.settle();
  assert.equal(await h.session.navigate('c.example'), false);
  assert.match(String(h.state.note), /restricted/);
  assert.equal(opened, 0);
});

test('stop, close a tab, a sharper screencast and a screenshot go to the shown tab; back and forward follow its history', async () => {
  const h = harness({
    reply: (m) => {
      switch (m.method) {
        case 'Page.getNavigationHistory': return { result: { currentIndex: 0, entries: [{ id: 1, url: 'https://a.example/' }, { id: 2, url: 'https://a.example/2' }] } };
        case 'Page.captureScreenshot': return { result: { data: m.params.format === 'png' ? 'PNG' : 'STILL' } };
        case 'Target.closeTarget': return { result: { success: true } };
        case 'Page.stopLoading': return { result: {} };
        default: return browser(m);
      }
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.watched, 'A');
  // Entry 0 of 2: no back, a forward.
  assert.deepEqual(h.state.nav, { back: false, forward: true });
  h.session.screencast({ maxWidth: 2880, maxHeight: 1620 });
  const restart = h.sent.slice(-2);
  assert.deepEqual(restart.map((m) => [m.method, m.sessionId]), [['Page.stopScreencast', 's-A'], ['Page.startScreencast', 's-A']]);
  assert.deepEqual([restart[1].params.maxWidth, restart[1].params.maxHeight, restart[1].params.format], [2880, 1620, 'jpeg']);
  assert.equal(await h.session.screenshot(), 'PNG');
  h.session.stop();
  await h.settle();
  assert.deepEqual(h.sent.filter((m) => m.method === 'Page.stopLoading').map((m) => m.sessionId), ['s-A']);
  assert.equal(await h.session.closeTab('B'), true);
  assert.deepEqual(h.sent.find((m) => m.method === 'Target.closeTarget')!.params, { targetId: 'B' });
  // The next tab shown is attached with the sharper frames.
  h.session.watch('B');
  await h.settle();
  assert.equal(h.sent.filter((m) => m.method === 'Page.startScreencast').at(-1)!.params.maxWidth, 2880);
});

test('loading: a navigation started here is in flight until the browser answers it', async () => {
  let answer: (() => void) | null = null;
  const h = harness({
    reply: (m) => {
      if (m.method === 'Page.navigate') { answer = () => h.sock().deliver({ id: m.id, result: { frameId: 'f' } }); return undefined; }
      return browser(m);
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  const going = h.session.navigate('slow.example');
  await h.settle();
  assert.equal(h.state.loading, true);
  answer!();
  assert.equal(await going, true);
  await h.settle();
  assert.equal(h.state.loading, false);
});

test('input for a person on a Mac: ⌘ goes as Ctrl, ⌘V is a paste, Shift+Esc reaches the page, a held key repeats', () => {
  const mac = { metaAsCtrl: true };
  assert.equal(keyParams('keyDown', { key: 'a', code: 'KeyA', keyCode: 65, metaKey: true }, mac)!.modifiers, 2);
  assert.equal(keyParams('keyDown', { key: 'a', code: 'KeyA', keyCode: 65, metaKey: true }, mac)!.text, undefined);
  assert.deepEqual(keyParams('keyDown', { key: 'Meta', code: 'MetaLeft', keyCode: 91, metaKey: true }, mac),
    { type: 'rawKeyDown', text: undefined, key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 2 });
  // Off a Mac, ⌘ (the Windows key) stays Meta.
  assert.equal(keyParams('keyDown', { key: 'a', code: 'KeyA', keyCode: 65, metaKey: true })!.modifiers, 4);
  assert.equal(mouseParams('mousePressed', { clientX: 0, clientY: 0, button: 0, buttons: 1, detail: 1, metaKey: true }, { left: 0, top: 0, width: 10, height: 10 }, { w: 10, h: 10 }, mac).modifiers, 2);
  assert.equal(isPasteKey({ key: 'v', metaKey: true }, mac), true);
  assert.equal(isPasteKey({ key: 'v', ctrlKey: true }), true);
  assert.equal(isPasteKey({ key: 'v', metaKey: true }), false);
  assert.equal(isPasteKey({ key: 'v', ctrlKey: true, shiftKey: true }), false);
  assert.equal(keyParams('keyDown', { key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true }), null);
  assert.deepEqual(keyParams('keyDown', { key: 'Escape', code: 'Escape', keyCode: 27, shiftKey: true }, { sendEscape: true }),
    { type: 'rawKeyDown', text: undefined, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27, modifiers: 0 });
  assert.equal(keyParams('keyDown', { key: 'x', code: 'KeyX', keyCode: 88, repeat: true })!.autoRepeat, true);
  assert.equal(keyParams('keyUp', { key: 'x', code: 'KeyX', keyCode: 88, repeat: true })!.autoRepeat, undefined);
  // Tab and Enter go to the page (focus moves there, a form submits).
  assert.deepEqual([keyParams('keyDown', { key: 'Tab', code: 'Tab', keyCode: 9 })!.type, keyParams('keyDown', { key: 'Tab', code: 'Tab', keyCode: 9 })!.windowsVirtualKeyCode], ['rawKeyDown', 9]);
});

test('a drag that leaves the canvas keeps the page\'s edge; line and page wheel steps become pixels', () => {
  const r = { left: 100, top: 100, width: 640, height: 360 }, v = { w: 1280, h: 720 };
  assert.deepEqual(toPage({ clientX: 20, clientY: 900 }, r, v), { x: 0, y: 719 });
  assert.deepEqual(toPage({ clientX: 2000, clientY: 50 }, r, v), { x: 1279, y: 0 });
  assert.equal(heldButton(1), 'left'); assert.equal(heldButton(4), 'middle'); assert.equal(heldButton(0), 'none');
  // 3 lines at 40 px, doubled from the half-size canvas.
  assert.equal(wheelParams({ clientX: 400, clientY: 200, deltaX: 0, deltaY: 3, deltaMode: 1 }, r, v).deltaY, 240);
  // One page: the canvas's height, doubled.
  assert.equal(wheelParams({ clientX: 400, clientY: 200, deltaX: 0, deltaY: 1, deltaMode: 2 }, r, v).deltaY, 720);
});

/** A CDP socket for ownerChannel: answers attach and records what was sent and whether it was closed. */
function ownerSocket(reply: (m: Sent) => any) {
  const sent: Sent[] = [];
  let closed = false;
  const sock: SocketLike = {
    readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
    send(data: string) {
      const m = JSON.parse(data) as Sent; sent.push(m);
      const r = reply(m);
      if (r !== undefined) queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify({ id: m.id, ...r }) }));
    },
    close() { closed = true; this.readyState = 3; },
  };
  queueMicrotask(() => { sock.readyState = 1; sock.onopen?.(); });
  return { sock, sent, closed: () => closed };
}

test('the owner\'s connection: one socket per call, attached flat to the page, closed after; its URL minted once while fresh', async () => {
  let mints = 0, clock = 0;
  const opened: string[] = [], socks: ReturnType<typeof ownerSocket>[] = [];
  const chan = ownerChannel(async () => ({ url: `wss://3000-x.sbx.platinum.dev/?t=owner${++mints}`, exp: new Date(clock + 60_000).toISOString() }), (u) => {
    opened.push(u);
    const s = ownerSocket((m) => (m.method === 'Target.attachToTarget' ? { result: { sessionId: 'S1' } } : { result: { ok: m.method } }));
    socks.push(s);
    return s.sock;
  }, { now: () => clock, setTimeout: () => 0 });
  const r = await chan('T1', (send) => send('Page.navigate', { url: 'https://a.example/' }));
  assert.deepEqual(r.result, { ok: 'Page.navigate' });
  assert.deepEqual(socks[0]!.sent.map((m) => [m.method, m.params, m.sessionId]), [
    ['Target.attachToTarget', { targetId: 'T1', flatten: true }, undefined],
    ['Page.navigate', { url: 'https://a.example/' }, 'S1'],
  ]);
  assert.equal(socks[0]!.closed(), true);
  // A browser-level call: no attach. The URL is reused while it has 30 s or more left, then minted again.
  await chan(null, (send) => send('Target.createTarget', { url: 'about:blank' }));
  assert.deepEqual(socks[1]!.sent.map((m) => [m.method, m.sessionId]), [['Target.createTarget', undefined]]);
  assert.equal(mints, 1);
  clock = 40_000;
  await chan(null, (send) => send('Target.createTarget', { url: 'about:blank' }));
  assert.equal(mints, 2);
  assert.deepEqual(opened.map((u) => u.slice(-6)), ['owner1', 'owner1', 'owner2']);
  // A tab it cannot attach to fails the call, and the socket is closed still.
  const bad = ownerChannel(async () => ({ url: 'wss://x/?t=o' }), () => ownerSocket((m) => (m.method === 'Target.attachToTarget' ? { error: { message: 'No target with given id' } } : { result: {} })).sock);
  await assert.rejects(bad('gone', (send) => send('Page.navigate', { url: 'https://a.example/' })), /No target with given id/);
  assert.ok(OWNER_CALL_MS >= 5000);
});


test('a drive link refusing an address keeps the tab strip on the link: the next address still goes there, never to the owner\'s connection', async () => {
  // The review: one refused address (localhost:3000) used to send every later call over the owner's CDP URL,
  // which the person's own handoff holds, so the address bar died while they drove.
  let opened = 0;
  const owner: OwnerChannel = async (_t, run) => { opened++; return run(async () => ({ result: { frameId: 'f' } })); };
  const drive = (m: Sent) => {
    if (m.method === 'Platinum.getLiveInfo') return { result: { mode: 'drive' } };
    if (m.method === 'Page.navigate') {
      return /^https:\/\/[a-z.]+\.example\//.test(m.params.url) ? { result: { frameId: 'f' } }
        : { error: { code: -32602, message: 'Page.navigate with these parameters is refused: a drive live link watches, sends input and opens or moves web pages, nothing else' } };
    }
    return browser(m);
  };
  const h = harness({ owner, reply: drive });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.watched, 'A');
  assert.equal(await h.session.navigate('localhost:3000'), false);
  assert.match(String(h.state.navError), /https:\/\/localhost:3000\/ is not on the public web: this view opens only public web pages/);
  assert.equal(await h.session.navigate('b.example'), true);
  assert.equal(h.state.navError, '');
  assert.deepEqual(h.sent.filter((m) => m.method === 'Page.navigate').map((m) => [m.params.url, m.sessionId]),
    [['https://localhost:3000/', 's-A'], ['https://b.example/', 's-A']]);
  assert.equal(opened, 0);
});

test('only a refused method sends calls to the owner\'s connection: not refused parameters, not a tab the link does not act in, never on a drive link', () => {
  const err = (code: number, message: string) => ({ error: { code, message } });
  const method = err(-32601, 'Target.createTarget is refused: a control live link sends input and watches, nothing else');
  const params = err(-32602, 'Page.navigate with these parameters is refused: a drive live link watches, sends input and opens or moves web pages, nothing else');
  const tab = err(-32601, 'Page.navigate is refused on chrome://newtab/, which is not a web page: a control live link sends input and watches, nothing else');
  assert.equal(refusal(method, 'control'), 'method');
  assert.equal(refusal(method, null), 'method');
  assert.equal(refusal(method, 'drive'), 'params');
  assert.equal(refusal(params, 'control'), 'params');
  assert.equal(refusal(tab, 'control'), 'tab');
  assert.equal(refusal(tab, 'drive'), 'tab');
  // A browser's own refusal (a restricted browser's filter) is not the link's.
  assert.equal(refusal(err(-32602, 'Page.navigate with these parameters is refused: this browser was created with cdp_access "restricted"'), 'control'), null);
  assert.equal(refusal({ result: {} } as any, 'control'), null);
});

test('a control link refusing a tab it does not act in keeps later calls on the link', async () => {
  let opened = 0;
  const owner: OwnerChannel = async (_t, run) => { opened++; return run(async () => ({ result: {} })); };
  let n = 0;
  const h = harness({
    owner,
    reply: (m) => (m.method === 'Page.navigate'
      ? (n++ === 0 ? { error: { code: -32601, message: 'Page.navigate is refused on chrome://newtab/, which is not a web page: a control live link sends input and watches, nothing else' } } : { result: { frameId: 'f' } })
      : browser(m)),
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(await h.session.navigate('a.example'), false);
  assert.match(String(h.state.navError), /this tab is on a page the live view does not act in; open a new tab/);
  assert.equal(await h.session.navigate('a.example'), true);
  assert.equal(opened, 0);
  assert.equal(h.sent.filter((m) => m.method === 'Page.navigate').length, 2);
});

test('the link\'s mode reaches the view (Platinum.getLiveInfo), so it knows which tabs a drive link does not show', async () => {
  const h = harness({ reply: (m) => (m.method === 'Platinum.getLiveInfo' ? { result: { mode: 'drive' } } : browser(m)) });
  assert.equal(h.state.mode, undefined);
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.mode, 'drive');
  // A socket that is not a live link (no Platinum.* answer) leaves it unknown.
  const plain = harness({ reply: (m) => (m.method === 'Platinum.getLiveInfo' ? { error: { code: -32601, message: "'Platinum.getLiveInfo' wasn't found" } } : browser(m)) });
  plain.sock().onopen?.();
  for (let i = 0; i < 10; i++) await plain.settle();
  assert.equal(plain.state.mode, undefined);
});

test('handing control back: the person\'s tabs are never the agent\'s; a popup the agent\'s page opens is; front() brings a tab forward', async () => {
  const h = harness({
    follow: false,
    reply: (m) => {
      if (m.method === 'Target.createTarget') return { result: { targetId: 'P' } };
      if (m.method === 'Page.bringToFront') return { result: {} };
      return browser(m);
    },
  });
  h.sock().onopen?.();
  for (let i = 0; i < 10; i++) await h.settle();
  assert.equal(h.state.agent, 'A');
  // The person opens a tab (its targetCreated comes first, as from Chromium): it is theirs, not the agent's.
  h.sock().deliver({ method: 'Target.targetCreated', params: { targetInfo: page('P', 'about:blank') } });
  assert.equal(await h.session.openTab(), 'P');
  await h.settle();
  assert.equal(h.state.tabs!.find((t) => t.id === 'P')!.by, 'person');
  assert.equal(h.state.agent, 'A');
  // The person browses in it: still not the agent's.
  h.sock().deliver({ method: 'Target.targetInfoChanged', params: { targetInfo: page('P', 'https://p.example/', 'P') } });
  assert.equal(h.state.agent, 'A');
  // A popup the agent's page opens while the person drives: listed at once, and the agent's.
  h.sock().deliver({ method: 'Target.targetCreated', params: { targetInfo: page('Q', 'https://pop.example/', 'Popup') } });
  assert.equal(h.state.agent, 'Q');
  assert.equal(h.state.watched, 'P');   // follow is off while the person drives: the view stays
  // Handing back: the agent's tab comes to the front, attached first.
  const going = h.session.front('Q');
  for (let i = 0; i < 5; i++) await h.settle();
  assert.equal(await going, true);
  assert.equal(h.state.watched, 'Q');
  const fronted = h.sent.filter((m) => m.method === 'Page.bringToFront').map((m) => m.sessionId);
  assert.deepEqual(fronted, ['s-Q']);
  // The shown tab is brought forward directly; an unknown one is not.
  assert.equal(await h.session.front('Q'), true);
  assert.equal(await h.session.front('nope'), false);
  // Another client attaching to the person's tab makes it the agent's from then on.
  h.sock().deliver({ method: 'Target.targetInfoChanged', params: { targetInfo: { ...page('P', 'https://p.example/next', 'P'), attached: true } } });
  // (Its activity then counts like any tab's; the harness clock is fixed, so ties go to the later listed.)
  assert.equal(h.state.tabs!.find((t) => t.id === 'P')!.by, undefined);
});
