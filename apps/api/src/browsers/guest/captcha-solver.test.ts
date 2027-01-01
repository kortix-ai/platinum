// The guest's CAPTCHA click (captcha-solver.cjs) on a fake CDP session and a fake clock: which frames
// it acts on, when it clicks, where, along what path, and when it stops.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CAPTCHA_SOLVER_FILE, CAPTCHA_SOLVER_LOADED, BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD, captchaSolverInstallCmd, captchaHoldClearCmd, guestFiles } from '../image';

const { watch, event, path, readWidget, browserState, FOCUS_ELSEWHERE, WATCH_KEYS, KEYED, PRESS_FORCE } = require('./captcha-solver.cjs');

const CHALLENGE = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/0x4AAA/light/fbE/new/normal/auto/';
const FRAME_BOX = { x: 40, y: 250, w: 300, h: 65 };
const CHECKBOX = { x: 16, y: 20, w: 24, h: 24 };
const quad = (b: typeof FRAME_BOX) => [b.x, b.y, b.x + b.w, b.y, b.x + b.w, b.y + b.h, b.x, b.y + b.h];
// The frame has a 2 px border: the checkbox is placed from its content box.
const model = (b: typeof FRAME_BOX, border = 0) => ({ border: quad({ x: b.x - border, y: b.y - border, w: b.w + 2 * border, h: b.h + 2 * border }), content: quad(b), width: b.w + 2 * border, height: b.h + 2 * border });
let pages = 0;
const widgetDoc = (state: 'checkbox' | 'verifying' | 'success') => ({
  nodeType: 9, nodeName: '#document', children: [{ nodeType: 1, nodeName: 'HTML', children: [{ nodeType: 1, nodeName: 'BODY', children: [{
    nodeType: 1, nodeName: 'DIV', shadowRoots: [{ nodeType: 11, nodeName: '#document-fragment', children: [
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'checkbox' ? '' : 'display: none'], children: [
        { nodeType: 1, nodeName: 'INPUT', backendNodeId: 77, attributes: ['type', 'checkbox'] },
        { nodeType: 3, nodeName: '#text', nodeValue: 'Verify you are human' }] },
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'verifying' ? '' : 'display: none'], children: [{ nodeType: 3, nodeName: '#text', nodeValue: 'Verifying...' }] },
      { nodeType: 1, nodeName: 'DIV', attributes: ['style', state === 'success' ? '' : 'display: none'], children: [{ nodeType: 3, nodeName: '#text', nodeValue: 'Success!' }] },
    ] }] }] }] }],
});

type Sent = { method: string; params: any; session?: string; t: number };
/** A page with one frame. `state(clicks, t)` is what the widget shows; `url(t)` the frame's URL; `hit(sent)` the node
 *  under the pointer (5 is the widget's frame); `typing(t)` whether a key reached the page while the solver watched.
 *  `browser` and `clock` are shared by several fakes to stand for several widgets, tabs or popups of one browser; `log`
 *  collects every fake's CDP calls in order. */
