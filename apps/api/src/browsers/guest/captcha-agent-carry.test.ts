// A paid solve is not thrown away when its page goes away (guest/captcha-agent.cjs CARRY_TYPES, the org's captchaCarry,
// off by default): the token of a Turnstile or reCAPTCHA v2 widget is bound to its sitekey and host, not to the
// document, so a solve that answers after the tab's document changed goes into the same widget on the tab's next
// document of that exact host, and that widget is not solved (paid) a second time meanwhile: one owner per widget.
// Clearances, GeeTest and another host never get it, and a token never goes into a page of another host.
import { describe, expect, test } from 'bun:test';

const { Agent, CARRY_TYPES, CARRY_MS, READY_WAIT_MS, carryKey, injectTurnstile, injectRecaptcha } = require('./captcha-agent.cjs');

const SHOP = 'https://shop.example/login';
const widget = (frameId: string, loaderId: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'turnstile', url: SHOP, sitekey: '0x4AAAAAAAcarry000000000', frameId, loaderId, solved: false, ...extra });
const hostOf = (u: string) => { try { return new URL(u).hostname; } catch { return ''; } };
type Frame = { id: string; loaderId: string; url: string };

/** An agent (the carry on unless `carry` false) on one page session P (target T1) whose CDP answers from `doc` (the
 *  frames it holds now), a solver the test answers by hand, and every page write (Runtime.callFunctionOn) recorded with
 *  the frame its world was made in. A write that names a host (a carried token) is refused, as the page refuses it, when
 *  the page's host (`doc.pageHost`, else its frame's URL) is another. */
function rig(o: { carry?: boolean; wait?: Record<string, number>; moveExit?: (at: unknown) => Promise<unknown>; readyHoldMs?: number } = {}) {
  // `drawn`: whether a reCAPTCHA widget has drawn its response field; `script`: whether the page loads reCAPTCHA's script (READY).
  const doc = { frames: [{ id: 'T1', loaderId: 'L1', url: SHOP }, { id: 'C1', loaderId: 'LC1', url: SHOP }] as Frame[], caps: [] as any[],
    drawn: true, script: true, pageHost: null as string | null,
    // `filled`: the widget holds a token of its own (it passed); `gate`: a frame tree read made once a carried token
    // claimed its widget (land, landing) waits for it.
    filled: false, gate: null as Promise<void> | null };
  const asked: Array<{ challenge: any; answer: (a: any) => void }> = [];
  const reports: any[] = [];
  const writes: string[] = [];
  const drawnAtWrite: boolean[] = [];
  let world = '';
  const a = new Agent({ url: 'ws://unused', report: (e: any) => reports.push(e), carry: o.carry ?? true, wait: o.wait ?? {}, moveExit: o.moveExit, readyHoldMs: o.readyHoldMs,
    solve: (challenge: any) => new Promise((answer) => asked.push({ challenge, answer })) });
  a.c = { close: () => {}, send: async (method: string, params: any) => {
    if (method === 'Page.getFrameTree') {
      if (doc.gate && a.landing.size) await doc.gate;
      const [top, ...kids] = doc.frames;
      return { frameTree: { frame: { id: top.id, loaderId: top.loaderId, url: top.url }, childFrames: kids.map((f) => ({ frame: { id: f.id, loaderId: f.loaderId, url: f.url, parentId: top.id } })) } };
    }
    if (method === 'Page.createIsolatedWorld') { world = params.frameId; return { executionContextId: 1 }; }
    if (method === 'Runtime.callFunctionOn') {
      const args = (params.arguments || []).map((x: any) => x.value);
      const host = args.length >= 3 ? args[2] : null;
      const here = doc.pageHost ?? hostOf((doc.frames.find((f) => f.id === world) || { url: '' }).url);
      const rc = String(params.functionDeclaration).includes('injectRecaptcha');
      if (host && host !== here) return { result: { value: rc ? -1 : { refused: 'host' } } };
      if (host && doc.filled) return { result: { value: rc ? -2 : { refused: 'solved' } } };
      writes.push(world); drawnAtWrite.push(doc.drawn);
      return { result: { value: rc ? 1 : { fields: 1, called: 1 } } };
    }
    if (method === 'Runtime.evaluate' && String(params.expression).includes('g-recaptcha-response')) return { result: { value: doc.drawn || !doc.script } };
    return { result: { objectId: 'o' }, node: { backendNodeId: 1 }, object: { objectId: 'o' } };
  } };
  a.scan = async () => doc.caps;
  a.schedule = () => {};
  a.targets.set('P', { targetId: 'T1', type: 'page', url: SHOP, parent: null, navAt: Date.now(), nav: 0, done: new Set(), timer: 0 });
  /** The tab's document is replaced: a new top loader, the widget's frame is a new one (a same-origin child frame's id
   *  changes with its parent's document). */
  let n = 1;
  const navigate = (url = SHOP) => {
    n++;
    doc.frames = [{ id: 'T1', loaderId: `L${n}`, url }, { id: `C${n}`, loaderId: `LC${n}`, url }];
    a.onEvent({ method: 'Page.frameNavigated', sessionId: 'P', params: { frame: { id: 'T1', loaderId: `L${n}`, url } } });
  };
  const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
  return { a, doc, asked, reports, writes, drawnAtWrite, navigate, until };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RC = '6LcarryCARRYcarryCARRYcarry0000000000000';

describe('off (the default): a solve whose document went away is dropped, as before', () => {
  test('the page reloads mid-solve: the answer is dropped at once (page_navigated) and the new page\'s widget is solved again', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ carry: false });
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    const second = a.pass('P');
    await until(() => asked.length === 2);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'page_navigated' });
    asked[1].answer({ id: 'cap_2', solution: { token: 'TOKEN-TWO-0123456789-0123456789' } });
    expect((await second)[0]).toMatchObject({ outcome: 'solved', solve_id: 'cap_2' });
    expect(writes).toEqual(['C2']);
    expect(reports.filter((e) => e.code === 'page_navigated')).toHaveLength(1);
    a.stop();
  });
});

