// The live page (app/live) on a handoff started with mode "drive": the person goes to an address, and opens, switches
// and closes tabs, and stays in control. Mounted in a DOM against a scripted browser behind the live link's socket,
// so what is asserted is what the page sends and shows. A control handoff and a shared drive link get no tab buttons.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { mount, type Page } from './apps-rig';

type Msg = { id: number; method: string; params: any; sessionId?: string };

/** A browser with `tabs` open behind a link of `mode`: it opens, closes and moves tabs, and draws each it is asked to. */
function fakeBrowser(mode: 'control' | 'drive', own: boolean, urls = ['https://one.example/', 'https://two.example/']) {
  const sent: Msg[] = [];
  const tabs = new Map(urls.map((url, i) => [`T${i + 1}`, url]));
  const info = (targetId: string) => ({ targetId, type: 'page', url: tabs.get(targetId), title: '', attached: false });
  class Socket {
    static made = 0;
    readyState = 0; closed = false;
    onopen: any; onmessage: any; onclose: any; onerror: any;
    constructor() { Socket.made++; setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
    close() { this.closed = true; this.readyState = 3; }
    say(m: object) { setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), 0); }
    send(text: string) {
      const m: Msg = JSON.parse(text);
      sent.push(m);
      const answer = (result: object) => this.say({ id: m.id, result });
      const target = m.sessionId?.slice(2) ?? '';
      switch (m.method) {
        case 'Platinum.getLiveInfo':
          return answer({ mode, own_handoff: own, expires_at: 'z', handoff: own ? { id: 'hnd_1', instructions: 'Sign in', expires_at: 'z' } : null });
        case 'Target.getTargets': return answer({ targetInfos: [...tabs.keys()].map(info) });
        case 'Target.attachToTarget': return answer({ sessionId: `s-${m.params.targetId}` });
        case 'Runtime.evaluate': return answer({ result: { value: 5000 } });
        case 'Page.captureScreenshot': return answer({ data: 'AAAA' });
        case 'Page.startScreencast':
          answer({});
          return this.say({ method: 'Page.screencastFrame', sessionId: m.sessionId, params: { data: 'AAAA', sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 720 } } });
        case 'Target.createTarget': {
          const id = `T${tabs.size + 10}`;
          tabs.set(id, m.params.url);
          this.say({ method: 'Target.targetCreated', params: { targetInfo: info(id) } });
          return answer({ targetId: id });
        }
        case 'Target.closeTarget':
          tabs.delete(m.params.targetId);
          answer({ success: true });
          return this.say({ method: 'Target.targetDestroyed', params: { targetId: m.params.targetId } });
        case 'Page.navigate':
          tabs.set(target, m.params.url);
          answer({ frameId: 'f' });
          return this.say({ method: 'Target.targetInfoChanged', params: { targetInfo: info(target) } });
        default: return answer({});
      }
    }
  }
  return { sent, tabs, Socket, last: (method: string) => sent.filter((m) => m.method === method).at(-1) };
}

