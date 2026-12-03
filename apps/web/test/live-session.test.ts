// The shared live view session (app/dashboard/live-session.ts), on a scripted CDP socket: what it
// sends on connect, how it picks and follows the agent's tab, frames and acks, input and the
// Platinum.* calls a live link adds; the input mapping; and which socket a live page may open.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keyParams, linkFromFragment, modifiers, mouseParams, normalizeAddress, openLiveSession, wheelParams, type LiveSnapshot, type SocketLike,
} from '../app/dashboard/live-session';

type Sent = { id: number; method: string; params: any; sessionId?: string };

/** A CDP browser socket that answers from `reply` and records what the session sent. */
function harness(opts: { follow?: boolean; reply?: (m: Sent) => any; now?: number } = {}) {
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
  const tail = h.sent.slice(-3);
  assert.deepEqual(tail.map((m) => [m.method, m.sessionId]), [['Target.attachToTarget', undefined], ['Page.startScreencast', 's-A'], ['Page.captureScreenshot', 's-A']]);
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
  assert.deepEqual(mouseParams('mouseMoved', { ...ev, button: 0, detail: 0 }, r, v), { type: 'mouseMoved', x: 800, y: 500, button: 'none', buttons: 2, clickCount: 0, modifiers: 8 });
  assert.deepEqual(wheelParams({ clientX: 10, clientY: 20, deltaX: 0, deltaY: 120 }, r, v), { type: 'mouseWheel', x: 0, y: 0, deltaX: 0, deltaY: 120, modifiers: 0 });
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
  assert.equal(h.state.note, 'no open page');
  assert.equal(await h.session.navigate('ok.example'), true);
  assert.deepEqual(h.sent.find((m) => m.method === 'Target.createTarget')!.params, { url: 'https://ok.example/' });
  assert.equal(h.state.watched, 'T');
  assert.equal(await h.session.openTab('https://no.example/'), null);
  assert.match(String(h.state.note), /could not open a tab: refused by the filter/);
});