// Off, a reCAPTCHA v2 token that answers before its widget drew its response field (READY) waits for that field on the
// document it was asked for. Written at once it went nowhere and the widget was done for that document: Google's demo
// page on Prod us-east (2026-12-10/11) kept an empty field to the client's 120 s deadline after every solve answered in
// under 0.9 s (5 of 50 visits).
describe('off (the default): a reCAPTCHA v2 token that answers before its widget drew its field waits for it on its document', () => {
  const rcWidget = () => widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: RC });
  test('the field is drawn after the answer: the token goes in once it is there, not into nothing, and the widget is done', async () => {
    const { a, doc, asked, reports, writes, drawnAtWrite, until } = rig({ carry: false });
    doc.caps = [rcWidget()];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    setTimeout(() => { doc.drawn = true; }, 600);
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'solved', solve_id: 'cap_1' });
    expect(r.carried).toBeUndefined();
    expect(writes).toEqual(['C1']);
    expect(drawnAtWrite).toEqual([true]);
    expect(reports.some((e) => e.code === 'page_navigated')).toBe(false);
    expect(await a.pass('P')).toEqual([]);
    expect(asked).toHaveLength(1);
    a.stop();
  });

  test('the page goes on while the token waits for its field: dropped (page_navigated), written into neither document', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ carry: false });
    doc.caps = [rcWidget()];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    await sleep(300);
    navigate();
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'page_navigated', solve_id: 'cap_1' });
    expect(writes).toEqual([]);
    expect(reports.filter((e) => e.code === 'page_navigated').map((e) => e.solve_id)).toEqual(['cap_1']);
    a.stop();
  });

  test('a field that never comes: the token goes in once the hold ran out on its document, as before (its callback)', async () => {
    const { a, doc, asked, writes, drawnAtWrite, until } = rig({ carry: false, readyHoldMs: 600 });
    doc.caps = [rcWidget()];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    const t = Date.now();
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    const [r] = await first;
    expect(Date.now() - t).toBeGreaterThanOrEqual(550);
    expect(r).toMatchObject({ outcome: 'solved', solve_id: 'cap_1' });
    expect(writes).toEqual(['C1']);
    expect(drawnAtWrite).toEqual([false]);
    a.stop();
  });

  test('a widget no script will draw (no reCAPTCHA script on the page), and a Turnstile widget: the token goes in at once', async () => {
    for (const cap of [{ ...rcWidget() }, widget('C1', 'LC1')]) {
      const { a, doc, asked, writes, until } = rig({ carry: false });
      doc.caps = [cap];
      doc.drawn = false;
      doc.script = cap.type !== 'recaptcha_v2';
      const first = a.pass('P');
      await until(() => asked.length === 1);
      const t = Date.now();
      asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
      expect((await first)[0]).toMatchObject({ outcome: 'solved', solve_id: 'cap_1' });
      expect(Date.now() - t).toBeLessThan(500);
      expect(writes).toEqual(['C1']);
      a.stop();
    }
  });
});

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

