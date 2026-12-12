// The full-size browser view's logic (app/dashboard/browser-view.ts): what the screen shows for every state
// of the browser and its live socket, who drives, how the frame fits any box on any screen, the address
// bar's rules, which tab shows after a close, the reconnect backoff, the facts row and the view's URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  activeHandoff, addressTarget, canQueue, controllerOf, expiryFact, liveWanted, slowHint, displayUrl, fitRect, hiddenTab, hiddenText, hueOf, isInteractive, isSecure, isTransitional, needsRescreen, privateHost,
  nextAfterClose, openedNote, openViewTab, phaseOf, pressTakes, releasePlan, proxyLine, reconnectDelay, screencastSize, screenNote, searchWithView, SEARCH_URL, timeLeft, uaSummary,
  uptime, viewHref, viewIdFromSearch,
} from '../app/dashboard/browser-view';

const live = (state: string) => ({ state });

test('the screen: every browser status and live state has one phase; an action this page started wins', () => {
  assert.equal(phaseOf(null, live('idle')), 'loading');
  assert.equal(phaseOf({}, live('idle')), 'loading');
  // Not read yet, the view connects anyway: a page on screen is a running browser's, before the read says so.
  assert.equal(phaseOf(null, live('connecting')), 'loading');
  assert.equal(phaseOf(null, live('closed')), 'loading');
  assert.equal(phaseOf(null, live('live')), 'live');
  assert.equal(phaseOf(null, live('empty')), 'empty');
  assert.equal(phaseOf(null, live('live'), null, true), 'gone');
  for (const s of ['starting', 'resuming', 'pausing', 'unresponsive', 'paused', 'failed']) assert.equal(phaseOf({ status: s }, live('idle')), s);
  assert.equal(phaseOf({ status: 'running' }, live('idle')), 'connecting');
  assert.equal(phaseOf({ status: 'running' }, live('connecting')), 'connecting');
  assert.equal(phaseOf({ status: 'running' }, live('live')), 'live');
  assert.equal(phaseOf({ status: 'running' }, live('empty')), 'empty');
  assert.equal(phaseOf({ status: 'running' }, live('closed')), 'lost');
  // One read whose probe of Chromium failed does not take down a socket that shows the page (Dev, 12-05:
  // after a failed navigation the view was torn down and reconnected 2.3 s later).
  assert.equal(phaseOf({ status: 'unresponsive' }, live('live')), 'live');
  assert.equal(phaseOf({ status: 'unresponsive' }, live('empty')), 'empty');
  assert.equal(phaseOf({ status: 'unresponsive' }, live('closed')), 'unresponsive');
  assert.equal(phaseOf({ status: 'starting' }, live('live')), 'live');
  // Where Chromium is gone or going, the read wins whatever the socket says.
  for (const s of ['paused', 'pausing', 'failed'] as const) assert.equal(phaseOf({ status: s }, live('live')), s);
  assert.equal(phaseOf({ status: 'deleted' }, live('live')), 'gone');
  // A status the view does not know reads as starting (it is read again until it settles), never as live.
  assert.equal(phaseOf({ status: 'warming' }, live('live')), 'starting');
  // Pressed here, before the browser says so.
  assert.equal(phaseOf({ status: 'running' }, live('live'), 'pausing…'), 'pausing');
  assert.equal(phaseOf({ status: 'paused' }, live('idle'), 'resuming…'), 'resuming');
  assert.equal(phaseOf({ status: 'running' }, live('live'), 'deleting…'), 'deleting');
  // Deleted, or a 404 on read.
  assert.equal(phaseOf({ status: 'running' }, live('live'), null, true), 'gone');
  assert.equal(phaseOf({ status: 'deleted' }, live('idle')), 'gone');
  // An instant release reads `deleting` until its sandbox is gone: already gone to the view.
  assert.equal(phaseOf({ status: 'deleting' }, live('live')), 'gone');
  assert.deepEqual(['live', 'empty', 'paused', 'connecting'].map((p) => isInteractive(p as any)), [true, false, false, false]);
  assert.deepEqual(['starting', 'resuming', 'pausing', 'deleting', 'unresponsive', 'paused', 'live'].map((p) => isTransitional(p as any)),
    [true, true, true, true, true, false, false]);
});