function fake(o: { state: (clicks: number, t: number) => 'checkbox' | 'verifying' | 'success'; url?: (t: number) => string; pageIsFrame?: boolean;
  hit?: (sent: Sent[], at: { x: number; y: number }) => number; typing?: (t: number) => boolean; page?: string; browser?: any; clock?: { t: number }; log?: Sent[];
  /** The page's scroll offset at each read (n counts the reads). */ scrollY?: (n: number) => number;
  /** A command the tab never answers (a background tab's input, a page that loops). */ hang?: (method: string, params: any, sent: Sent[]) => boolean;
  hidden?: boolean; top?: string;
  /** The focus is in another site's frame (FOCUS_ELSEWHERE). */ focusElsewhere?: (t: number) => boolean;
  /** A handoff's hold file (captcha-solver.cjs HOLD_FILE). */ holdFile?: string;
  /** The command and try deadlines (real ms). */ cmdMs?: number; tryMs?: number;
  /** The page sends the widget's frame to `to` once the solver sends its first `on` input: the proxy passes the navigation on
   *  (`event`) and/or it commits (Target.getTargetInfo reads `to`). */ nav?: { on: 'mouseMoved' | 'mousePressed'; to: string; event?: boolean; commit?: boolean };
  /** The frame's target id (two watchers of one frame share it); by default one of its own. */ targetId?: string;
  /** Runs as Target.getTargetInfo is answered, with what was sent so far. */ onInfo?: (sent: Sent[]) => void }) {
  const clock = o.clock ?? { t: 0 };
  let clicks = 0;
  const n = ++pages;
  const page = o.page ?? `PS${n}`, frame = `FS${n}`, targetId = o.targetId ?? `F${n}`;
  let navigatedTo: string | null = null;
  const sent: Sent[] = [];
  let reads = 0;
  const send = async (method: string, params: any = {}, session?: string): Promise<any> => {
    const t = clock.t;
    sent.push({ method, params, session, t });
    o.log?.push({ method, params, session, t });
    if (o.nav && navigatedTo === null && method === 'Input.dispatchMouseEvent' && params.type === o.nav.on) {
      navigatedTo = o.nav.to;
      if (o.nav.event !== false) for (const m of ['Page.frameRequestedNavigation', 'Page.frameStartedNavigating']) event({ method: m, params: { frameId: targetId, url: o.nav.to } });
    }
    if (o.hang?.(method, params, sent)) return new Promise(() => {});
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'P', url: o.top ?? 'https://shop.example.com/checkout', ...(o.pageIsFrame ? { parentId: 'X' } : {}) } } };
      case 'Target.getTargetInfo': o.onInfo?.(sent); return { targetInfo: { targetId, type: 'iframe', url: navigatedTo !== null && o.nav?.commit ? navigatedTo : (o.url ?? (() => CHALLENGE))(t) } };
      case 'DOM.getDocument': return { root: widgetDoc(o.state(clicks, t)) };
      case 'DOM.getFrameOwner': return { backendNodeId: 5 };
      case 'DOM.getBoxModel': return { model: params.backendNodeId === 5 ? model(FRAME_BOX, 2) : model(CHECKBOX) };
      case 'DOM.getNodeForLocation': return { backendNodeId: (o.hit ?? (() => 5))(sent, params) };
      case 'Page.getLayoutMetrics': return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720 }, cssLayoutViewport: { pageX: 0, pageY: (o.scrollY ?? (() => 0))(reads++), clientWidth: 1280, clientHeight: 720 } };
      case 'Page.createIsolatedWorld': return { executionContextId: 9 };
      case 'Runtime.evaluate':
        if (params.expression === 'document.activeElement') return { result: { type: 'object', subtype: 'node', objectId: 'focused-input' } };
        if (params.expression === KEYED) return { result: { type: 'boolean', value: (o.typing ?? (() => false))(t) } };
        if (params.expression === 'document.visibilityState') return { result: { type: 'string', value: o.hidden ? 'hidden' : 'visible' } };
        if (params.expression === FOCUS_ELSEWHERE) return { result: { type: 'boolean', value: (o.focusElsewhere ?? (() => false))(t) } };
        return { result: { type: 'undefined' } };
      case 'Input.dispatchMouseEvent': if (params.type === 'mouseReleased') clicks++; return {};
      default: return {};
    }
  };
  const run = () => watch({ send, page, frame, target: { targetId, type: 'iframe', url: '', parentFrameId: 'P' },
    sleep: async (ms: number) => { clock.t += ms; }, now: () => clock.t, browser: o.browser ?? browserState(), cmdMs: o.cmdMs ?? 20, tryMs: o.tryMs ?? 150,
    holdFile: o.holdFile ?? join(tmpdir(), 'pt-no-such-hold-file') });
  return { run, sent, page, frame, targetId, input: () => sent.filter((s) => s.method === 'Input.dispatchMouseEvent'), presses: () => sent.filter((s) => s.params?.type === 'mousePressed') };
}