describe('a carried token never goes into another host\'s page (finding 1)', () => {
  test('the tab goes to another host while a kept reCAPTCHA v2 token waits for its field: dropped (page_navigated), nothing written there', async () => {
    const { a, doc, asked, reports, writes, until } = rig();
    // The widget in the top document (the main frame keeps its id across navigations), its field not drawn yet.
    doc.caps = [widget('T1', 'L1', { type: 'recaptcha_v2', sitekey: RC })];
    doc.drawn = false;
    const first = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    // While the token waits for the field, the tab goes to another host whose page takes a token at once.
    await sleep(300);
    doc.frames = [{ id: 'T1', loaderId: 'L9', url: 'https://other.example/login' }];
    doc.caps = [];
    doc.drawn = true;
    const [r] = await first;
    expect(r).toMatchObject({ outcome: 'failed', code: 'page_navigated', solve_id: 'cap_1' });
    expect(writes).toEqual([]);
    expect(reports.filter((e) => e.code === 'page_navigated').map((e) => e.solve_id)).toEqual(['cap_1']);
    expect(reports.some((e) => e.event === 'captcha.injected')).toBe(false);
    a.stop();
  });

  test('a page that turned into another host right as the token is written refuses it in the page: dropped, nothing written', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    // What the frame tree says lags what the page is: the page itself is on another host when the token is written.
    doc.pageHost = 'other.example';
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'page_navigated', solve_id: 'cap_1' });
    expect(writes).toEqual([]);
    expect(reports.some((e) => e.event === 'captcha.injected')).toBe(false);
    a.stop();
  });
});

describe('one owner per widget: a carried token and a new solve are never both put in (finding 2)', () => {
  test('a look of the new page that waited while the first solve was asked does not ask a second: the first lands, once', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ wait: { turnstile: 600 } });
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await sleep(150);
    // The page loads itself again during the first look's wait: a new frame, a look of its own that waits too.
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    const second = a.pass('P');
    await until(() => asked.length === 1);
    // The second look's wait ends while the first solve is in flight: it asks nothing.
    expect((await second)[0]).toMatchObject({ outcome: 'deferred' });
    expect(asked).toHaveLength(1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C2']);
    expect(reports.filter((e) => e.event === 'captcha.injected')).toHaveLength(1);
    a.stop();
  });

  test('a carried token that goes in while the new page\'s own look still waits ends that look without a solve, and no free pass is claimed', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ wait: { turnstile: 600 } });
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await sleep(300);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    const second = a.pass('P');
    await until(() => asked.length === 1);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    // The token is in the new page's widget; its pass shows as a free one to anything that looks now.
    doc.caps = [widget('C2', 'LC2', { solved: true })];
    expect((await second)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    await sleep(100);
    expect(asked).toHaveLength(1);
    expect(writes).toEqual(['C2']);
    expect(reports.some((e) => e.event === 'captcha.solved' && e.method === 'waited')).toBe(false);
    a.stop();
  });

  test('a widget whose own look asked the solver keeps it: the carried token is dropped, and only that look\'s token goes in', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ wait: { recaptcha_v2: 600 } });
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: RC })];
    doc.drawn = false;
    const first = a.pass('P');
    await sleep(300);
    navigate();
    doc.caps = [widget('C2', 'LC2', { type: 'recaptcha_v2', sitekey: RC })];
    const second = a.pass('P');
    await until(() => asked.length === 1);
    // The first answers at once; its token waits for the new page's field, while that page's own look asks for its own.
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    await until(() => asked.length === 2);
    doc.drawn = true;
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'page_navigated', solve_id: 'cap_1' });
    asked[1].answer({ id: 'cap_2', solution: { token: 'TOKEN-TWO-0123456789-0123456789' } });
    expect((await second)[0]).toMatchObject({ outcome: 'solved', solve_id: 'cap_2' });
    expect(writes).toEqual(['C2']);
    expect(reports.filter((e) => e.event === 'captcha.injected').map((e) => e.solve_id)).toEqual(['cap_2']);
    a.stop();
  }, READY_WAIT_MS + 5000);
});