test('who drives: you, the agent, or someone else on a handoff of their own', () => {
  const now = Date.parse('2026-12-03T22:00:00Z');
  const theirs = { id: 'hnd_B', status: 'active', expires_at: '2026-12-03T22:10:00Z' };
  assert.equal(controllerOf({ interacting: false, handoff: null, mine: null, now }), 'agent');
  assert.equal(controllerOf({ interacting: true, handoff: null, mine: null, now }), 'you');
  assert.equal(controllerOf({ interacting: true, handoff: { ...theirs, id: 'hnd_A' }, mine: 'hnd_A', now }), 'you');
  assert.equal(controllerOf({ interacting: false, handoff: theirs, mine: null, now }), 'other');
  assert.equal(controllerOf({ interacting: true, handoff: theirs, mine: 'hnd_A', now }), 'other');
  // An ended handoff, or one past its timeout, holds nothing.
  assert.equal(controllerOf({ interacting: false, handoff: { ...theirs, status: 'done' }, mine: null, now }), 'agent');
  assert.equal(controllerOf({ interacting: false, handoff: { ...theirs, expires_at: '2026-12-03T21:59:00Z' }, mine: null, now }), 'agent');
  assert.equal(activeHandoff(undefined, now), false);
  // Watching, a press on the live page takes control (#3950); not someone else's, and not a page that is not live.
  assert.equal(pressTakes({ type: 'mousePressed', controller: 'agent', phase: 'live' }), true);
  assert.equal(pressTakes({ type: 'mousePressed', controller: 'other', phase: 'live' }), false);
  assert.equal(pressTakes({ type: 'mousePressed', controller: 'you', phase: 'live' }), false);
  assert.equal(pressTakes({ type: 'mousePressed', controller: 'agent', phase: 'lost' }), false);
  assert.equal(pressTakes({ type: 'mouseMoved', controller: 'agent', phase: 'live' }), false);
});

test('the frame fits its box with the page\'s aspect, in whole pixels, centred', () => {
  // A 1920x1080 page in a wide box: height-bound, centred horizontally.
  assert.deepEqual(fitRect(1440, 700, 1920, 1080), { width: 1244, height: 700, left: 98, top: 0 });
  // In a tall box: width-bound, centred vertically.
  assert.deepEqual(fitRect(390, 700, 1920, 1080), { width: 390, height: 219, left: 0, top: 240 });
  // The page's own odd size (a headless 1920x905) is kept exactly.
  const r = fitRect(1120, 740, 1920, 905);
  assert.equal(r.width, 1120);
  assert.ok(Math.abs(r.width / r.height - 1920 / 905) < 0.005);
  // No page size yet: 16:9. No box: nothing.
  assert.deepEqual(fitRect(1600, 900, 0, 0), { width: 1600, height: 900, left: 0, top: 0 });
  assert.deepEqual(fitRect(0, 900, 1920, 1080), { width: 0, height: 0, left: 0, top: 0 });
  for (const [w, h] of [[1001, 777], [333, 999], [1440, 811]]) {
    const f = fitRect(w, h, 1366, 768);
    assert.ok(Number.isInteger(f.width) && Number.isInteger(f.height) && Number.isInteger(f.left) && Number.isInteger(f.top));
    assert.ok(f.width <= w && f.height <= h);
  }
});

test('frames are as sharp as the screen: the box in device pixels, capped; a small resize keeps the stream', () => {
  assert.deepEqual(screencastSize({ width: 1244, height: 700 }, 2), { maxWidth: 2488, maxHeight: 1400 });
  assert.deepEqual(screencastSize({ width: 1244, height: 700 }, 1), { maxWidth: 1244, maxHeight: 700 });
  // A 5K screen asks for at most the cap; a dpr below 1 is read as 1, above 3 as 3.
  assert.deepEqual(screencastSize({ width: 2400, height: 1350 }, 2), { maxWidth: 2560, maxHeight: 1600 });
  assert.deepEqual(screencastSize({ width: 600, height: 400 }, 0.5), { maxWidth: 600, maxHeight: 400 });
  assert.deepEqual(screencastSize({ width: 600, height: 400 }, 4), { maxWidth: 1800, maxHeight: 1200 });
  // A tiny box still asks for readable frames.
  assert.deepEqual(screencastSize({ width: 100, height: 60 }, 1), { maxWidth: 320, maxHeight: 200 });
  assert.equal(needsRescreen(null, { maxWidth: 1000, maxHeight: 600 }), true);
  assert.equal(needsRescreen({ maxWidth: 1000, maxHeight: 600 }, { maxWidth: 1100, maxHeight: 640 }), false);
  assert.equal(needsRescreen({ maxWidth: 1000, maxHeight: 600 }, { maxWidth: 2000, maxHeight: 1200 }), true);
  assert.equal(needsRescreen({ maxWidth: 1000, maxHeight: 600 }, { maxWidth: 800, maxHeight: 600 }), true);
});

