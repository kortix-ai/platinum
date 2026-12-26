// The requests an app sent traces of: what is asked for, and the list under every answer it can get (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { Chart } from '../app/dashboard/_apps/chart';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import { Request } from '../app/dashboard/_apps/trace-drawer';
import { Sheet } from '../components/base/sheet';
import type { LogFilter, Span } from '../lib/appObserve';
import type { App } from '../lib/apps';
import { ANY_TRACE, fmtTook, stepRows, trace, tracePage, tracesPath, traceTitle, whereItWent, wholeTrace, withMoreTraces } from '../lib/appTraces';
import { held, mount, type Page } from './apps-rig';

const NOW = Date.now(), iso = (t: number) => new Date(t).toISOString();
const VM = 'sbx_01KDEVAAAAAAAAAAAAAAAAAAA1';
const APP: App = {
  id: 'app_1', slug: 'shop', state: 'running', health: 'healthy', port: 80, source: { kind: 'image', image: 'nginx:1.27' }, createdAt: iso(NOW - 40 * 86_400_000),
  currentDeploymentId: 'dpl_2', deployments: [{ id: 'dpl_2', seq: 2, status: 'live' }], vms: [{ id: VM, state: 'running' }],
};
const req = (n: number, more: any = {}) => ({ id: `t${n}`, t: iso(NOW - 600_000 - n * 1000), name: `GET /r${n}`, route: `GET /r${n}`, status: 200, ms: 100 * n, error: false, spans: 3, vm: VM, release: 2, partial: false, ...more });
const page = (traces: any[], more: any = {}) => ({ traces, older: null, kept_since: iso(NOW - 7 * 86_400_000), capped: null, routes: ['GET /r1', 'GET /r2'], ...more });
const refused = (status: number, code = '') => Object.assign(new Error(code), { status, body: { code, error: code } });
const q = (p: string) => Object.fromEntries(new URL(p, 'http://x').searchParams);

