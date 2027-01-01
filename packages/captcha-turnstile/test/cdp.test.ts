// detectCdp on a fake CDP connection: which challenge each frame or marker means, its state, and its box
// through nested out-of-process frames. Detection is read-only: it never sends input or scrolls, and every
// method it sends is in CDP_METHODS. (The solve loop over raw CDP is driven end to end in
// packages/mcp/test/captcha*.test.ts.)
import { expect, test } from 'bun:test';
import { CDP_METHODS, cdpMouse, detectCdp, PRESS_FORCE, type CdpTab } from '../src/cdp.ts';
import type { Box } from '../src/core.ts';

interface FakeFrame { id: string; url: string; parent: string; oopif: boolean; box: Box; checked?: 'true' | 'false' }

function fakeTab(o: { frames?: FakeFrame[]; scripts?: string[]; markup?: string[]; title?: string } = {}) {
  const frames = o.frames ?? [];
  const sent: string[] = [];
  const owner = new Map<number, FakeFrame>();
  frames.forEach((f, i) => owner.set(100 + i, f));
  const send = async (method: string, p: any = {}, sessionId?: string): Promise<any> => {
    sent.push(method);
    const inFrame = sessionId?.startsWith('S:') ? frames.find((f) => `S:${f.id}` === sessionId) : undefined;
    switch (method) {
      case 'Target.getTargetInfo': return { targetInfo: { targetId: 'P', type: 'page', url: 'https://site.example/', title: o.title ?? 'Site' } };
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'P', url: 'https://site.example/' }, childFrames: frames.filter((f) => !f.oopif && f.parent === 'P').map((f) => ({ frame: { id: f.id, url: f.url } })) } };
      case 'Target.getTargets': return { targetInfos: [{ targetId: 'P', type: 'page', url: 'https://site.example/' }, ...frames.filter((f) => f.oopif).map((f) => ({ targetId: f.id, type: 'iframe', url: f.url, parentFrameId: f.parent }))] };
      case 'Target.attachToTarget': return { sessionId: `S:${p.targetId}` };
      case 'Target.detachFromTarget': case 'DOM.disable': return {};
      case 'DOM.getFrameOwner': return { backendNodeId: 100 + frames.findIndex((f) => f.id === p.frameId) };
      case 'DOM.getBoxModel': {
        const b = owner.get(p.backendNodeId)!.box;
        return { model: { border: [b.x, b.y, b.x + b.width, b.y, b.x + b.width, b.y + b.height, b.x, b.y + b.height], width: b.width, height: b.height } };
      }
      case 'DOM.getDocument': return { root: { nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document', children: [] } };
      case 'DOM.querySelector':
        if (inFrame) return { nodeId: 50 };
        return { nodeId: (o.markup ?? []).some((m) => String(p.selector).includes(m)) ? 7 : 0 };
      case 'DOM.querySelectorAll':
        if (inFrame) return { nodeIds: inFrame.checked ? [50] : [] };
        if (String(p.selector).includes('recaptcha/api.js')) return { nodeIds: (o.scripts ?? []).map((_, i) => 200 + i) };
        return { nodeIds: [] };
      case 'DOM.getAttributes':
        if (inFrame) return { attributes: ['aria-checked', inFrame.checked] };
        return { attributes: ['src', (o.scripts ?? [])[p.nodeId - 200]] };
    }
    throw new Error(`fake: ${method}`);
  };
  const tab: CdpTab = { send, targetId: 'P', sessionId: 'PS' };
  return { tab, sent };
}

const box = (x: number, y: number, width = 300, height = 78): Box => ({ x, y, width, height });