test('the address bar: a URL opens, words search, other schemes are searched as text, never opened', () => {
  assert.deepEqual(addressTarget('example.com'), { url: 'https://example.com/', search: false });
  assert.deepEqual(addressTarget('  http://localhost:3000/x  '), { url: 'http://localhost:3000/x', search: false });
  assert.deepEqual(addressTarget('platinum browsers'), { url: SEARCH_URL + 'platinum%20browsers', search: true });
  assert.deepEqual(addressTarget('javascript:alert(1)'), { url: SEARCH_URL + 'javascript%3Aalert(1)', search: true });
  assert.deepEqual(addressTarget('file:///etc/passwd'), { url: SEARCH_URL + 'file%3A%2F%2F%2Fetc%2Fpasswd', search: true });
  assert.equal(addressTarget('   '), null);
  // Shown without https:// and a bare trailing slash; a blank tab shows nothing.
  assert.equal(displayUrl('https://example.com/'), 'example.com');
  assert.equal(displayUrl('https://example.com/a/?q=1'), 'example.com/a/?q=1');
  assert.equal(displayUrl('http://example.com/'), 'http://example.com/');
  assert.equal(displayUrl('about:blank'), '');
  assert.equal(displayUrl('chrome://newtab/'), '');
  assert.equal(displayUrl(''), '');
  assert.equal(displayUrl('data:text/html,hi'), 'data:text/html,hi');
  assert.deepEqual([isSecure('https://a.b/'), isSecure('http://a.b/'), isSecure('')], [true, false, false]);
});

test('closing a tab shows the one to its right, else its left; closing another keeps the shown one', () => {
  const ids = ['A', 'B', 'C'];
  assert.equal(nextAfterClose(ids, 'B', 'B'), 'C');
  assert.equal(nextAfterClose(ids, 'C', 'C'), 'B');
  assert.equal(nextAfterClose(ids, 'A', 'C'), 'C');
  assert.equal(nextAfterClose(['A'], 'A', 'A'), null);
  assert.equal(nextAfterClose(ids, 'Z', 'B'), 'B');
  assert.equal(nextAfterClose(ids, 'A', null), 'B');
  // One site, one colour; no site, no colour.
  assert.equal(hueOf('https://www.example.com/a'), hueOf('https://example.com/b'));
  assert.equal(hueOf('about:blank'), -1);
  assert.ok(hueOf('https://news.ycombinator.com/') % 45 === 0);
});

test('a lost connection retries at once, then at 1, 2, 4, 8, then every 10 seconds', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(reconnectDelay), [0, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
});

test('the facts: uptime, the proxy exit, the identity a page reads, a handoff\'s time left', () => {
  const now = Date.parse('2026-12-03T22:00:00Z');
  assert.equal(uptime('2026-12-03T21:59:15Z', now), '45 s');
  assert.equal(uptime('2026-12-03T21:48:00Z', now), '12 m');
  assert.equal(uptime('2026-12-03T18:55:00Z', now), '3 h 5 m');
  assert.equal(uptime('2026-12-03T19:00:00Z', now), '3 h');
  assert.equal(uptime('2026-12-01T18:00:00Z', now), '2 d 4 h');
  assert.equal(uptime(null, now), '');
  assert.equal(uptime('not a date', now), '');
  assert.equal(proxyLine(null), 'Direct');
  assert.equal(proxyLine({ type: 'managed', country: 'US', exit_ip: '66.93.14.182' }), 'Residential · US · 66.93.14.182');
  assert.equal(proxyLine({ type: 'managed', country: null, exit_ip: null }), 'Residential');
  assert.equal(proxyLine({ type: 'custom', country: 'DE', server: 'socks5://p:1080' }), 'Own proxy · DE');
  assert.deepEqual(uaSummary('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'),
    { os: 'Windows', chrome: '142', headless: false });
  assert.deepEqual(uaSummary('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'),
    { os: 'macOS', chrome: '141', headless: false });
  assert.deepEqual(uaSummary('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36'),
    { os: 'Linux', chrome: '155', headless: true });
  assert.equal(uaSummary(''), null);
  assert.equal(uaSummary('curl/8.0'), null);
  assert.equal(timeLeft('2026-12-03T22:09:41Z', now), '9:41');
  assert.equal(timeLeft('2026-12-03T22:00:05Z', now), '0:05');
  assert.equal(timeLeft('2026-12-03T21:59:00Z', now), '');
  assert.equal(timeLeft(null, now), '');
});