test('an interactive widget: after the wait for a pass without a click, one click on its checkbox, along a path in the page, pressed in its frame', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox') });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  const ev = f.input();
  const moves = ev.filter((e) => e.params.type === 'mouseMoved');
  const press = ev.find((e) => e.params.type === 'mousePressed')!, release = ev.find((e) => e.params.type === 'mouseReleased')!;
  // The moves go to the page; the press and the release to the widget's own frame.
  expect(new Set(moves.map((e) => e.session))).toEqual(new Set([f.page]));
  expect([press.session, release.session]).toEqual([f.frame, f.frame]);
  expect(moves.length).toBeGreaterThanOrEqual(10);
  // The press lands on the checkbox, at the point in the frame: the checkbox's box in the frame.
  for (const e of [press, release]) {
    expect(e.params.x).toBeGreaterThan(CHECKBOX.x); expect(e.params.x).toBeLessThan(CHECKBOX.x + CHECKBOX.w);
    expect(e.params.y).toBeGreaterThan(CHECKBOX.y); expect(e.params.y).toBeLessThan(CHECKBOX.y + CHECKBOX.h);
  }
  // Pressure 0.5 on the press, as an X11 mouse button gives; none on the release.
  expect(PRESS_FORCE).toBe(0.5);
  expect(press.params).toMatchObject({ button: 'left', buttons: 1, clickCount: 1, force: 0.5 });
  expect(release.params.force).toBeUndefined();
  // One whole pixel for the hit test, the press and the release (the page point is the frame's box plus the point in it);
  // hit-tested as a real click is (pointer-events: none passed through), twice a frame apart before the press and once before
  // the release.
  expect(Number.isInteger(press.params.x) && Number.isInteger(press.params.y)).toBe(true);
  expect(release.params).toMatchObject({ x: press.params.x, y: press.params.y });
  const at = { x: press.params.x + FRAME_BOX.x, y: press.params.y + FRAME_BOX.y };
  const hits = f.sent.filter((s) => s.method === 'DOM.getNodeForLocation');
  expect(hits.map((h) => h.params)).toEqual(Array(3).fill({ ...at, includeUserAgentShadowDOM: true, ignorePointerEventsNone: false }));
  // Every move is a whole pixel, and each one moves.
  for (let i = 0; i < moves.length; i++) {
    expect(Number.isInteger(moves[i].params.x) && Number.isInteger(moves[i].params.y)).toBe(true);
    if (i) expect(moves[i].params.x !== moves[i - 1].params.x || moves[i].params.y !== moves[i - 1].params.y).toBe(true);
  }
  const pressAt = f.sent.indexOf(press), releaseAt = f.sent.indexOf(release);
  expect(hits.filter((h) => f.sent.indexOf(h) < pressAt)).toHaveLength(2);
  expect(hits[1].t - hits[0].t).toBeGreaterThanOrEqual(16);
  expect(f.sent.indexOf(hits[2])).toBeGreaterThan(pressAt);
  expect(f.sent.indexOf(hits[2])).toBeLessThan(releaseAt);
  expect(release.params).toMatchObject({ button: 'left', buttons: 0, clickCount: 1 });
  // It came from elsewhere, ended where it presses, pressed after a rest, and held the button.
  expect(Math.hypot(moves[0].params.x - at.x, moves[0].params.y - at.y)).toBeGreaterThan(50);
  expect(moves.at(-1)!.params).toMatchObject(at);
  expect(press.t - moves.at(-1)!.t).toBeGreaterThanOrEqual(90);
  expect(release.t - press.t).toBeGreaterThanOrEqual(60);
  expect(press.t).toBeGreaterThanOrEqual(3000);
});

test('another site\'s frame laid over the checkbox gets no press, whether it is there from the start or appears during the approach', async () => {
  const still = fake({ state: () => 'checkbox', hit: () => 99 });
  expect(await still.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(still.presses()).toEqual([]);
  // The page shows the overlay once the mouse starts toward the widget: the check at the press sees it.
  const late = fake({ state: () => 'checkbox', hit: (sent) => (sent.some((s) => s.params?.type === 'mouseMoved') ? 99 : 5) });
  expect(await late.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(late.input().some((e) => e.params.type === 'mouseMoved')).toBe(true);
  expect(late.presses()).toEqual([]);
});

test('covered between the press and the release: the release still goes (the pressed frame holds the mouse), and no more tries', async () => {
  const f = fake({ state: () => 'checkbox', hit: (sent) => (sent.some((s) => s.params?.type === 'mousePressed') ? 99 : 5) });
  expect(await f.run()).toEqual({ clicks: 1, why: 'covered' });
  expect(f.input().filter((e) => e.params.type !== 'mouseMoved').map((e) => e.params.type)).toEqual(['mousePressed', 'mouseReleased']);
});

/** At most `max` presses in any 60 s of the shared clock. */
const perMinute = (presses: Sent[]) => Math.max(0, ...presses.map((p) => presses.filter((q) => q.t >= p.t && q.t - p.t < 60_000).length));

test('the browser gets at most three clicks a minute and ten an hour, across every tab and popup', async () => {
  const browser = browserState(), clock = { t: 0 }, log: Sent[] = [];
  // Twenty tabs, one after the other, each with a widget that keeps asking.
  for (let i = 0; i < 20; i++) await fake({ state: () => 'checkbox', browser, clock, log }).run();
  const presses = log.filter((s) => s.params?.type === 'mousePressed');
  expect(perMinute(presses)).toBeLessThanOrEqual(3);
  const hour = presses.filter((p) => p.t < 3_600_000);
  expect(hour.length).toBeLessThanOrEqual(10);
  expect(hour.length).toBeGreaterThan(3);
});

test('six widgets at once: the slot is taken before the mouse moves, so three presses, and one widget drives the mouse at a time', async () => {
  const browser = browserState(), clock = { t: 0 }, log: Sent[] = [];
  await Promise.all(Array.from({ length: 6 }, () => fake({ state: () => 'checkbox', browser, clock, log }).run()));
  const input = log.filter((s) => s.method === 'Input.dispatchMouseEvent');
  const presses = input.filter((s) => s.params.type === 'mousePressed');
  expect(perMinute(presses)).toBeLessThanOrEqual(3);
  // From each try's first move to its release, every mouse event is that tab's own (its page's moves, its frame's press).
  const tab = (e: Sent) => e.session!.slice(2);
  for (let k = 0; k < input.length; k++) {
    if (input[k].params.type !== 'mouseReleased') continue;
    let a = k; while (a > 0 && tab(input[a - 1]) === tab(input[k]) && input[a - 1].params.type !== 'mouseReleased') a--;
    const run = input.slice(a, k + 1);
    expect(new Set(run.map(tab)).size).toBe(1);
    expect(run.filter((e) => e.params.type === 'mouseMoved').length).toBeGreaterThanOrEqual(10);
  }
});

test('a key reaching the page during a try calls it off before the press; listeners only around a try; the focus goes back after the click of a client that was typing', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), typing: (t) => t < 12_000 });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  expect(f.presses()[0].t).toBeGreaterThanOrEqual(12_000);
  const release = f.sent.findIndex((s) => s.params?.type === 'mouseReleased');
  const refocus = f.sent.findIndex((s) => s.method === 'Runtime.callFunctionOn');
  expect(refocus).toBeGreaterThan(release);
  expect(f.sent[refocus].params).toMatchObject({ objectId: 'focused-input' });
  expect(f.sent[refocus].params.functionDeclaration).toContain('focus');
  // Every evaluate is in the isolated world the solver made, never the page's own.
  const evals = f.sent.filter((s) => s.method === 'Runtime.evaluate');
  expect(evals.every((s) => s.params.contextId === 9)).toBe(true);
  // Each try adds the listeners and removes them; none are left between tries, or after the click.
  const kinds = evals.map((s) => (s.params.expression.includes('addEventListener') ? 'on' : s.params.expression.includes('removeEventListener') ? 'off' : 'x'))
    .filter((k) => k !== 'x');
  expect(kinds.length).toBeGreaterThanOrEqual(4);
  expect(kinds.join(' ')).toMatch(/^(on off ?)+$/);
});