function Saved({ children }: { children: ReactNode }) { return <AppsProvider value={{ ...useApps(), telemetry: true }}>{children}</AppsProvider>; }
async function open(traces: (q: Record<string, string>, signal?: AbortSignal) => any, run: (p: Page & { asked: Array<Record<string, string>>; slow: Array<Record<string, string>>; rows: () => string[]; list: () => any; pick: (label: string, value: string) => Promise<void> }) => Promise<void>, app = APP, tab: 'observability' | 'logs' = 'observability', chart: { slow?: any[]; visits?: any } = {}) {
  const asked: Array<Record<string, string>> = [], slow: typeof asked = [];
  const get = async (path: string, o?: { signal?: AbortSignal }) => {
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1') return app;
    if (u.pathname.endsWith('/traces') && u.searchParams.get('limit') === '50') { slow.push(q(path)); return page(chart.slow ?? []); }   // for the chart, not the list
    if (u.pathname.endsWith('/requests') && chart.visits) return chart.visits;
    if (u.pathname === '/v1/apps/app_1/traces') { asked.push(q(path)); return traces(q(path), o?.signal); }
    return u.pathname.endsWith('/logs/search') ? { lines: [], older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: null } : [];
  };
  await mount({ get }, <Saved><AppPage route={{ page: 'app', id: 'app_1', tab }} /></Saved>, async (p) => {
    const list = () => p.node.querySelector('.tr');
    await run({
      ...p, asked, slow, list, rows: () => [...p.node.querySelectorAll('.tr-row')].map((r: any) => [...r.children].slice(1, 4).map((c: any) => c.textContent).join('|')),
      pick: async (label, value) => {
        const s = p.node.querySelector(`select[aria-label="${label}"]`);
        assert.ok(s, `no select ${label}`);
        await act(async () => { s.value = value; s.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
      },
    });
  });
}

test('a list says the time, the least duration, errors, the route and the order; a cursor holds the time itself', () => {
  assert.deepEqual(q(tracesPath('app_1', ANY_TRACE, { span: null, range: '6h', now: NOW })), { since: iso(NOW - 21_600_000), sort: 'slow', limit: '10' });
  assert.deepEqual(q(tracesPath('app_1', { show: 'errors', route: '/a b', sort: 'new', vm: VM }, { span: [NOW - 5, NOW], range: '1h', now: NOW })), { since: iso(NOW - 5), until: iso(NOW), errors: 'true', route: '/a b', vm: VM, sort: 'new', limit: '10' });
  assert.deepEqual(q(tracesPath('app_1', { ...ANY_TRACE, show: 'slow' }, { cursor: 'c/1' })), { cursor: 'c/1', min_ms: '1000', sort: 'slow', limit: '25' });
});

test('what a request is called and how long it took', () => {
  assert.deepEqual([traceTitle('GET /a/:id', 'GET /a/:id'), traceTitle('GET', 'GET /a'), traceTitle('checkout', 'GET /a'), traceTitle(null, 'GET /a'), traceTitle(null, null)], ['GET /a/:id', 'GET /a', 'checkout', 'GET /a', '']);
  assert.deepEqual([0, 0.42, 9.96, 38.4, 999.6, 2314, 12_340, 60_000, 185_000].map(fmtTook), ['0 ms', '0.4 ms', '10 ms', '38 ms', '1.00 s', '2.31 s', '12.3 s', '1 min', '3 min 5 s']);
});

test('two requests in one trace are two rows, and an answer that is not about traces is none', () => {
  const p = tracePage(page([req(1, { t: '2026-12-27T08:05:00.123456Z' }), req(1, { t: '2026-12-27T08:05:00.123457Z' }), req(2, { status: null, route: null })], { older: 'c' }))!;
  assert.equal(new Set(p.traces.map((t) => t.key)).size, 3); assert.equal(p.traces[2].status, null);
  const both = withMoreTraces(p, tracePage(page([req(2), req(3)])));
  assert.deepEqual([both.traces.map((t) => t.id), both.older], [['t1', 't1', 't2', 't3'], null]);
  assert.deepEqual([tracePage([]), tracePage(null), tracePage({ error: 'x' })], [null, null, null]);
});

test('the slowest come first, with what failed and how long each took', async () => {
  await open(() => page([req(23), req(2, { status: 503, error: true }), req(1, { status: null, error: true })]), async ({ rows, asked, node }) => {
    assert.deepEqual(rows(), ['GET /r23|200|2.30 s', 'GET /r2|503|200 ms', 'GET /r1|Failed|100 ms']);
    assert.equal(asked[0].sort, 'slow');
    assert.equal(node.querySelectorAll('.tr-status[data-bad]').length, 2); assert.equal(node.querySelectorAll('[data-slow]').length, 1);
  });
});

test('a filter asks again, and a late answer to the one before is not shown', async () => {
  const first = held();
  await open((p) => (p.errors ? page([req(9)]) : p.route ? first.promise : page([req(1)])), async ({ rows, pick, node, asked }) => {
    await pick('Route', 'GET /r2');
    await act(async () => node.querySelector('input[name="traces-show"][value="errors"]').click());
    assert.deepEqual(asked.at(-1)!.route, 'GET /r2'); assert.deepEqual(rows(), ['GET /r9|200|900 ms']);
    await first.answer(page([req(4)]));
    assert.deepEqual(rows(), ['GET /r9|200|900 ms']);
    await pick('Sort requests', 'new'); assert.equal(asked.at(-1)!.sort, 'new');
  });
});

test('the VM picked for the page is theirs too, and the view of the logs alone asks for none', async () => {
  await open(() => page([req(1)]), async ({ asked, pick, press }) => {
    await pick('VM', VM); assert.equal(asked.at(-1)!.vm, VM);
    await press(/Show every VM/); assert.equal(asked.at(-1)!.vm, undefined);
  }, { ...APP, vms: [...APP.vms!, { id: `${VM}2`, state: 'running' }] } as App);
  await open(() => page([req(1)]), async ({ asked, slow, list }) => assert.deepEqual([list(), asked.length, slow.length], [null, 0, 0]), APP, 'logs');
});

test('slow requests are dots on the latency chart; one the axis does not reach says so', async () => {
  const visits = { from: iso(NOW - 3_600_000), to: iso(NOW), step_s: 60, total: {}, releases: [], points: [{ t: iso(NOW - 600_000), requests: 9, p50_ms: 40, p95_ms: 900, p99_ms: 1900 }] };
  await open(() => page([req(1)]), async ({ node, slow, pick }) => {
    const dots = [...node.querySelectorAll('.ap-spot')];
    assert.deepEqual(dots.map((d: any) => [d.getAttribute('aria-label').replace(/ at .*/, ''), d.hasAttribute('data-over')]), [['GET /r12, 1.20 s', false], ['GET /r31, 3.10 s', true]], 'the slowest on top, none from outside the chart');
    assert.equal(node.querySelectorAll('.ap-chart')[0].contains(dots[0]), true); assert.match(node.querySelector('.ap-chart figcaption').textContent, /Slow requests/); assert.equal(dots[0].tabIndex, -1);
    assert.deepEqual([slow.length, slow[0].min_ms, slow[0].sort], [1, '1000', 'slow']);
    await pick('VM', VM); assert.equal(slow.at(-1)!.vm, VM);
  }, { ...APP, vms: [...APP.vms!, { id: `${VM}2`, state: 'running' }] } as App, 'observability', { visits, slow: [req(31), req(12), req(40, { t: iso(NOW - 7_200_000) })] });
  await open(() => page([req(1)]), async ({ node }) => assert.doesNotMatch(node.querySelector('.ap-chart').textContent, /Slow requests/), APP, 'observability', { visits });
});

test('a dot opens what it stands for, and is no part of picking a time', async () => {
  const opened: string[] = [], picked: Span[] = [];
  const dots = { label: 'Slow', all: [{ key: 'a', t: 5, v: 1, label: 'one', onOpen: () => opened.push('a') }] };
  await mount({}, <Chart label="Latency" over="now" points={[{ t: 1 }]} from={0} to={10} max={2} series={[{ value: () => 1 }]} fmt={String} at={null} onAt={() => {}} onPick={(s) => picked.push(s)} dots={dots} />, async ({ node }) => {
    const dot = node.querySelector('.ap-spot');
    assert.equal(node.querySelector('.ap-plot').contains(dot), false);
    await act(async () => dot.click()); assert.deepEqual([opened, picked], [['a'], []]);
  });
});

test('nothing matches a filter: it can be cleared', async () => {
  await open((p) => page(p.route ? [] : [req(1)]), async ({ rows, pick, list, press }) => {
    await pick('Route', 'GET /r2'); assert.match(list().textContent, /No requests match/);
    await press(/^Clear filters$/); assert.equal(rows().length, 1);
  });
});

test('a trace whose first step has not arrived is partial, and is asked for again until it has', async () => {
  let whole = false;
  await open(() => page([whole ? req(5, { t: iso(NOW) }) : req(5, { t: iso(NOW), partial: true, name: null, route: null, status: null, ms: null })]), async ({ rows, polls, settle, asked }) => {
    assert.deepEqual(rows(), ['Unknown request|Partial|']);
    whole = true; const n = asked.length;
    await act(async () => polls.splice(0).forEach((f) => f())); await settle();
    assert.equal(asked.length, n + 1); assert.deepEqual(rows(), ['GET /r5|200|500 ms']);
  });
});

test('the slowest are without the partial ones, so where there are only those they are shown', async () => {
  const half = req(5, { partial: true, name: null, route: null, status: null, ms: null });
  await open((p) => page(p.sort === 'new' ? [half] : []), async ({ rows }) => assert.deepEqual(rows(), ['Unknown request|Partial|']));
});

test('more go on under the rest, and a failure keeps them', async () => {
  let fails = true;
  await open((p) => { if (!p.cursor) return page([req(3)], { older: 'c1' }); if (fails) throw refused(500, 'broken'); return page([req(3), req(2)]); }, async ({ rows, press, toasts, node }) => {
    await press(/^Show more$/); assert.match(toasts[0], /Could not show more requests: broken/); assert.equal(rows().length, 1);
    fails = false;
    await press(/^Show more$/); assert.deepEqual(rows(), ['GET /r3|200|300 ms', 'GET /r2|200|200 ms']); assert.equal(node.querySelector('.tr-more'), null);
  });
});

test('an app that never sent a trace is told how to; one that did is told where they are', async () => {
  await open(() => page([], { routes: [] }), async ({ list, asked }) => {
    assert.match(list().textContent, /Add OpenTelemetry and deploy to see each request, step by step\./); assert.deepEqual(asked.map((a) => [a.sort, a.limit]), [['slow', '10'], ['new', '10'], ['new', '1']]);
  });
  await open((p) => page(p.limit === '1' || Date.parse(p.since) < NOW - 86_400_000 ? [req(1)] : []), async ({ list, press, rows }) => {
    assert.match(list().textContent, /No requests in this time/); assert.doesNotMatch(list().textContent, /OpenTelemetry/);
    await press(/^Show everything kept$/); assert.equal(rows().length, 1);
  });
});

test('some were left out, or fewer days are kept than asked for: both are said', async () => {
  await open(() => page([req(1)], { capped: { since: iso(NOW - 60_000), until: null }, kept_since: iso(NOW - 120_000) }), async ({ list }) => {
    assert.match(list().querySelector('.tr-note').textContent, /Only some requests are kept since .*Kept since /);
  });
});

test('no traces to speak of: a control plane without them, one that does not know the route, and an app of files', async () => {
  await open(() => [], async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => { throw refused(404, 'not_found'); }, async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => page([req(1)]), async ({ list, asked }) => { assert.equal(list(), null); assert.equal(asked.length, 0); }, { ...APP, vms: [], source: { kind: 'static' } } as any);
});

test('too many searches at once is waited out, and said only when it goes on', async () => {
  const full = () => { throw Object.assign(refused(429, 'rate_limited'), { retryAfter: 0.001 }); };
  let n = 0;
  await open(() => (++n < 3 ? full() : page([req(1)])), async ({ settle, rows }) => { await settle(); await settle(); assert.equal(n, 3); assert.equal(rows().length, 1); });
  await open(() => { if (++n > 6) return new Promise(() => {}); return full(); }, async ({ settle, list }) => { await settle(); await settle(); assert.match(list().textContent, /Too many searches at once/); });
});

test('a failure says so and can be tried again, and never hides the logs', async () => {
  let fails = true;
  await open(() => { if (fails) throw refused(500, 'broken'); return page([req(1)]); }, async ({ list, press, rows, node }) => {
    assert.match(list().textContent, /The requests could not be loaded: broken/); assert.ok(node.querySelector('.ob'));
    fails = false; await press(/^Try again$/); assert.equal(rows().length, 1); assert.doesNotMatch(list().textContent, /could not/);
  });
});

/* ── one request ──────────────────────────────────────────────────────────── */

const T0 = NOW - 700_000;
const span = (id: string, parent: string | null, at: number, ms: number, more: any = {}) => ({ id, parent, name: id, kind: 'internal', start_ms: T0 + at, ms, error: false, message: null, attributes: {}, events: [], entry: !parent, vm: VM, release: 2, ...more });
const whole = (spans: any[], more: any = {}) => wholeTrace({ id: 't1', partial: false, truncated: false, spans, ...more })!;
const drawn = (t: ReturnType<typeof whole>, open: string[] = []) => stepRows(t.spans, new Set(open)).map((r) => `${' '.repeat(r.depth)}${r.step.name}${r.again ? ` ×${r.again.length}` : ''}`);
const query = (n: number, at: number, ms: number) => span(`q${n}`, 'root', at, ms, { name: 'SELECT', attributes: { 'db.query.text': `SELECT * FROM m WHERE id = ${n}` } });

test('steps are under the one that began them, by time; one whose parent is missing, or is its own, still shows', () => {
  const t = whole([span('late', 'root', 50, 10), span('root', null, 0, 100), span('early', 'root', 5, 40), span('inner', 'early', 6, 10), span('orphan', 'gone', 20, 5), span('x', 'y', 60, 1), span('y', 'x', 61, 1), span('self', 'self', 70, 1)]);
  assert.deepEqual(drawn(t), ['root', ' early', '  inner', ' late', 'orphan', 'self', 'x', ' y']);
  assert.deepEqual([t.t, t.ms, t.spans[0].from], [T0, 100, 0]);
  assert.equal(whole([span('child', 'root', 5, 200), span('root', null, 0, 100)]).ms, 205, 'a step can outlast its request');
  assert.equal(wholeTrace({ spans: [] }), null);
});

test('a step that ran again and again is one row until it is opened, whatever the numbers in it', () => {
  const t = whole([span('root', null, 0, 100), ...[1, 2, 3, 4].map((n) => query(n, n * 10, 8)), span('q9', 'root', 60, 3, { name: 'SELECT', attributes: { 'db.query.text': 'SELECT * FROM other' } }), span('in', 'q2', 21, 1)]);
  assert.deepEqual(drawn(t), ['root', ' SELECT ×4', ' SELECT']);
  assert.deepEqual(drawn(t, ['q1×']), ['root', ' SELECT ×4', '  SELECT', '  SELECT', '   in', '  SELECT', '  SELECT', ' SELECT']);
});

test('what to look at first: what failed, what ran again and again, where most of the time went, or nothing', () => {
  const says = (...a: Parameters<typeof whole>) => { const w = whereItWent(whole(...a)); return w && `${w.name} ${w.says}`.trim(); };
  const bad = { error: true };
  assert.equal(says([span('root', null, 0, 100, bad), span('load', 'root', 1, 90, bad), span('pool', 'load', 2, 80, { ...bad, message: 'no connection free' })]), 'pool failed: no connection free');
  assert.equal(says([span('root', null, 0, 100, { ...bad, events: [{ at_ms: T0 + 1, name: 'exception', attributes: { 'exception.message': 'boom' } }] })]), 'It failed: boom');
  const five = [1, 2, 3, 4, 5].map((n) => query(n, n * 10, 9));
  assert.equal(says([span('root', null, 0, 100), ...five]), 'SELECT ran 5 times, one after another: 45 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), ...five.map((s, i) => ({ ...s, start_ms: T0 + 10 + i, ms: 60 }))]), 'SELECT ran 5 times: 64 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), span('render', 'root', 10, 80)]), 'render took 80 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), span('render', 'root', 10, 30)]), null);
  assert.equal(says([span('a', 'root', 0, 100), span('b', 'a', 10, 30)], { partial: true }), null, 'half a request says nothing about where its time went');
});