test('the view\'s URL: ?browser=<id> opens it, other params stay, anything else is no view', () => {
  assert.equal(viewIdFromSearch('?browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2'), 'brw_01M8YZZ0XBR8QFC8YK27BTGXV2');
  assert.equal(viewIdFromSearch('?x=1&browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2'), 'brw_01M8YZZ0XBR8QFC8YK27BTGXV2');
  for (const bad of ['', '?browser=', '?browser=sbx_01M8YZZ0XBR8QFC8YK27BTGXV2', '?browser=brw_x', '?browser=brw_01M8%22%3E%3Cimg', '?browser=../../v1']) {
    assert.equal(viewIdFromSearch(bad), null, bad);
  }
  assert.equal(searchWithView('', 'brw_01M8YZZ0XBR8QFC8YK27BTGXV2'), '?browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2');
  assert.equal(searchWithView('?state=s&installation_id=1', 'brw_01M8YZZ0XBR8QFC8YK27BTGXV2'), '?state=s&installation_id=1&browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2');
  assert.equal(searchWithView('?browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2', null), '');
  assert.equal(searchWithView('?a=1&browser=brw_01M8YZZ0XBR8QFC8YK27BTGXV2', null), '?a=1');
});

test('the view opens in a browser tab of its own, at its own address, cut off from the dashboard; a blocked tab is null', () => {
  const id = 'brw_01M8YZZ0XBR8QFC8YK27BTGXV2';
  assert.equal(viewHref(id), `/dashboard?browser=${id}#browsers`);
  assert.equal(viewIdFromSearch(viewHref(id).split('#')[0]!.slice('/dashboard'.length)), id);
  const opened: Array<[string, string]> = [];
  const win = { opener: {} as unknown };
  assert.equal(openViewTab((u, t) => { opened.push([u, t]); return win; }, viewHref(id)), win);
  assert.deepEqual(opened, [[viewHref(id), '_blank']]);
  assert.equal(win.opener, null);
  assert.equal(openViewTab(() => null, viewHref(id)), null);
});

const src = (p: string) => readFileSync(join(import.meta.dirname, '..', 'app/dashboard', p), 'utf8');