test('on a scrolled page the hit test is in document coordinates: a victim under the press point, not under the viewport point, stops it', async () => {
  // Scrolled 20 px. The victim covers the document point the press lands on; the same numbers read as document coordinates are the widget.
  const victimUnderPress = fake({ state: () => 'checkbox', scrollY: () => 20, hit: (sent, at) => (sent.some((s) => s.method === 'DOM.getNodeForLocation' && s.params === at) && at.y >= 250 + 20 + 20 ? 99 : 5) });
  expect(await victimUnderPress.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(victimUnderPress.presses()).toEqual([]);
  // And when the widget is there, the press goes, the test having asked for the point plus the scroll.
  const ok = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), scrollY: () => 20 });
  expect(await ok.run()).toEqual({ clicks: 1, why: 'passed' });
  const press = ok.presses()[0].params, hit = ok.sent.find((s) => s.method === 'DOM.getNodeForLocation')!.params;
  expect(hit).toMatchObject({ x: press.x + FRAME_BOX.x, y: press.y + FRAME_BOX.y + 20 });
});

test('a scroll between the two hit tests calls the press off', async () => {
  const f = fake({ state: () => 'checkbox', scrollY: (n) => (n > 1 ? 30 : 0) });
  expect(await f.run()).toEqual({ clicks: 0, why: 'covered' });
  expect(f.presses()).toEqual([]);
});

test('a tab that never answers input (in the background) cannot hold the mouse: its try ends and the other tab is solved', async () => {
  const browser = browserState(), clock = { t: 0 };
  const stuck = fake({ state: () => 'checkbox', browser, clock, hang: (m) => m === 'Input.dispatchMouseEvent' });
  const other = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), browser, clock });
  const [a, b] = await Promise.all([stuck.run(), other.run()]);
  expect(a.why).toBe('stuck');
  expect(b).toEqual({ clicks: 1, why: 'passed' });
  expect(other.presses()).toHaveLength(1);
  // The stuck try's slot went back: it never pressed.
  expect(browser.presses).toHaveLength(1);
});

test('a page that loops from the first mouse move cannot hold the mouse either', async () => {
  const browser = browserState(), clock = { t: 0 };
  let moved = false;
  const busy = fake({ state: () => 'checkbox', browser, clock, hang: (m, p) => { if (m === 'Input.dispatchMouseEvent') moved = true; return moved; } });
  const other = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), browser, clock });
  const [a, b] = await Promise.all([busy.run(), other.run()]);
  expect(a.why).toBe('stuck');
  expect(b).toEqual({ clicks: 1, why: 'passed' });
});

test('a tab that is not visible is not tried at all', async () => {
  const f = fake({ state: () => 'checkbox', hidden: true });
  expect(await f.run()).toEqual({ clicks: 0, why: 'timed out' });
  expect(f.input()).toEqual([]);
  expect(f.sent.some((s) => s.method === 'DOM.getNodeForLocation')).toBe(false);
});