test('an hCaptcha checkbox frame, checked, reads as solved, with its frame origin and box', async () => {
  const { tab } = fakeTab({ frames: [{ id: 'H', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=0x', parent: 'P', oopif: true, box: box(20, 300), checked: 'true' }] });
  expect(await detectCdp(tab)).toEqual([{ kind: 'hcaptcha', state: 'solved', frame: 'https://newassets.hcaptcha.com', box: box(20, 300) }]);
});

test('reCAPTCHA v2: the anchor frame, unchecked; v3: the render= loader with no checkbox, state unknown', async () => {
  const v2 = fakeTab({ frames: [{ id: 'R', url: 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Le&size=normal', parent: 'P', oopif: true, box: box(10, 10, 304, 78), checked: 'false' }] });
  expect(await detectCdp(v2.tab)).toEqual([{ kind: 'recaptcha_v2', state: 'unsolved', frame: 'https://www.google.com', box: box(10, 10, 304, 78) }]);
  const v3 = fakeTab({ scripts: ['https://www.google.com/recaptcha/api.js?render=6LcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'] });
  expect(await detectCdp(v3.tab)).toEqual([{ kind: 'recaptcha_v3', state: 'unknown', frame: 'https://site.example' }]);
  const explicit = fakeTab({ scripts: ['https://www.google.com/recaptcha/api.js?render=explicit'] });
  expect(await detectCdp(explicit.tab)).toEqual([]);
});

test('a Turnstile widget inside a cross-origin iframe of the page: its box adds the outer frame\'s', async () => {
  const { tab } = fakeTab({ frames: [
    { id: 'FORM', url: 'https://forms.example/embed', parent: 'P', oopif: true, box: box(100, 200, 600, 400) },
    { id: 'TS', url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x/0x4/auto/fbE/new/normal/auto/', parent: 'FORM', oopif: true, box: box(30, 40, 300, 65) },
  ] });
  const [w] = await detectCdp(tab);
  expect(w).toMatchObject({ kind: 'turnstile', state: 'unsolved', frame: 'https://challenges.cloudflare.com', box: box(130, 240, 300, 65) });
});

test('the challenge page by its title; GeeTest v4 by its markup; a frame too small to see is skipped', async () => {
  const cf = fakeTab({ title: 'Just a moment...' });
  expect(await detectCdp(cf.tab)).toEqual([{ kind: 'cloudflare_challenge', state: 'unsolved', frame: 'https://site.example' }]);
  const gt = fakeTab({ markup: ['geetest_captcha'] });
  expect(await detectCdp(gt.tab)).toEqual([{ kind: 'geetest_v4', state: 'unknown', frame: 'https://site.example' }]);
  const tiny = fakeTab({ frames: [{ id: 'H', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', parent: 'P', oopif: true, box: box(0, 0, 1, 1), checked: 'false' }] });
  expect(await detectCdp(tiny.tab)).toEqual([]);
});

test('detection sends no input, scrolls nothing, runs no script, and only methods in CDP_METHODS', async () => {
  const { tab, sent } = fakeTab({ title: 'Just a moment...', scripts: ['https://www.google.com/recaptcha/api.js?render=6LcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'], frames: [
    { id: 'H', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox', parent: 'P', oopif: true, box: box(20, 300), checked: 'false' },
  ] });
  await detectCdp(tab);
  expect(sent.filter((m) => m.startsWith('Input.') || m.startsWith('Runtime.') || m === 'DOM.scrollIntoViewIfNeeded')).toEqual([]);
  expect(sent.filter((m) => !(CDP_METHODS as readonly string[]).includes(m))).toEqual([]);
});

test('the CDP mouse presses with an X11 button\'s pressure (0.5), drags with it, and releases with none', async () => {
  const sent: { method: string; params: Record<string, unknown>; session?: string }[] = [];
  const tab = { sessionId: 'S1', targetId: 'T1', send: async (method: string, params: Record<string, unknown> = {}, session?: string) => { sent.push({ method, params, session }); return {}; } } as unknown as CdpTab;
  const m = cdpMouse(tab);
  await m.move(10, 20); await m.down(); await m.move(30, 20); await m.up(); await m.move(40, 20);
  expect(PRESS_FORCE).toBe(0.5);
  expect(sent.map((s) => [s.params.type, s.params.buttons, s.params.force])).toEqual([
    ['mouseMoved', 0, undefined], ['mousePressed', 1, 0.5], ['mouseMoved', 1, 0.5], ['mouseReleased', 0, undefined], ['mouseMoved', 0, undefined]]);
  expect(sent.every((s) => s.method === 'Input.dispatchMouseEvent' && s.session === 'S1')).toBe(true);
});
