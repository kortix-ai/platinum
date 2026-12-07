// A paid solve is not thrown away when its page goes away (guest/captcha-agent.cjs CARRY_TYPES): the token of a
// Turnstile or reCAPTCHA v2 widget is bound to its sitekey and host, not to the document, so a solve that answers after
// the tab's document changed goes into the same widget on the tab's next document of that host, and that widget is not
// solved (paid) a second time meanwhile. Clearances, GeeTest and another host never get it.
import { describe, expect, test } from 'bun:test';

const { Agent, CARRY_TYPES, CARRY_MS, READY_WAIT_MS, carryKey } = require('./captcha-agent.cjs');

const widget = (frameId: string, loaderId: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'turnstile', url: 'https://shop.example/login', sitekey: '0x4AAAAAAAcarry000000000', frameId, loaderId, solved: false, ...extra });

/** An agent on one page session P (target T1) whose CDP answers from `doc` (the frames it holds now), a solver the test
 *  answers by hand, and every page write (Runtime.callFunctionOn) recorded with the frame its world was made in. */
function rig() {
  // `drawn`: whether a reCAPTCHA widget has drawn its response field; `script`: whether the page loads reCAPTCHA's script (READY).
  const doc = { loader: 'L1', frames: [{ id: 'T1', loaderId: 'L1' }, { id: 'C1', loaderId: 'LC1' }] as Array<{ id: string; loaderId: string }>, caps: [] as any[], drawn: true, script: true };
  const asked: Array<{ challenge: any; answer: (a: any) => void }> = [];
  const reports: any[] = [];
  const writes: string[] = [];
  const drawnAtWrite: boolean[] = [];
  let world = '';
  const a = new Agent({ url: 'ws://unused', report: (e: any) => reports.push(e),
    solve: (challenge: any) => new Promise((answer) => asked.push({ challenge, answer })) });
  a.c = { close: () => {}, send: async (method: string, params: any) => {
    if (method === 'Page.getFrameTree') {
      const [top, ...kids] = doc.frames;
      return { frameTree: { frame: { id: top.id, loaderId: top.loaderId, url: 'https://shop.example/login' }, childFrames: kids.map((f) => ({ frame: { id: f.id, loaderId: f.loaderId, parentId: top.id } })) } };
    }
    if (method === 'Page.createIsolatedWorld') { world = params.frameId; return { executionContextId: 1 }; }
    if (method === 'Runtime.callFunctionOn') { writes.push(world); drawnAtWrite.push(doc.drawn); return { result: { value: { fields: 1, called: 1 } } }; }
    if (method === 'Runtime.evaluate' && String(params.expression).includes('g-recaptcha-response')) return { result: { value: doc.drawn || !doc.script } };
    return { result: { objectId: 'o' }, node: { backendNodeId: 1 }, object: { objectId: 'o' } };
  } };
  a.scan = async () => doc.caps;
  a.schedule = () => {};
  a.targets.set('P', { targetId: 'T1', type: 'page', url: 'https://shop.example/login', parent: null, navAt: Date.now(), nav: 0, done: new Set(), timer: 0 });
  /** The tab's document is replaced: a new top loader, the widget's frame is a new one. */
  const navigate = (url = 'https://shop.example/login') => {
    doc.frames = [{ id: 'T1', loaderId: 'L2' }, { id: 'C2', loaderId: 'LC2' }];
    a.onEvent({ method: 'Page.frameNavigated', sessionId: 'P', params: { frame: { id: 'T1', loaderId: 'L2', url } } });
  };
  const until = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
  return { a, doc, asked, reports, writes, drawnAtWrite, navigate, until };
}

describe('a solve whose document went away goes into the same widget on the next document', () => {
  test('the widget on the new document waits for the solve in flight (no second solve), then gets its token', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    // The page loads itself again while the solver works: the same widget, in a new frame of a new document.
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    const second = a.pass('P');
    await new Promise((r) => setTimeout(r, 50));
    expect(asked).toHaveLength(1);
    expect(await second).toEqual([]);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C2']);
    expect(reports.some((e) => e.code === 'page_navigated')).toBe(false);
    // Done on the new document: no later look asks for it again.
    expect(await a.pass('P')).toEqual([]);
    expect(asked).toHaveLength(1);
    a.stop();
  });

  test('an answer before the new document shows the widget is kept, and the look that finds it puts it in', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate();
    doc.caps = [];
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'carried', solve_id: 'cap_1' });
    expect(writes).toEqual([]);
    doc.caps = [widget('C2', 'LC2')];
    const [r] = await a.pass('P');
    expect(r).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C2']);
    expect(asked).toHaveLength(1);
    expect(reports.some((e) => e.code === 'page_navigated')).toBe(false);
    a.stop();
  });

  test('an answer while the document is going away (a navigation started, not committed) is not put into it', async () => {
    const { a, doc, asked, writes, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    a.onEvent({ method: 'Page.frameStartedLoading', sessionId: 'P', params: { frameId: 'T1' } });
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'carried' });
    expect(writes).toEqual([]);
    // The navigation was cancelled (a download, a 204): the same document gets it at the next look.
    a.onEvent({ method: 'Page.frameStoppedLoading', sessionId: 'P', params: { frameId: 'T1' } });
    expect((await a.pass('P'))[0]).toMatchObject({ outcome: 'solved', carried: true });
    expect(writes).toEqual(['C1']);
    a.stop();
  });

  test('the tab on another host: the token is dropped at once (page_navigated) and that host\'s widget is solved on its own', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate('https://other.example/login');
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'page_navigated' });
    expect(reports.filter((e) => e.code === 'page_navigated')).toHaveLength(1);
    doc.caps = [widget('C2', 'LC2', { url: 'https://other.example/login' })];
    const second = a.pass('P');
    await until(() => asked.length === 2);
    asked[1].answer({ id: 'cap_2', solution: { token: 'TOKEN-TWO-0123456789-0123456789' } });
    expect((await second)[0]).toMatchObject({ outcome: 'solved', solve_id: 'cap_2' });
    expect(writes).toEqual(['C2']);
    a.stop();
  });
});