async function live(browser: ReturnType<typeof fakeBrowser>, run: (page: Page, at: () => { shown: string; driving: boolean }) => Promise<void>) {
  const g = globalThis as any;
  const was = { WebSocket: g.WebSocket, createImageBitmap: g.createImageBitmap };
  Object.assign(g, { WebSocket: browser.Socket, createImageBitmap: async () => ({ width: 1280, height: 720 }) });
  try {
    const { default: LivePage } = await import('../app/live/live-page');
    await mount({}, <div />, async (page) => {
      g.window.location.hash = '#ws://localhost:9/?t=lv1.test.fixture';
      await page.show(<LivePage />);
      const at = () => ({
        shown: page.node.querySelector('.lv-tab.on')?.textContent ?? '',
        driving: page.node.querySelector('.lv-take')?.getAttribute('aria-pressed') === 'true',
      });
      for (let i = 0; i < 40 && !(at().shown && page.node.querySelector('.lv-dot.on')); i++) await page.settle();
      assert.ok(page.node.querySelector('.lv-dot.on'), 'the page never went live');
      await run(page, at);
    });
  } finally { Object.assign(g, was); }
}
const settled = async (page: Page) => { for (let i = 0; i < 10; i++) await page.settle(); };
const enter = async (page: Page, address: string) => {
  page.field('Address').focus();
  await page.type('Address', address);
  await act(async () => { page.node.querySelector('.lv-go').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
  await settled(page);
};
/** The class of what holds the keyboard. */
const focus = () => (globalThis as any).document.activeElement?.className;
const names = (page: Page) => [...page.node.querySelectorAll('.lv-tab-show')].map((b: any) => b.textContent.slice(1).replace(/, the agent.*/, ''));

test('a drive handoff: an address, a new tab, a switch and a close each reach the browser, and the person keeps control', async () => {
  const b = fakeBrowser('drive', true);
  await live(b, async (page, at) => {
    assert.equal(at().driving, true, 'a handoff\'s own link starts in control');
    const first = b.last('Page.startScreencast')!.sessionId;

    // An address goes to the shown tab, and the keys go back to the page.
    await enter(page, 'https://example.org/a');
    assert.deepEqual([b.last('Page.navigate')!.params, b.last('Page.navigate')!.sessionId], [{ url: 'https://example.org/a' }, first]);
    assert.equal(page.field('Address').value, '');
    assert.equal(focus(), 'lv-canvas');
    // Words are a search, as in the dashboard's address bar.
    await enter(page, 'two words');
    assert.match(b.last('Page.navigate')!.params.url, /^https:\/\/.*two%20words$/);

    // A new tab is shown, with the caret in the address bar, and takes the next address.
    await page.press(/^New tab$/);
    await settled(page);
    assert.deepEqual(b.last('Target.createTarget')!.params, { url: 'about:blank' });
    assert.equal(page.node.querySelectorAll('.lv-tab').length, 3);
    assert.equal(focus(), 'lv-address');
    await enter(page, 'new.example');
    assert.deepEqual([b.last('Page.navigate')!.params.url, b.last('Page.navigate')!.sessionId], ['https://new.example/', 's-T12']);
    assert.equal(at().driving, true);

    // Switch to the first tab; its page comes to the front for the person's keys.
    await act(async () => { const b = page.node.querySelector('.lv-tab-show'); b.focus(); b.click(); });
    await settled(page);
    assert.equal(b.last('Page.bringToFront')!.sessionId, 's-T1');
    assert.equal(focus(), 'lv-canvas');

    // Close the shown tab: the one beside it is shown. Close down to one tab: it has no close button.
    const [gone] = names(page);
    await page.press(new RegExp(`^Close ${gone}$`));
    await settled(page);
    assert.deepEqual(b.last('Target.closeTarget')!.params, { targetId: 'T1' });
    assert.equal(b.last('Page.bringToFront')!.sessionId, 's-T2');
    await page.press(/^Close new\.example$/);
    await settled(page);
    assert.deepEqual([...b.tabs.keys()], ['T2']);
    assert.equal(page.node.querySelectorAll('[aria-label^="Close "]').length, 0);
    assert.deepEqual([at().driving, b.Socket.made], [true, 1], 'the person holds control on the same link throughout');
  });
});

test('a control handoff and a shared drive link get no tab buttons', async () => {
  for (const [mode, own, address] of [['control', true, 0], ['drive', false, 1]] as const) {
    await live(fakeBrowser(mode, own), async (page) => {
      assert.equal(page.node.querySelectorAll('.lv-tab').length, 2);
      assert.equal(page.node.querySelectorAll('.lv-tab-btn').length, 0, `${mode}, own handoff ${own}`);
      assert.equal(page.node.querySelectorAll('.lv-address').length, address);
    });
  }
});

test('today\'s control handoff: a tab the person switches to while driving comes to the front, and takes their keys', async () => {
  const b = fakeBrowser('control', true);
  await live(b, async (page, at) => {
    const other = page.node.querySelector('.lv-tabs button:not([aria-current])');
    await act(async () => { other.focus(); other.click(); });
    await settled(page);
    assert.equal(at().driving, true);
    assert.equal(b.last('Page.bringToFront')!.sessionId, b.last('Page.startScreencast')!.sessionId, 'the shown tab is the front one');
    assert.equal(focus(), 'lv-canvas');
  });
});