test('one site gets at most five of the browser\'s ten clicks an hour', async () => {
  const browser = browserState(), clock = { t: 0 }, log: Sent[] = [];
  for (let i = 0; i < 30; i++) await fake({ state: () => 'checkbox', browser, clock, log, top: i % 3 ? 'https://a.shop.example/' : 'https://www.other.test/x' }).run();
  const hour = browser.presses.filter((p: any) => p.t < 3_600_000);
  const bySite = (site: string) => hour.filter((p: any) => p.site === site).length;
  expect(bySite('shop.example')).toBe(5);
  expect(bySite('other.test')).toBeLessThanOrEqual(5);
  expect(hour.length).toBeLessThanOrEqual(10);
});

test('the click times survive a proxy restart: a browser state read back from its file keeps the cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-state-'));
  try {
    const file = join(dir, 'state', 'clicks.json');
    const before = browserState(file);
    await fake({ state: () => 'checkbox', browser: before }).run();
    expect(before.presses).toHaveLength(3);
    // A new proxy (a new copy of the module) reads the same file: its next widget finds the minute's three spent.
    const after = browserState(file);
    expect(after.presses).toEqual(before.presses);
    const next = fake({ state: () => 'checkbox', browser: after });
    await next.run();
    expect(next.presses().filter((p) => p.t < 60_000)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the press goes to the widget\'s frame, so a page that covers it only while frames are drawn gets nothing: no press ever goes to the page', async () => {
  // Between frames the hit tests see the widget (the overlay is off), so the solver presses; only the frame's session
  // takes it, which no overlay can come between (captcha-solver.e2e.test.ts /flicker-* proves it on Chromium).
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox') });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  expect(f.input().filter((e) => e.session === f.page).map((e) => e.params.type)).not.toContain('mousePressed');
  expect(f.input().filter((e) => e.session === f.page).map((e) => e.params.type)).not.toContain('mouseReleased');
});

test('a try stuck after its press releases the button on the widget\'s frame, at the point it pressed', async () => {
  // The release never answers, and the try's deadline comes before the command's.
  const f = fake({ state: () => 'checkbox', cmdMs: 2000, tryMs: 150, hang: (m, p) => m === 'Input.dispatchMouseEvent' && p.type === 'mouseReleased' });
  expect((await f.run()).why).toBe('stuck');
  const releases = f.input().filter((e) => e.params.type === 'mouseReleased');
  const press = f.presses()[0];
  expect(releases.length).toBe(2);
  for (const r of releases) { expect(r.session).toBe(f.frame); expect(r.params).toMatchObject({ x: press.params.x, y: press.params.y }); }
});

test('while a handoff holds it (the hold file says a time to come) no try is made; a hold that has ended, or no file, holds nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-hold-'));
  try {
    const hold = join(dir, 'captcha-hold');
    // Held until 40 s on the fake clock: nothing moves before then, and the click comes after.
    writeFileSync(hold, '40000\n');
    const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), holdFile: hold });
    expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
    expect(f.input()[0].t).toBeGreaterThanOrEqual(40_000);
    // A file that names no time holds it for good (only the control plane writes there).
    writeFileSync(hold, 'x');
    const g = fake({ state: () => 'checkbox', holdFile: hold });
    expect(await g.run()).toEqual({ clicks: 0, why: 'timed out' });
    expect(g.input()).toEqual([]);
    // A hold already over holds nothing.
    writeFileSync(hold, '1');
    expect(await fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), holdFile: hold }).run()).toEqual({ clicks: 1, why: 'passed' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a handoff that starts during the approach stops the try before the press', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-hold-'));
  try {
    const hold = join(dir, 'captcha-hold');
    // The person takes the browser at the first mouse move, for good.
    const f = fake({ state: () => 'checkbox', holdFile: hold, hang: (m, p) => { if (m === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved') writeFileSync(hold, String(1e15)); return false; } });
    expect(await f.run()).toEqual({ clicks: 0, why: 'timed out' });
    // The first move went; the approach stopped there, and no later try moved at all.
    expect(f.input().map((e) => e.params.type)).toEqual(['mouseMoved']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an approach a handoff stops leaves the pointer where it stopped: the next approach starts there, with no jump', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-hold-'));
  try {
    const hold = join(dir, 'captcha-hold');
    const clock = { t: 0 };
    let held = false;
    // A short handoff starts at the first mouse move and lets go 5 s later.
    const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), clock, holdFile: hold,
      hang: (m, p) => { if (!held && m === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved') { held = true; writeFileSync(hold, String(clock.t + 5000)); } return false; } });
    expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
    const moves = f.input().filter((e) => e.params.type === 'mouseMoved');
    // The stopped approach sent one move; the next starts a step from it.
    const [stopped, next] = [moves[0], moves[1]];
    expect(next.t - stopped.t).toBeGreaterThanOrEqual(5000);
    expect(Math.hypot(next.params.x - stopped.params.x, next.params.y - stopped.params.y)).toBeLessThan(40);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the watch hears trusted presses as well as keys, in every same-site frame, and the focus in another site\'s frame stops a try', async () => {
  for (const t of ['keydown', 'beforeinput', 'input', 'pointerdown', 'mousedown']) expect(WATCH_KEYS).toContain(`"${t}"`);
  expect(WATCH_KEYS).toContain('w.frames');
  // The focus in another site's frame (its keys cannot be watched): no press while it stays there.
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), focusElsewhere: (t) => t < 20_000 });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  expect(f.presses()[0].t).toBeGreaterThanOrEqual(20_000);
});

test('with no client typing, the focus stays in the widget after the click, as a person\'s click leaves it', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox') });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  expect(f.sent.some((s) => s.method === 'Runtime.callFunctionOn')).toBe(false);
  // The handle to what had the focus is still let go.
  expect(f.sent.some((s) => s.method === 'Runtime.releaseObject' && s.params.objectId === 'focused-input')).toBe(true);
});

test('path: whole pixels, every step a move, and x and y tremor drawn apart', () => {
  // A straight vertical move (the bow drawn as 0.5, none): x moves only by its tremor. Each step draws x's tremor and then
  // y's; with x's always +0.63 and y's always -0.63 every x but the last is 101. One tremor for both made x alternate.
  let k = 0;
  const seq = [0.5, 0.5];
  const rnd = () => (k < seq.length ? seq[k++] : (k++ - seq.length) % 2 === 0 ? 0.95 : 0.05);
  const p = path({ x: 100, y: 0 }, { x: 100, y: 400 }, 24, rnd);
  expect(p.at(-1)).toMatchObject({ x: 100, y: 400 });
  expect(p.slice(0, -1).every((s: { x: number }) => s.x === 101)).toBe(true);
  for (let s = 1; s <= 20; s++) {
    let x = s; const r = () => ((x = (x * 16807) % 2147483647) / 2147483647);
    const q = path({ x: 900.4, y: 600.7 }, { x: 70, y: 280 }, 24, r);
    for (let i = 0; i < q.length; i++) {
      expect(Number.isInteger(q[i].x) && Number.isInteger(q[i].y)).toBe(true);
      if (i) expect(q[i].x !== q[i - 1].x || q[i].y !== q[i - 1].y).toBe(true);
    }
  }
});

test('the page sends the widget\'s frame to another site during the approach: no press, no more tries, and the site\'s hour is used up', async () => {
  const VICTIM = 'http://localhost:9/victim';
  // The navigation is passed on as it starts (not committed yet), or only committed (no event seen), or both.
  for (const nav of [{ event: true, commit: false }, { event: false, commit: true }, { event: true, commit: true }]) {
    const browser = browserState();
    const f = fake({ state: () => 'checkbox', browser, nav: { on: 'mouseMoved', to: VICTIM, ...nav } });
    expect([nav, await f.run()]).toEqual([nav, { clicks: 0, why: 'navigated' }]);
    expect(f.input().filter((e) => e.params.type !== 'mouseMoved')).toEqual([]);
    // The site has nothing left this hour; the browser's other sites still have theirs.
    expect(browser.presses.filter((p: any) => p.site === 'shop.example.com' || p.site === 'example.com').length).toBe(5);
    const again = fake({ state: () => 'checkbox', browser });
    expect(await again.run()).toEqual({ clicks: 0, why: 'timed out' });
    expect(again.input()).toEqual([]);
    const other = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), browser, top: 'https://other.test/' });
    expect(await other.run()).toEqual({ clicks: 1, why: 'passed' });
  }
});