test('Open, the panel\'s screen and Launch & open: the full-size view in a tab of its own; in place only when the tab is blocked', () => {
  const tab = src('BrowsersTab.tsx');
  assert.match(tab, /const openFull = useCallback\(\(bid\) => \{ if \(!openViewTab\(\(u, t\) => window\.open\(u, t\), viewHref\(bid\)\)\) openView\(bid\); \}, \[openView\]\);/);
  // The list's Open and the panel's (its button and its screen) all go through openFull.
  assert.match(tab, /title: 'Open in a new tab', 'aria-label': 'open ' \+ label\(b\) \+ ' in a new tab', onClick: \(\) => openFull\(b\.id\)/);
  assert.match(tab, /onFull: \(\) => openFull\(openId\)/);
  assert.doesNotMatch(tab, /onClick: \(\) => openView\(/);
  // Launch & open: the tab is opened in the click (NewBrowserPanel's onLaunch, before the create's await), then sent to the view.
  assert.match(tab, /h\(NewBrowserPanel, \{ api, ui, me, onClose: \(\) => setShowNew\(false\), onLaunch: launchTab,/);
  assert.match(tab, /if \(b\?\.id && tab && !tab\.closed\) tab\.location\.replace\(viewHref\(b\.id\)\); else if \(open && b\?\.id\) openView\(b\.id\);/);
  const panel = src('NewBrowserPanel.tsx');
  const launch = panel.slice(panel.indexOf('const launch = async'), panel.indexOf('// ⌘↵'));
  const opens = launch.indexOf('const tab = onLaunch?.() ?? null;'), posts = launch.indexOf("await api.post('/v1/browsers'");
  assert.ok(opens > 0 && posts > opens, 'the tab opens before the create awaits');
  assert.ok(launch.indexOf('if (out.error) return refuse(out);') < opens, 'a refused form opens no tab');
  assert.match(launch, /onCreated\(r, alive\.current, tab\);/);
  assert.match(launch, /catch \(e\) \{\n      try \{ tab\?\.close\(\); \} catch/);
});

test('the New Tab page renders: an empty New Tab, live, the omnibox focused, Take control on; + and the omnibox go on the drive link', () => {
  const view = src('BrowserView.tsx');
  assert.match(view, /const ntp = !!cur && phase === 'live' && isEmptyTab\(cur\);/);
  assert.match(view, /ntp \? h\(NewTabSurface, \{ key: cur\.id, own: isNewTabPage\(cur\.url\), live, enabled: canOpen,/);
  // No frame (there is none), the New Tab surface instead of a card.
  assert.match(view, /\+ \(!hidden && !ntp && \(phase === 'live'/);
  assert.match(view, /onFocus: \(\) => addrRef\.current\?\.focus\(\),\n\s*onDone: \(\) => \{ if \(interactRef\.current\) cvRef\.current\?\.focus\(\{ preventScroll: true \}\); \} \}\)/);
  assert.match(view, /useEffect\(\(\) => \{ if \(ntp\) setTimeout\(\(\) => addrRef\.current\?\.focus\(\), 0\); \}, \[ntp, live\.watched\]\);/);
  // Take control: on while live and shown (the New Tab is live and not hidden); its keys go to the omnibox.
  assert.match(view, /h\(ControlChip, \{ controller, enabled: canDrive && phase === 'live' && !hidden,/);
  assert.equal(hiddenTab('chrome://newtab/', 'drive'), null);
  assert.equal(phaseOf({ status: 'running' }, live('live')), 'live');
  assert.match(view, /if \(isEmptyTab\(lv\.tabs\.find\(\(t\) => t\.id === lv\.watched\)\)\) addrRef\.current\?\.focus\(\); else cvRef\.current\?\.focus\(\{ preventScroll: true \}\);/);
  // The omnibox: Enter sends addressTarget's URL to live.navigate (live-session.ts: the shown tab, or a new one from the New Tab).
  assert.match(view, /const to = addressTarget\(text\);\n    if \(!to\) return;[\s\S]{0,80}const ok = await live\.navigate\(to\.url\);/);
  // +: a real new tab, then the omnibox focused for its address.
  assert.match(view, /const newTab = async \(\) => \{\n    const tid = await live\.openTab\(\);\n    if \(tid\) setTimeout\(\(\) => \{ addrRef\.current\?\.focus\(\); addrRef\.current\?\.select\(\); \}, 0\);/);
  assert.match(view, /h\(TabStrip, \{ live, enabled: canDrive, canNew: canOpen, onNew: newTab, onClose: closeTab,/);
  // A drive link the API refused is said as that, never as a lost connection.
  assert.match(view, /if \(String\(live\.note \|\| ''\)\.startsWith\(DRIVE_REFUSED\)\)/);
});

test('a tab the live view does not show: Chromium\'s own pages and its DevTools port on any link; loopback and private addresses on a drive link', () => {
  // No link shows these.
  for (const mode of ['drive', 'control', 'view', null]) {
    assert.deepEqual(hiddenTab('chrome://settings/', mode), { kind: 'internal', where: 'chrome://settings' });
    // The New Tab page is not "hidden": the view shows it as an empty New Tab (BrowserView.tsx NewTabSurface).
    assert.equal(hiddenTab('chrome://newtab/', mode), null);
    assert.equal(hiddenTab('chrome://new-tab-page/', mode), null);
    assert.deepEqual(hiddenTab('chrome-error://chromewebdata/', mode), { kind: 'internal', where: 'chrome-error://chromewebdata' });
    assert.deepEqual(hiddenTab('file:///etc/hosts', mode), { kind: 'internal', where: 'file:///etc/hosts' });
    assert.deepEqual(hiddenTab('http://127.0.0.1:9222/json/version', mode), { kind: 'devtools', where: '127.0.0.1:9222' });
    assert.deepEqual(hiddenTab('https://a.example:9222/', mode), { kind: 'devtools', where: 'a.example:9222' });
  }
  // A drive link (the dashboard's), or one that has not said yet, does not show a loopback or private address.
  for (const mode of ['drive', null]) {
    assert.deepEqual(hiddenTab('http://localhost:3000/app', mode), { kind: 'private', where: 'localhost:3000' });
    assert.deepEqual(hiddenTab('http://0x7f000001:8080/', mode), { kind: 'private', where: '127.0.0.1:8080' });
    assert.deepEqual(hiddenTab('http://192.168.1.20/', mode), { kind: 'private', where: '192.168.1.20' });
    assert.deepEqual(hiddenTab('http://[::1]:5000/', mode), { kind: 'private', where: '[::1]:5000' });
  }
  // A view or control link (an older API) shows a local app; nobody hides the public web or a blank page.
  assert.equal(hiddenTab('http://localhost:3000/', 'control'), null);
  assert.equal(hiddenTab('http://10.0.0.5/', 'view'), null);
  for (const url of ['https://example.com/', 'about:blank', '', 'data:text/html,hi', 'http://100.128.0.1/', 'http://172.32.0.1/']) assert.equal(hiddenTab(url, 'drive'), null, url);
  assert.deepEqual(['localhost', 'app.localhost', '10.1.2.3', '172.16.0.1', '172.31.9.9', '169.254.169.254', '100.64.0.1', '0.0.0.0', '[fd00::1]', '[fe80::1]', '[::ffff:7f00:1]'].map(privateHost),
    Array(11).fill(true));
  assert.deepEqual(['example.com', '8.8.8.8', '172.15.0.1', '[2001:db8::1]'].map(privateHost), [false, false, false, false]);
  // What the placeholder says, naming where the tab is.
  assert.equal(hiddenText({ kind: 'private', where: 'localhost:3000' }).body,
    'This tab is on a private or internal address (localhost:3000). The live view shows only public web pages.');
  assert.match(hiddenText({ kind: 'internal', where: 'chrome://newtab' }).body, /browser's own pages \(chrome:\/\/newtab\)/);
  assert.match(hiddenText({ kind: 'devtools', where: '127.0.0.1:9222' }).body, /DevTools port \(127\.0\.0\.1:9222\)\. The live view never shows it\./);
});

test('handing control back: the agent\'s tab to the front, and the tabs the person opened named', () => {
  const tabs = [{ id: 'A' }, { id: 'P1', by: 'person' }, { id: 'P2', by: 'person' }, { id: 'OLD', by: 'person' }, { id: 'Q' }];
  // OLD was the person's before this control began; the agent's newest activity is the popup Q.
  assert.deepEqual(releasePlan(tabs, 'Q', ['OLD']), { front: 'Q', opened: ['P1', 'P2'] });
  // The agent's tab closed meanwhile, or there is none: nothing to bring forward.
  assert.deepEqual(releasePlan(tabs, 'GONE', []), { front: null, opened: ['P1', 'P2', 'OLD'] });
  assert.deepEqual(releasePlan([], null, []), { front: null, opened: [] });
  assert.deepEqual(openedNote(2), { text: 'You opened 2 tabs', sub: 'they stay open for the agent' });
  assert.deepEqual(openedNote(1), { text: 'You opened 1 tab', sub: 'it stays open for the agent' });
  assert.equal(openedNote(0), null);
});


test('what the live picture needs said: a crash, input that waits for a handoff or is not taken, a tab in the background', () => {
  const now = Date.parse('2026-12-05T01:00:00Z');
  const base = { phase: 'live' as const, screen: 'ok', input: 'ok', settlingUntil: null as number | null, stillAt: null as number | null, now };
  assert.equal(screenNote(base), null);
  // Only while live: every other phase has its own card.
  assert.equal(screenNote({ ...base, phase: 'connecting', screen: 'crashed' }), null);
  assert.deepEqual(screenNote({ ...base, screen: 'crashed' })!.kind, 'crashed');
  assert.equal(screenNote({ ...base, screen: 'crashed' })!.status, 'Crashed');
  // The person's input waits while their handoff opens it (Dev, 12-05: 5.0 s): said as that, with the time
  // left when the handoff's input_at is ahead, never as a hung page.
  const taking = screenNote({ ...base, input: 'stalled', settlingUntil: now + 10_000, inputAt: now + 4200 })!;
  assert.equal(taking.kind, 'taking');
  assert.match(taking.sub, /within 5 s/);
  // input_at behind this page's clock (clocks differ): no number, still not "not responding".
  const skewed = screenNote({ ...base, input: 'stalled', settlingUntil: now + 10_000, inputAt: now - 900 })!;
  assert.equal(skewed.kind, 'taking');
  assert.match(skewed.sub, /in a moment/);
  assert.equal(screenNote({ ...base, input: 'waiting', settlingUntil: now + 300 })!.kind, 'taking');
  // Once the handoff's input is open, input not taken is the page's.
  assert.equal(screenNote({ ...base, input: 'stalled', settlingUntil: now - 1 })!.kind, 'stalled');
  assert.equal(screenNote({ ...base, input: 'stalled' })!.status, 'Not responding');
  assert.equal(screenNote({ ...base, input: 'waiting' }), null);
  const bg = screenNote({ ...base, screen: 'background', stillAt: now - 12_000 })!;
  assert.equal(bg.kind, 'background');
  assert.match(bg.sub, /still taken 12 s ago/);
  assert.match(screenNote({ ...base, screen: 'background', stillAt: now - 1200 })!.sub, /still taken just now/);
  // The status line still reads live: the page is shown, as a still.
  assert.match(bg.status, /^Live/);
  // A crash outranks the rest.
  assert.equal(screenNote({ ...base, screen: 'crashed', input: 'stalled' })!.kind, 'crashed');
});

test('the view connects while the browser is read, and its first reads may have started as the page loaded', () => {
  const src = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  // Unread, no socket: a live link's socket resumes a paused browser (review of #4097). The link is minted beside
  // the read (the prime), so the socket opens the moment the read says running.
  assert.match(src, /useBrowserLive\(api, b \|\| \{ id, status: 'starting' \}/);
  assert.equal(liveWanted('starting'), 'keep');
  // The drawer has no seed from the list: a row may be older than a pause.
  const tab = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowsersTab.tsx'), 'utf8');
  assert.doesNotMatch(tab, /seed/);
  assert.match(tab, /useBrowserLive\(api, b \|\| \{ id, status: 'starting' \}\)/);
  assert.match(src, /primeFromLocation\(window\.location, fetchCall\(/);
  assert.match(src, /takePrimed\(id, 'browser'\)/);
  // A drop reconnects with the link that worked (use-live.ts reconnect), at once the first time.
  assert.match(src, /live\.reconnect\(\)/);
});


test('"+" and the address bar stay usable while the view connects or reconnects to a running browser', () => {
  for (const p of ['live', 'empty', 'connecting', 'lost'] as const) assert.equal(canQueue(p), true, p);
  for (const p of ['loading', 'starting', 'resuming', 'pausing', 'deleting', 'unresponsive', 'paused', 'failed', 'gone'] as const) assert.equal(canQueue(p), false, p);
  const src = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.match(src, /h\(TabStrip, \{ live, enabled: canDrive, canNew: canOpen,/);
  assert.match(src, /h\(Omnibox, \{ live, cur, enabled: canOpen,/);
});

test('the run limit is said as what comes: a running browser "Pauses at", never "Paused at" (12-05, a running browser read "Paused at 01:07 AM")', () => {
  const now = new Date(2026, 11, 5, 0, 30).getTime();
  const time = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const day = (d: Date) => `Dec ${d.getDate()}`;
  const at = (h: number, m: number, dd = 5) => new Date(2026, 11, dd, h, m).toISOString();
  const row = (b: object) => { const f = expiryFact(b, now, time, day); return f && [f.label, f.value]; };
  assert.equal(expiryFact({ expires_at: null }, now), null);
  assert.equal(expiryFact({}, now), null);
  assert.deepEqual(row({ expires_at: at(1, 7), on_expire: 'pause', status: 'running' }), ['Pauses at', '01:07']);
  assert.deepEqual(row({ expires_at: at(1, 7), status: 'running' }), ['Pauses at', '01:07']);
  assert.deepEqual(row({ expires_at: at(1, 7), on_expire: 'delete', status: 'running' }), ['Deletes at', '01:07']);
  assert.match(expiryFact({ expires_at: at(1, 7) }, now, time, day)!.title, /max_duration_minutes/);
  // Another day is named.
  assert.deepEqual(row({ expires_at: at(9, 0, 7), status: 'running' }), ['Pauses at', 'Dec 7, 09:00']);
  // Past it and still running, the pause is under way (it comes within a minute); the past tense once it happened.
  assert.deepEqual(row({ expires_at: at(0, 29), status: 'running' }), ['Pausing', 'now (its limit was 00:29)']);
  assert.deepEqual(row({ expires_at: at(0, 29), status: 'paused' }), ['Paused at', '00:29']);
  assert.deepEqual(row({ expires_at: at(0, 29), on_expire: 'delete', status: 'deleted' }), ['Deleted at', '00:29']);
  const src = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.doesNotMatch(src, /'Paused at'|'Deleted at'/);
  assert.match(src, /const expiry = expiryFact\(b, now\);/);
});


test('a status read that says Chromium did not answer (or is not up yet) never closes a live socket; gone or going does', () => {
  // The Dev timeline, 12-05: one slow in-guest probe read `unresponsive`, the view closed its socket (26.9 s)
  // and opened it again (29.2 s), "+" disabled between. The socket now stays (use-live.ts active).
  assert.equal(liveWanted('running'), true);
  // Kept, not opened: unread (a socket would resume a paused browser), starting (its mint is refused); a socket
  // that is up stays up.
  for (const s of [undefined, null, 'unresponsive', 'starting', 'resuming', 'warming']) assert.equal(liveWanted(s), 'keep', String(s));
  for (const s of ['paused', 'pausing', 'deleting', 'deleted', 'failed', 'stopped']) assert.equal(liveWanted(s), false, s);
  const hook = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/use-live.ts'), 'utf8');
  assert.match(hook, /if \(opts\.active === false\) \{ stop\(\);/);
  assert.match(hook, /if \(opts\.active === true && \(!sessionRef\.current \|\| stateRef\.current === 'closed'\)\) void start\(\);/);
  // ... and it says so, without stopping anything.
  assert.match(slowHint('unresponsive', 'live'), /slow to answer/);
  assert.equal(slowHint('unresponsive', 'closed'), '');
  assert.equal(slowHint('running', 'live'), '');
  const parts = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/browser-parts.tsx'), 'utf8');
  assert.match(parts, /active: liveWanted\(browser\.status\),/);
  const view = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.match(view, /const slow = slowHint\(b\?\.status, live\.state\);/);
  // ... but not forever: while the read says so, Chromium must answer Browser.getVersion over the socket in
  // UNRESPONSIVE_ASK_MS, or the socket closes and the view shows the browser's state (review of #4097: a wedged
  // Chromium read "Live" for good).
  assert.match(view, /if \(b\?\.status !== 'unresponsive' \|\| \(live\.state !== 'live' && live\.state !== 'empty'\)\) return undefined;/);
  assert.match(view, /liveRef\.current\.call\('Browser\.getVersion'\)/);
  assert.match(view, /liveRef\.current\.drop\('Chromium does not answer'\)/);
  assert.equal(phaseOf({ status: 'unresponsive' }, live('closed')), 'unresponsive');
});

test('banners: only their titles are live regions; the text that ticks every second is not read out each time', () => {
  const view = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.doesNotMatch(view, /className: 'bv-banner', role: 'status'/);
  assert.match(view, /h\('span', \{ role: 'status' \}, note\.title \+ '\. '\), h\('span', \{ className: 'bv-banner-why' \}, note\.sub\)/);
  assert.match(view, /h\('span', \{ role: 'status' \}, 'Connection lost\. '\), retryAt > now/);
});