describe('one owner per widget, re-review: no look asks while a carried token goes in, nor after it went in', () => {
  test('A: a carried token holds a widget no look owns while it goes in: a look scheduled meanwhile asks nothing, and one token goes in', async () => {
    const { a, doc, asked, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1', { type: 'recaptcha_v2', sitekey: RC })];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    // The page loads again; its widget's field is not drawn yet, so the carried token waits for it (land).
    navigate();
    doc.caps = [widget('C2', 'LC2', { type: 'recaptcha_v2', sitekey: RC })];
    doc.drawn = false;
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    await sleep(150);
    // A look the new page's frame scheduled: the widget is the carried token's while it goes in.
    const second = a.pass('P');
    await sleep(100);
    expect(asked).toHaveLength(1);
    doc.drawn = true;
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(await second).toEqual([]);
    expect(writes).toEqual(['C2']);
    a.stop();
  });

  test('B: a look away moving the exit (the site\'s third hard challenge) when a carried token goes into its widget asks nothing when it is back', async () => {
    let release = () => {};
    let moving = false;
    const moveExit = () => new Promise((r) => { moving = true; release = () => r({ moved: false, code: 'exit_move_off', error: 'off' }); });
    const { a, doc, asked, writes, navigate, until } = rig({ wait: { turnstile: 600 }, moveExit });
    // One hard challenge on the site already: the first look is the second (no move), the new page's look the third.
    a.hard.set('shop.example', [Date.now()]);
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await sleep(150);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    const second = a.pass('P');
    await until(() => asked.length === 1);
    // The new page's look is away asking for another exit when the first solve answers and goes into its widget.
    await until(() => moving);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    release();
    await sleep(100);
    expect(asked).toHaveLength(1);
    expect((await second)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C2']);
    a.stop();
  });
});

describe('third review: a carried token going in holds its widget to the end, and never covers a token the widget has', () => {
  test('A, the widget has a look of its own: that look ends while the token goes in, and a look started then asks nothing (landing)', async () => {
    let release = () => {};
    let moving = false;
    const moveExit = () => new Promise((r) => { moving = true; release = () => r({ moved: false, code: 'exit_move_off', error: 'off' }); });
    const { a, doc, asked, reports, writes, navigate, until } = rig({ wait: { turnstile: 600 }, moveExit });
    a.hard.set('shop.example', [Date.now()]);
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await sleep(150);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    // L2: the new widget's look; it is away moving the exit (the site's third hard challenge) when the first answers.
    const second = a.pass('P');
    await until(() => asked.length === 1);
    await until(() => moving);
    let openTree = () => {};
    doc.gate = new Promise((r) => { openTree = r; });
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    // The carried token claimed the widget (landing) and waits on its frame tree read.
    await until(() => a.landing.size > 0);
    release();
    // L2 back while the token is going in: it asks nothing and ends (deferred), and its pass frees the widget (busy).
    expect((await second)[0]).toMatchObject({ outcome: 'deferred' });
    // A look from the new frame's commit, while the token is still going in.
    const third = a.pass('P');
    await sleep(50);
    openTree();
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    await sleep(800);
    expect(asked).toHaveLength(1);
    expect(await third).toEqual([]);
    expect(writes).toEqual(['C2']);
    expect(reports.some((e) => e.event === 'captcha.solved' && e.method === 'waited')).toBe(false);
    a.stop();
  });

  test('a widget that passed meanwhile keeps its own token: the carried one is not written over it, and no solve is asked for it', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    // The new page's widget passes (a click, or by itself) between the look that found it and the write.
    doc.filled = true;
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'passed_meanwhile', solve_id: 'cap_1' });
    expect(writes).toEqual([]);
    expect(await a.pass('P')).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(reports.some((e) => e.event === 'captcha.injected')).toBe(false);
    // The paid solve is said to be unused (the control plane stamps its row).
    expect(reports.filter((e) => e.code === 'passed_meanwhile').map((e) => [e.event, e.solve_id])).toEqual([['captcha.failed', 'cap_1']]);
    a.stop();
  });

  // The in-page half, on a document of the page's own shape: what the token is written into, and which callbacks run.
  const page = (host: string, o: { ts?: string; rc?: string } = {}) => {
    const calls: string[] = [];
    const ts = { value: o.ts ?? '', dispatchEvent: () => true };
    const rc = { value: o.rc ?? '', textContent: o.rc ?? '' };
    const cb = { getAttribute: () => 'onTok' };
    const doc: any = {
      location: { hostname: host },
      defaultView: { onTok: (t: string) => calls.push(t) },
      querySelector: (q: string) => (q === '.cf-turnstile' ? cb : null),
      querySelectorAll: (q: string) => (q.includes('cf-turnstile-response') ? [ts] : q.includes('.cf-turnstile[data-callback]') || q.includes('.g-recaptcha[data-callback]') ? [cb]
        : q.includes('g-recaptcha-response') ? [rc] : []),
      createElement: () => ({}),
    };
    return { doc, ts, rc, calls };
  };
  const OWN = 'THE-WIDGET-S-OWN-TOKEN-0123456789';
  test('in the page: a carried Turnstile token is refused over a token the widget holds, and its callback is not run again', () => {
    const held = page('shop.example', { ts: OWN });
    expect(injectTurnstile.call(held.doc, 'CARRIED-TOKEN-0123456789-0123456789', null, 'shop.example')).toEqual({ refused: 'solved' });
    expect([held.ts.value, held.calls]).toEqual([OWN, []]);
    const empty = page('shop.example');
    expect(injectTurnstile.call(empty.doc, 'CARRIED-TOKEN-0123456789-0123456789', null, 'shop.example')).toMatchObject({ fields: 1, called: 1 });
    expect(empty.ts.value).toBe('CARRIED-TOKEN-0123456789-0123456789');
    // A token solved for this document (no host named) goes in as before.
    const own = page('shop.example', { ts: OWN });
    expect(injectTurnstile.call(own.doc, 'SOLVED-HERE-0123456789-0123456789', null)).toMatchObject({ called: 1 });
  });

  test('in the page: a carried reCAPTCHA v2 token is refused over a token the widget holds, and its callback is not run again', () => {
    const held = page('shop.example', { rc: OWN });
    expect(injectRecaptcha.call(held.doc, 'CARRIED-TOKEN-0123456789-0123456789', RC, 'shop.example')).toBe(-2);
    expect([held.rc.value, held.calls]).toEqual([OWN, []]);
    const empty = page('shop.example');
    expect(injectRecaptcha.call(empty.doc, 'CARRIED-TOKEN-0123456789-0123456789', RC, 'shop.example')).toBe(1);
    expect(empty.rc.value).toBe('CARRIED-TOKEN-0123456789-0123456789');
    expect(injectRecaptcha.call(page('other.example').doc, 'CARRIED-TOKEN-0123456789-0123456789', RC, 'shop.example')).toBe(-1);
  });
});

