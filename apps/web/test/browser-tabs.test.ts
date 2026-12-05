// The browser live view's tab model (app/dashboard/browser-tabs.ts): which tab
// the agent is on, the activity lines, and the labels the view shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { addKnown, agentOf, ago, applyEvent, hostOf, isEmptyTab, seedEntries, tabName, urlLabel, type Tab } from '../app/dashboard/browser-tabs';

const page = (targetId: string, url: string, title = '', attached = false) => ({ targetId, type: 'page', url, title, attached });

test('about:blank is named once', () => {
  assert.equal(urlLabel('about:blank'), 'about:blank');
  assert.equal(hostOf('about:blank'), 'about:blank');
  assert.equal(tabName({ url: 'about:blank', title: 'about:blank' }), 'New tab');
  assert.equal(urlLabel('https://arxiv.org/abs/2611.26641'), 'arxiv.org/abs/2611.26641');
  assert.equal(urlLabel('https://example.com/'), 'example.com');
  assert.equal(tabName({ url: 'https://arxiv.org/abs/1', title: '' }), 'arxiv.org');
});

test('tabs open before connect are seeded as open lines, newest first', () => {
  const tabs = new Map<string, Tab>();
  addKnown(tabs, page('a', 'https://upload.wikimedia.org/x', 'Wikimedia Error'));
  addKnown(tabs, page('b', 'https://arxiv.org/abs/2611.26641', '[2611.26641] A paper'));
  addKnown(tabs, { targetId: 'w', type: 'service_worker', url: 'https://arxiv.org/sw.js' });
  addKnown(tabs, page('d', 'devtools://devtools/x'));
  assert.deepEqual([...tabs.keys()], ['a', 'b']);
  tabs.get('a')!.t = 1000;
  tabs.get('b')!.t = 2000;
  const rows = seedEntries(tabs.values());
  assert.deepEqual(rows.map((r) => [r.text, r.host, r.at]), [
    ['open: [2611.26641] A paper', 'arxiv.org', 2000],
    ['open: Wikimedia Error', 'upload.wikimedia.org', 1000],
  ]);
  assert.equal(agentOf(tabs.values())!.id, 'b');
});

test('the agent tab follows the newest open, navigation, title or foreign attach', () => {
  const tabs = new Map<string, Tab>();
  addKnown(tabs, page('a', 'https://one.test/'));
  addKnown(tabs, page('b', 'https://two.test/'));

  let e = applyEvent(tabs, 'Target.targetCreated', { targetInfo: page('c', 'about:blank') }, 10);
  assert.equal(e!.kind, 'open');
  assert.equal(agentOf(tabs.values())!.id, 'c');

  e = applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: page('a', 'https://one.test/next') }, 20);
  assert.deepEqual([e!.kind, e!.text], ['nav', 'went to one.test/next']);
  assert.equal(agentOf(tabs.values())!.id, 'a');

  e = applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: page('b', 'https://two.test/', 'Two') }, 30);
  assert.deepEqual([e!.kind, e!.text, e!.host], ['title', 'loaded Two', 'two.test']);
  assert.equal(agentOf(tabs.values())!.id, 'b');

  // This view's own attach is not the agent's doing; another client's is.
  e = applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: page('a', 'https://one.test/next', '', true) }, 40, new Set(['a']));
  assert.equal(e, null);
  assert.equal(agentOf(tabs.values())!.id, 'b');
  e = applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: page('c', 'about:blank', '', true) }, 50);
  assert.equal(agentOf(tabs.values())!.id, 'c');

  // A listed tab that moves to one of the browser's own pages stays in the strip, with that URL (the live
  // view says why it shows nothing there); a tab that starts there is never listed, but for the New Tab
  // page (a headful browser's first tab), which is a tab like Chrome's, named "New tab".
  e = applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: page('b', 'chrome://newtab/', 'New Tab') }, 52);
  assert.deepEqual([e!.kind, e!.text], ['nav', 'went to chrome://newtab/']);
  assert.equal(tabs.get('b')!.url, 'chrome://newtab/');
  assert.equal(applyEvent(tabs, 'Target.targetCreated', { targetInfo: page('s', 'chrome://settings/') }, 53), null);
  assert.equal(tabs.has('s'), false);
  e = applyEvent(tabs, 'Target.targetCreated', { targetInfo: page('n', 'chrome://newtab/') }, 53);
  assert.deepEqual([e!.kind, e!.text, e!.host], ['open', 'opened New tab', '']);
  assert.equal(tabName(tabs.get('n')!), 'New tab');
  assert.equal(tabName({ url: 'chrome://newtab/', title: 'New Tab' }), 'New Tab');
  e = applyEvent(tabs, 'Target.targetDestroyed', { targetId: 'n' }, 54);
  assert.equal(e!.kind, 'close');

  // Chromium turns a closing tab into type "other" just before destroying it.
  assert.equal(applyEvent(tabs, 'Target.targetInfoChanged', { targetInfo: { ...page('c', 'about:blank'), type: 'other' } }, 55), null);
  e = applyEvent(tabs, 'Target.targetDestroyed', { targetId: 'c' }, 60);
  assert.deepEqual([e!.kind, e!.text], ['close', 'closed New tab']);
  assert.equal(agentOf(tabs.values())!.id, 'b');
});

test('relative times', () => {
  assert.equal(ago(null, 0), '');
  assert.equal(ago(0, 5_000), 'now');
  assert.equal(ago(0, 42_000), '42s');
  assert.equal(ago(0, 5 * 60_000), '5m');
  assert.equal(ago(0, 3 * 3600_000), '3h');
  assert.equal(ago(0, 2 * 86400_000), '2d');
});

test('a tab the person opened is never the agent\'s, however new its activity', () => {
  const tabs = new Map<string, Tab>([
    ['a', { id: 'a', title: '', url: 'https://a.test/', t: 10, attached: false }],
    ['p', { id: 'p', title: '', url: 'https://p.test/', t: 99, attached: false, by: 'person' }],
  ]);
  assert.equal(agentOf(tabs.values())!.id, 'a');
  assert.equal(agentOf([tabs.get('p')!]), null);
});

test('an empty tab, shown as an empty New Tab: an untitled blank page (a new tab, a browser\'s first page since #3968) or Chromium\'s New Tab page', () => {
  for (const t of [{ url: 'about:blank' }, { url: 'about:blank', title: '' }, { url: 'about:blank', title: 'about:blank' },
    { url: 'chrome://newtab/', title: 'New Tab' }, { url: 'chrome://new-tab-page/' }]) assert.equal(isEmptyTab(t), true, JSON.stringify(t));
  // A blank page with a title has content (Playwright's setContent keeps about:blank): shown as the page it is.
  for (const t of [{ url: 'about:blank', title: 'Checkout' }, { url: 'https://a.example/' }, { url: 'chrome://settings/' }, { url: '' }, null]) {
    assert.equal(isEmptyTab(t), false, JSON.stringify(t));
  }
});