const FAILED = [span('GET /r1', null, 0, 100, { error: true, entry: true }), span('pool.acquire', 'GET /r1', 2, 80, { error: true, message: 'no connection free', attributes: { size: 20 }, events: [{ at_ms: T0 + 82, name: 'exception', attributes: { 'exception.type': 'PoolTimeout' } }] })];
const LINE = { id: 'l1', t: iso(NOW - 600_000), level: 'error', source: 'app', text: 'pool is full', cut: 0, vm: VM, release: 2, trace: 't1' };
/** What the drawer holds for a row of the list. `asked` has the searches for its lines. */
async function look(row: any, read: () => any, run: (p: Page & { asked: URLSearchParams[]; left: Array<[Partial<LogFilter>, Span]> }) => Promise<void>, lines: any[] = []) {
  const asked: URLSearchParams[] = [], left: Array<[Partial<LogFilter>, Span]> = [];
  const get = async (path: string) => {
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1/traces/t1') return read();
    asked.push(u.searchParams); return { lines, older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: null };
  };
  await mount({ get }, <Sheet open><Request app={APP} t={trace(row)} onLogs={(...a) => left.push(a)} /></Sheet>, async (p) => { await p.settle(); await run({ ...p, asked, left }); });
}

test('a request is shown step by step, with its own lines, and goes on in the page\'s log', async () => {
  await look(req(1, { status: 503, error: true }), () => ({ id: 't1', partial: false, truncated: false, spans: FAILED }), async ({ text, press, asked, left }) => {
    assert.match(text(), /503/); assert.match(text(), /pool\.acquire failed: no connection free/); assert.match(text(), /2 steps/); assert.match(text(), /pool is full/); assert.doesNotMatch(text(), /exception\.type/);
    await press(/^pool\.acquire/); assert.match(text(), /size20/); assert.match(text(), /exception\.typePoolTimeout/);
    assert.equal(asked[0].get('trace'), 't1');
    await press(/^Open in Logs$/); await press(/^Everything around it$/);
    assert.deepEqual(left.map(([f]) => f), [{ trace: 't1' }, { vm: VM }]);
    const began = NOW - 601_000;
    for (const [, [from, to]] of left) assert.ok(from < began && to > began, 'the time around the request');
  }, [LINE]);
});