describe('follow-up: a pass the widget earned itself is its own, and a carried token is refused only by its own widget\'s field', () => {
  test('the widget\'s own look sees it pass while a carried token goes in: the free pass is reported, the solve flagged unused, and the carried result is not that look\'s', async () => {
    const { a, doc, asked, reports, writes, navigate, until } = rig({ wait: { turnstile: 600 } });
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await sleep(150);
    navigate();
    doc.caps = [widget('C2', 'LC2')];
    // L2: the new widget's own look, waiting.
    const second = a.pass('P');
    await until(() => asked.length === 1);
    let openTree = () => {};
    doc.gate = new Promise((r) => { openTree = r; });
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    await until(() => a.landing.size > 0);
    // While the carried token goes in, the widget passes by itself, and its own look sees it.
    doc.filled = true;
    doc.caps = [widget('C2', 'LC2', { solved: true })];
    await sleep(600);
    openTree();
    expect((await first)[0]).toMatchObject({ outcome: 'failed', code: 'passed_meanwhile', solve_id: 'cap_1' });
    expect((await second)[0]).not.toMatchObject({ carried: true });
    expect(writes).toEqual([]);
    expect(asked).toHaveLength(1);
    expect(reports.filter((e) => e.event === 'captcha.solved' && e.method === 'waited')).toHaveLength(1);
    expect(reports.filter((e) => e.code === 'passed_meanwhile').map((e) => e.solve_id)).toEqual(['cap_1']);
    expect(reports.some((e) => e.event === 'captcha.injected')).toBe(false);
    a.stop();
  });

  // A page of two widgets, in the page's own shape: each a container naming its sitekey, its own field and callback.
  type El = { attrs: Record<string, string>; kids: El[]; parentElement: El | null; value?: string; textContent?: string;
    getAttribute(n: string): string | null; querySelectorAll(q: string): El[]; querySelector(q: string): El | null; dispatchEvent(): boolean };
  const el = (attrs: Record<string, string> = {}, kids: El[] = [], value?: string): El => {
    const e: El = { attrs, kids, parentElement: null, value, textContent: value, getAttribute: (n) => attrs[n] ?? null, dispatchEvent: () => true,
      querySelectorAll: (q) => { const out: El[] = []; const walk = (x: El) => { for (const k of x.kids) { if (match(k, q)) out.push(k); walk(k); } }; walk(e); return out; },
      querySelector: (q) => e.querySelectorAll(q)[0] ?? null };
    for (const k of kids) k.parentElement = e;
    return e;
  };
  // The selectors the page functions use, matched on this small tree.
  const match = (x: El, q: string) => q.split(',').some((one) => {
    const sel = one.trim().split(' ').pop()!;
    if (/name="cf-turnstile-response"/.test(sel)) return x.attrs.name === 'cf-turnstile-response';
    if (/name="g-recaptcha-response"|id\^="g-recaptcha-response"/.test(sel)) return x.attrs.name === 'g-recaptcha-response';
    if (sel === '[data-sitekey]') return 'data-sitekey' in x.attrs;
    if (sel === '.g-recaptcha[data-sitekey]') return x.attrs.class === 'g-recaptcha' && 'data-sitekey' in x.attrs;
    if (sel === '.g-recaptcha[data-callback]') return x.attrs.class === 'g-recaptcha' && 'data-callback' in x.attrs;
    if (sel === '.cf-turnstile[data-callback]') return x.attrs.class === 'cf-turnstile' && 'data-callback' in x.attrs;
    if (sel === '.cf-turnstile') return x.attrs.class === 'cf-turnstile';
    return false;
  });
  const twoWidgets = (cls: string, field: string, a: string, b: string) => {
    const calls: string[] = [];
    const fa = el({ name: field }, [], a), fb = el({ name: field }, [], b);
    const root = el({}, [el({ class: cls, 'data-sitekey': 'KEY-A', 'data-callback': 'onA' }, [fa]), el({ class: cls, 'data-sitekey': 'KEY-B', 'data-callback': 'onB' }, [fb])]);
    const doc: any = { location: { hostname: 'shop.example' }, defaultView: { onA: (t: string) => calls.push('A:' + t), onB: (t: string) => calls.push('B:' + t) },
      querySelectorAll: root.querySelectorAll, querySelector: root.querySelector, createElement: () => el({ name: field }) };
    return { doc, fa, fb, calls };
  };
  const OWN_A = 'WIDGET-A-S-OWN-TOKEN-0123456789';
  const CARRIED = 'CARRIED-TOKEN-0123456789-0123456789';

  test('in the page, two Turnstile widgets: the other widget\'s token does not refuse a carried token for this one; only this one\'s field and callback get it', () => {
    const p = twoWidgets('cf-turnstile', 'cf-turnstile-response', OWN_A, '');
    expect(injectTurnstile.call(p.doc, CARRIED, null, 'shop.example', 'KEY-B')).toMatchObject({ fields: 1, called: 1 });
    expect([p.fa.value, p.fb.value, p.calls]).toEqual([OWN_A, CARRIED, ['B:' + CARRIED]]);
    // This widget's own token refuses it.
    const q = twoWidgets('cf-turnstile', 'cf-turnstile-response', '', OWN_A);
    expect(injectTurnstile.call(q.doc, CARRIED, null, 'shop.example', 'KEY-B')).toEqual({ refused: 'solved' });
    expect([q.fa.value, q.fb.value, q.calls]).toEqual(['', OWN_A, []]);
  });

  test('in the page, a widget whose page put its field outside its container: the document\'s field is its own (refused when it holds a token, else written)', () => {
    for (const [cls, field, fn] of [['g-recaptcha', 'g-recaptcha-response', injectRecaptcha], ['cf-turnstile', 'cf-turnstile-response', injectTurnstile]] as const) {
      const make = (v: string) => {
        const f = el({ name: field }, [], v);
        const root = el({}, [el({ class: cls, 'data-sitekey': 'KEY-B', 'data-callback': 'onB' }), f]);
        const calls: string[] = [];
        const doc: any = { location: { hostname: 'shop.example' }, defaultView: { onB: (t: string) => calls.push(t) },
          querySelectorAll: root.querySelectorAll, querySelector: root.querySelector, createElement: () => el({ name: field }) };
        return { doc, f, calls };
      };
      const call = (doc: any) => (cls === 'g-recaptcha' ? (fn as any).call(doc, CARRIED, 'KEY-B', 'shop.example') : (fn as any).call(doc, CARRIED, null, 'shop.example', 'KEY-B'));
      const held = make(OWN_A);
      expect(call(held.doc)).toEqual(cls === 'g-recaptcha' ? -2 : { refused: 'solved' });
      expect([held.f.value, held.calls]).toEqual([OWN_A, []]);
      const empty = make('');
      call(empty.doc);
      expect([empty.f.value, empty.calls]).toEqual([CARRIED, [CARRIED]]);
    }
  });

  test('in the page, two reCAPTCHA v2 widgets: the other widget\'s token does not refuse a carried token for this one; only this one\'s field and callback get it', () => {
    const p = twoWidgets('g-recaptcha', 'g-recaptcha-response', OWN_A, '');
    expect(injectRecaptcha.call(p.doc, CARRIED, 'KEY-B', 'shop.example')).toBe(1);
    expect([p.fa.value, p.fb.value, p.calls]).toEqual([OWN_A, CARRIED, ['B:' + CARRIED]]);
    const q = twoWidgets('g-recaptcha', 'g-recaptcha-response', '', OWN_A);
    expect(injectRecaptcha.call(q.doc, CARRIED, 'KEY-B', 'shop.example')).toBe(-2);
    expect([q.fa.value, q.fb.value, q.calls]).toEqual(['', OWN_A, []]);
  });
});