test('the frame sent elsewhere between the press and the release gets no release', async () => {
  const f = fake({ state: () => 'checkbox', nav: { on: 'mousePressed', to: 'http://localhost:9/victim', event: true, commit: true } });
  expect(await f.run()).toEqual({ clicks: 0, why: 'navigated' });
  expect(f.input().filter((e) => e.params.type !== 'mouseMoved').map((e) => e.params.type)).toEqual(['mousePressed']);
});

test('the widget\'s own navigation within Cloudflare\'s challenge platform during a try calls that press off but costs no budget', async () => {
  const browser = browserState();
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), browser, nav: { on: 'mouseMoved', to: CHALLENGE + '?next', event: true, commit: false } });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  // The first try stopped before its press; the next one clicked. One slot taken, none burned.
  expect(f.presses()).toHaveLength(1);
  expect(browser.presses.filter((p: any) => p.burn)).toEqual([]);
  expect(browser.presses).toHaveLength(1);
});

test('a navigation passed on while the frame\'s URL is read just before the press calls the press off', async () => {
  // The proxy passes the navigation on while the solver awaits Target.getTargetInfo, whose answer still reads Cloudflare.
  let fired = false;
  const f = fake({ state: () => 'checkbox', onInfo: (sent) => {
    if (fired || sent.at(-2)?.method !== 'DOM.getNodeForLocation') return;
    fired = true;
    event({ method: 'Page.frameStartedNavigating', params: { frameId: f.targetId, url: 'http://localhost:9/victim' } });
  } });
  expect(await f.run()).toEqual({ clicks: 0, why: 'navigated' });
  expect(fired).toBe(true);
  expect(f.presses()).toEqual([]);
});