describe('a token goes in only once its widget can take it', () => {
  test('a reCAPTCHA v2 solve that answers before its widget drew its response field is kept, and goes in once the field is there', async () => {
    const { a, doc, asked, reports, writes, drawnAtWrite, until } = rig();
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: '6LcarryCARRYcarryCARRYcarry0000000000000' })];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    setTimeout(() => { doc.drawn = true; }, 300);
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C1']);
    expect(drawnAtWrite).toEqual([true]);
    expect(asked).toHaveLength(1);
    expect(reports.some((e) => e.code === 'page_navigated')).toBe(false);
    a.stop();
  });

  test('a field that is not there within the look\'s wait: the solve stays kept for the next look, not written into nothing', async () => {
    const { a, doc, asked, writes, until } = rig();
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: '6LcarryCARRYcarryCARRYcarry0000000000000' })];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'carried' });
    expect(writes).toEqual([]);
    doc.drawn = true;
    expect((await a.pass('P'))[0]).toMatchObject({ outcome: 'solved', carried: true });
    expect(writes).toEqual(['C1']);
    expect(asked).toHaveLength(1);
    a.stop();
  }, READY_WAIT_MS + 5000);

  test('a field that never comes: the token is dropped once (page_navigated) after the carry, and that widget is not solved again on its page', async () => {
    const { a, doc, asked, reports, writes, until } = rig();
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: '6LcarryCARRYcarryCARRYcarry0000000000000' })];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    await first;
    for (const end = Date.now() + CARRY_MS + 1000; Date.now() < end && !reports.some((e) => e.code === 'page_navigated');) await new Promise((r) => setTimeout(r, 100));
    expect(reports.filter((e) => e.code === 'page_navigated').map((e) => e.solve_id)).toEqual(['cap_1']);
    expect(await a.pass('P')).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(writes).toEqual([]);
    a.stop();
  }, CARRY_MS + READY_WAIT_MS + 10_000);

  test('a reCAPTCHA-shaped widget no script will draw (no reCAPTCHA script on the page) takes the token at once, through its callback', async () => {
    const { a, doc, asked, writes, until } = rig();
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: '6LcarryCARRYcarryCARRYcarry0000000000000' })];
    doc.drawn = false;
    doc.script = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'solved', solve_id: 'cap_1' });
    expect(r.carried).toBeUndefined();
    expect(writes).toEqual(['C1']);
    a.stop();
  });

  test('Turnstile is not held for a field: its field is made when missing (no wait added to its path)', async () => {
    const { a, doc, asked, writes, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'solved', solve_id: 'cap_1' });
    expect(r.carried).toBeUndefined();
    expect(writes).toEqual(['C1']);
    a.stop();
  });
});

describe('what a token is bound to', () => {
  test('the same widget across documents and frames is one key; another Turnstile action or cdata, sitekey or tab is another', () => {
    const k = carryKey('P', widget('C1', 'L1'));
    expect(carryKey('P', widget('C9', 'L9'))).toBe(k);
    expect(carryKey('Q', widget('C1', 'L1'))).not.toBe(k);
    for (const extra of [{ action: 'login' }, { cdata: 'n1' }, { sitekey: '0x4AAAAAAAother00000000000' }]) {
      expect(carryKey('P', widget('C1', 'L1', extra))).not.toBe(k);
    }
  });

  test('a reCAPTCHA v2 widget is one key with or without the data-action read before its anchor frame draws; another data-s is another', () => {
    const rc = (extra: Record<string, unknown> = {}) => widget('C1', 'L1', { type: 'recaptcha_v2', sitekey: '6LcarryCARRYcarryCARRYcarry0000000000000', ...extra });
    expect(carryKey('P', rc({ action: 'action' }))).toBe(carryKey('P', rc({ enterprise: false, invisible: false })));
    expect(carryKey('P', rc({ s: 'per-render-blob' }))).not.toBe(carryKey('P', rc()));
  });

  test('only token types are carried: never a clearance (a cookie and a reload) or GeeTest (its challenge is the page load\'s)', () => {
    expect([...CARRY_TYPES].sort()).toEqual(['recaptcha_v2', 'turnstile']);
    for (const type of ['cloudflare_challenge', 'aws_waf', 'geetest', 'recaptcha_v3']) expect(carryKey('P', widget('C1', 'L1', { type }))).toBeNull();
    // Kept long enough for a reload through a residential exit to show the widget again, far inside a token's life
    // (reCAPTCHA v2 2 minutes, Turnstile 5).
    expect(CARRY_MS).toBeGreaterThanOrEqual(5000);
    expect(CARRY_MS).toBeLessThanOrEqual(30_000);
  });
});