describe('a solve in flight holds only the same widget on the same host (finding 3)', () => {
  test('the same widget on another host is asked at once; the same widget back on the first host waits for the first solve and gets it', async () => {
    const { a, doc, asked, writes, navigate, until } = rig();
    doc.caps = [widget('C1', 'LC1')];
    const first = a.pass('P');
    await until(() => asked.length === 1);
    navigate('https://other.example/login');
    doc.caps = [widget('C2', 'LC2', { url: 'https://other.example/login' })];
    const second = a.pass('P');
    await until(() => asked.length === 2);
    expect(asked.map((x) => hostOf(x.challenge.url))).toEqual(['shop.example', 'other.example']);
    asked[1].answer({ id: 'cap_2', solution: { token: 'TOKEN-TWO-0123456789-0123456789' } });
    expect((await second)[0]).toMatchObject({ outcome: 'solved', solve_id: 'cap_2' });
    // Back on the first host while its solve is still in flight: that widget waits for it, no third solve.
    navigate();
    doc.caps = [widget('C3', 'LC3')];
    expect(await a.pass('P')).toEqual([]);
    expect(asked).toHaveLength(2);
    asked[0].answer({ id: 'cap_1', solution: { token: 'TOKEN-ONE-0123456789-0123456789' } });
    expect((await first)[0]).toMatchObject({ outcome: 'solved', carried: true, solve_id: 'cap_1' });
    expect(writes).toEqual(['C2', 'C3']);
    a.stop();
  });
});

describe('what a token is bound to', () => {
  test('the same widget across documents and frames is one key; another Turnstile action or cdata, sitekey, tab or exact host is another', () => {
    const k = carryKey('P', widget('C1', 'L1'));
    expect(carryKey('P', widget('C9', 'L9'))).toBe(k);
    expect(carryKey('Q', widget('C1', 'L1'))).not.toBe(k);
    for (const extra of [{ action: 'login' }, { cdata: 'n1' }, { sitekey: '0x4AAAAAAAother00000000000' }, { url: 'https://other.example/login' }, { url: 'https://www.shop.example/login' }]) {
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