test('a partial request says so and is asked for again; one with too many steps says that', async () => {
  let done = false;
  await look(req(1, { t: iso(NOW), partial: true, name: null, route: null, status: null, ms: null }), () => ({ id: 't1', partial: !done, truncated: done, spans: done ? FAILED : FAILED.slice(1) }), async ({ text, polls, settle }) => {
    assert.match(text(), /Its first step has not arrived\. These are the steps so far\./); assert.match(text(), /Partial/); assert.match(text(), /No line carries this trace/);
    done = true; await act(async () => polls.at(-1)!()); await settle();
    assert.doesNotMatch(text(), /has not arrived/); assert.match(text(), /It has more steps than are shown: the first 2 are here/); assert.match(text(), /100 ms/);
  });
});

test('a request that is gone, and one that can be read again', async () => {
  await look(req(1), () => { throw refused(404, 'trace_not_found'); }, async ({ text }) => assert.match(text(), /no longer kept/));
  let fails = true;
  await look(req(1), () => { if (fails) throw refused(500, 'broken'); return { id: 't1', spans: FAILED }; }, async ({ text, press, settle }) => {
    assert.match(text(), /could not be loaded: broken/);
    fails = false; await press(/^Try again$/); await settle(); assert.match(text(), /2 steps/);
  });
});