test('two watchers of one frame (its session attached again) share its navigation count: the first ending does not blind the second', async () => {
  const id = 'F-shared';
  // Set from inside the fake's callback, so typed wide (TypeScript would narrow it to null here).
  let firstDone = false, firstDoneAtMove = null as boolean | null;
  // The first passes without a click and ends; the second, still watching, sees the page send the frame elsewhere.
  const first = fake({ state: () => 'success', targetId: id });
  const second = fake({ state: () => 'checkbox', targetId: id, nav: { on: 'mouseMoved', to: 'http://localhost:9/victim', event: true, commit: false },
    hang: (m, p) => { if (firstDoneAtMove === null && m === 'Input.dispatchMouseEvent' && p.type === 'mouseMoved') firstDoneAtMove = firstDone; return false; } });
  const b = second.run();
  expect(await first.run()).toEqual({ clicks: 0, why: 'passed' });
  firstDone = true;
  expect(await b).toEqual({ clicks: 0, why: 'navigated' });
  expect(firstDoneAtMove).toBe(true);
  expect(second.presses()).toEqual([]);
});

test('the hold\'s clear is atomic: it removes its own handoff\'s hold, puts another\'s back, and leaves a newer one written meanwhile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-hold-clear-'));
  try {
    const file = join(dir, 'captcha-hold');
    const clear = (id: string, path = process.env.PATH) => Bun.spawnSync(captchaHoldClearCmd(id, file), { env: { ...process.env, PATH: path } }).exitCode;
    writeFileSync(file, '100 hnd_A\n');
    expect(clear('hnd_B')).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('100 hnd_A\n');
    expect(clear('hnd_A')).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(clear('hnd_A')).toBe(0);
    // A newer handoff's hold lands mid-clear, just before the clear's next ln or rm (once): the newer one stays.
    const shim = join(dir, 'bin');
    mkdirSync(shim);
    for (const tool of ['ln', 'rm']) {
      const real = Bun.spawnSync(['sh', '-c', `command -v ${tool}`]).stdout.toString().trim();
      writeFileSync(join(shim, tool), `#!/bin/sh\nif [ ! -e "${shim}/landed" ]; then : >"${shim}/landed"; printf '200 hnd_NEW\\n' >"${file}.new" && mv -f "${file}.new" "${file}"; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    }
    writeFileSync(file, '100 hnd_A\n');
    expect(clear('hnd_B', `${shim}:${process.env.PATH}`)).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('200 hnd_NEW\n');
    expect(readdirSync(dir).sort()).toEqual(['bin', 'captcha-hold']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the frame is read again just before the press and the release: Target.getTargetInfo right before each', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox') });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
  const i = f.sent.findIndex((s) => s.params?.type === 'mousePressed'), j = f.sent.findIndex((s) => s.params?.type === 'mouseReleased');
  const before = (k: number) => f.sent.slice(0, k).filter((s) => s.method !== 'DOM.getNodeForLocation' && s.method !== 'Page.getLayoutMetrics').at(-1)!.method;
  expect([before(i), before(j)]).toEqual(['Target.getTargetInfo', 'Target.getTargetInfo']);
});

test('the key watch counts only trusted keys: keys the page makes up do not call a try off', () => {
  const src = readFileSync(join(import.meta.dir, 'captcha-solver.cjs'), 'utf8');
  expect(src).toMatch(/__ptOn = \(e\) => \{ if \(e\.isTrusted\) window\.__ptKey = true; \}/);
});

test('a frame attached before its first navigation (no URL yet) is followed until it is the challenge', async () => {
  const f = fake({ state: (clicks) => (clicks ? 'success' : 'checkbox'), url: (t) => (t < 2500 ? '' : CHALLENGE) });
  expect(await f.run()).toEqual({ clicks: 1, why: 'passed' });
});

test('a widget that passes on its own is never clicked', async () => {
  const f = fake({ state: (_, t) => (t < 5000 ? 'verifying' : 'success') });
  expect(await f.run()).toEqual({ clicks: 0, why: 'passed' });
  expect(f.input()).toEqual([]);
});

test('any other frame: no DOM read and no input', async () => {
  const f = fake({ state: () => 'checkbox', url: () => 'https://ads.example/frame.html' });
  expect(await f.run()).toEqual({ clicks: 0, why: 'not a challenge frame' });
  expect(f.sent.filter((s) => /^(DOM|Input)\./.test(s.method))).toEqual([]);
});

test('a frame inside another site\'s frame (attached through a frame\'s session, not a page\'s) is left alone', async () => {
  const f = fake({ state: () => 'checkbox', pageIsFrame: true });
  expect(await f.run()).toEqual({ clicks: 0, why: 'not in a page' });
  expect(f.input()).toEqual([]);
});

test('a widget that keeps asking: three clicks, eight seconds apart at least, then it gives up', async () => {
  const f = fake({ state: () => 'checkbox' });
  expect(await f.run()).toEqual({ clicks: 3, why: 'gave up' });
  const presses = f.input().filter((e) => e.params.type === 'mousePressed').map((e) => e.t);
  expect(presses.length).toBe(3);
  for (let i = 1; i < presses.length; i++) expect(presses[i] - presses[i - 1]).toBeGreaterThanOrEqual(8000);
});

test('path: ends on the target, bows away from the straight line, and takes a Fitts-like time', () => {
  for (let s = 1; s <= 20; s++) {
    let x = s; const rnd = () => ((x = (x * 16807) % 2147483647) / 2147483647);
    const p = path({ x: 900, y: 600 }, { x: 70, y: 280 }, 24, rnd);
    expect(p.at(-1)).toMatchObject({ x: 70, y: 280 });
    const ms = p.reduce((a: number, b: { dt: number }) => a + b.dt, 0);
    expect(ms).toBeGreaterThan(300); expect(ms).toBeLessThan(1300);
    expect(p.length).toBeGreaterThanOrEqual(10);
  }
});

test('readWidget: the checkbox through the closed shadow root, and only the visible text', () => {
  expect(readWidget(widgetDoc('checkbox'))).toMatchObject({ checkbox: { backendNodeId: 77 }, text: 'Verify you are human' });
  expect(readWidget(widgetDoc('success'))).toEqual({ checkbox: null, text: 'Success!' });
});

test('the solver is not in the template (the create writes it), and the proxy loads it from where the create writes it', () => {
  for (const b of [BROWSER_TEMPLATE_BUILD, HEADFUL_TEMPLATE_BUILD]) expect(Object.keys(guestFiles(b.entrypoint))).not.toContain('captcha-solver.cjs');
  expect(readFileSync(join(import.meta.dir, 'cdp-proxy.cjs'), 'utf8')).toContain(`'${CAPTCHA_SOLVER_FILE}'`);
});

// The create proves the solver runs (service.ts installSolver): the proxy finds the file the create wrote within a
// second, loads it and logs the line the create waits for; a file that does not load is logged as such, never as loaded.
test('the CDP proxy loads the solver once the create writes it, and logs the line the create waits for only when it loaded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-solver-proxy-'));
  try {
    for (const [src, want, never] of [[readFileSync(join(import.meta.dir, 'captcha-solver.cjs'), 'utf8'), CAPTCHA_SOLVER_LOADED, 'does not load'], ['module.exports = {', 'the CAPTCHA solver does not load', CAPTCHA_SOLVER_LOADED]]) {
      const file = join(dir, `solver-${never.length}.cjs`);
      const p = Bun.spawn(['node', join(import.meta.dir, 'cdp-proxy.cjs')], {
        env: { ...process.env, PT_PROXY_PORT: String(30600 + Math.floor(Math.random() * 500)) /* below the ephemeral range (#3934) */, PT_CHROMIUM_PORT: '1', PT_PROXY_HOST: '127.0.0.1',
          PT_CAPTCHA_SOLVER_FILE: file, PT_CAPTCHA_STATE: join(dir, 'clicks.json'), PT_BROWSER_FP: '', PT_BROWSER_FP_FILE: join(dir, 'no-fp') },
        stdout: 'pipe', stderr: 'ignore',
      });
      let out = '';
      (async () => { for await (const c of p.stdout) out += new TextDecoder().decode(c); })();
      await Bun.sleep(1500);
      expect(out).not.toContain('CAPTCHA solver');
      writeFileSync(file, src);
      for (let i = 0; i < 30 && !out.includes(want); i++) await Bun.sleep(100);
      p.kill(9);
      expect(out).toContain(want);
      expect(out).not.toContain(never);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the create\'s proof waits for the loaded line and the proxy\'s attached session, and sends the proxy no signal', () => {
  const cmd = captchaSolverInstallCmd(10)[2];
  expect(cmd).toContain(`grep -aq '${CAPTCHA_SOLVER_LOADED}'`);
  expect(cmd).toContain("grep -aq 'injector attached'");
  expect(cmd).not.toContain('kill');
  expect(cmd).toContain('[ $i -gt 100 ] && exit 4');
});
