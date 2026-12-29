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
import { ANY_TRACE, arrived, entryOf, fmtTook, stepRows, trace, tracePage, tracesPath, traceTitle, whereItWent, wholeTrace, withMoreTraces } from '../lib/appTraces';
import { held, mount, type Page } from './apps-rig';

const NOW = Date.now(), iso = (t: number) => new Date(t).toISOString();
const VM = 'sbx_01KDEVAAAAAAAAAAAAAAAAAAA1';
const APP: App = {
  id: 'app_1', slug: 'shop', state: 'running', health: 'healthy', port: 80, source: { kind: 'image', image: 'nginx:1.27' }, createdAt: iso(NOW - 40 * 86_400_000),
  currentDeploymentId: 'dpl_2', deployments: [{ id: 'dpl_2', seq: 2, status: 'live' }], vms: [{ id: VM, state: 'running' }],
};
const req = (n: number, more: any = {}) => ({ id: `t${n}`, span: `s${n}`, t: iso(NOW - 600_000 - n * 1000), name: `GET /r${n}`, route: `GET /r${n}`, status: 200, ms: 100 * n, error: false, spans: 3, vm: VM, release: 2, partial: false, ...more });
const page = (traces: any[], more: any = {}) => ({ traces, older: null, kept_since: iso(NOW - 7 * 86_400_000), capped: [], routes: ['GET /r1', 'GET /r2'], sends: true, ...more });
const refused = (status: number, code = '') => Object.assign(new Error(code), { status, body: { code, error: code } });
const q = (p: string) => Object.fromEntries(new URL(p, 'http://x').searchParams);

function Saved({ children }: { children: ReactNode }) { return <AppsProvider value={{ ...useApps(), telemetry: true }}>{children}</AppsProvider>; }
async function open(traces: (q: Record<string, string>, signal?: AbortSignal) => any, run: (p: Page & { asked: Array<Record<string, string>>; rows: () => string[]; list: () => any; pick: (label: string, value: string) => Promise<void> }) => Promise<void>, app = APP, tab: 'observability' | 'logs' = 'observability', visits?: any) {
  const asked: Array<Record<string, string>> = [];
  const get = async (path: string, o?: { signal?: AbortSignal }) => {
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1') return app;
    if (u.pathname.endsWith('/requests') && visits) return visits;
    if (u.pathname === '/v1/apps/app_1/traces') { asked.push(q(path)); return traces(q(path), o?.signal); }
    return u.pathname.endsWith('/logs/search') ? { lines: [], older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: [] } : [];
  };
  await mount({ get }, <Saved><AppPage route={{ page: 'app', id: 'app_1', tab }} /></Saved>, async (p) => {
    const list = () => p.node.querySelector('.tr');
    await run({
      ...p, asked, list, rows: () => [...p.node.querySelectorAll('.tr-row')].map((r: any) => [...r.children].slice(1, 4).map((c: any) => c.textContent).join('|')),
      pick: async (label, value) => {
        const s = p.node.querySelector(`select[aria-label="${label}"]`);
        assert.ok(s, `no select ${label}`);
        await act(async () => { s.value = value; s.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
      },
    });
  });
}

test('a list says the time, the least duration, errors, the route and the order; a cursor holds the time itself', () => {
  assert.deepEqual(q(tracesPath('app_1', ANY_TRACE, { span: null, range: '6h', now: NOW })), { since: iso(NOW - 21_600_000), sort: 'slow', limit: '50' });
  assert.deepEqual(q(tracesPath('app_1', { show: 'errors', route: '/a b', sort: 'new', vm: VM }, { span: [NOW - 5, NOW], range: '1h', now: NOW })), { since: iso(NOW - 5), until: iso(NOW), errors: 'true', route: '/a b', vm: VM, sort: 'new', limit: '50' });
  assert.deepEqual(q(tracesPath('app_1', { ...ANY_TRACE, show: 'slow' }, { cursor: 'c/1' })), { cursor: 'c/1', min_ms: '1000', sort: 'slow', limit: '50' });
});

test('what a request is called and how long it took', () => {
  assert.deepEqual([traceTitle('GET /a/:id', 'GET /a/:id'), traceTitle('GET', 'GET /a'), traceTitle('checkout', 'GET /a'), traceTitle(null, 'GET /a'), traceTitle(null, null)], ['GET /a/:id', 'GET /a', 'checkout', 'GET /a', '']);
  assert.deepEqual([0, 0.42, 9.96, 38.4, 999.6, 2314, 12_340, 60_000, 185_000].map(fmtTook), ['0 ms', '0.4 ms', '10 ms', '38 ms', '1.00 s', '2.31 s', '12.3 s', '1 min', '3 min 5 s']);
});

test('two requests in one trace are two rows, though they began in the same microsecond, and an answer that is not about traces is none', () => {
  const p = tracePage(page([req(1), req(1, { span: 's9' }), req(2, { status: null, route: null })], { older: 'c' }))!;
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

test('requests of another VM, time, route or order are gone at once; the same question asked again keeps them', async () => {
  let wait = held(), hold = false;
  await open(() => (hold ? wait.promise : page([req(1), req(2)], { older: 'c1' })), async ({ node, rows, pick, press, list }) => {
    const busy = () => [rows().length, list().querySelector('.ap-rows')?.getAttribute('aria-busy')], came = async (n: number) => { await wait.answer(page([req(n)], { older: 'c1' })); assert.deepEqual(rows().map((r) => r.split('|')[0]), [`GET /r${n}`]); wait = held(); };
    hold = true;
    await press(/^Refresh the requests$/); assert.deepEqual(busy(), [2, 'true']); await came(3);
    for (const [n, other] of [
      [4, () => pick('VM', VM)], [5, () => act(async () => node.querySelector('input[name="observe-range"][value="6h"]').click())], [6, () => pick('Route', 'GET /r2')], [7, () => pick('Sort requests', 'new')],
    ] as [number, () => Promise<void>][]) {
      const tools = list().querySelector('.tr-tools');
      await other(); assert.deepEqual([n, ...busy()], [n, 0, 'true']); assert.equal(list().querySelector('.tr-tools'), tools, 'what was used to ask is still there'); assert.doesNotMatch(list().textContent, /No requests|Show more/);
      await came(n);
    }
    // One that cannot be answered leaves nothing of the one before.
    await pick('Route', ''); await wait.fail(refused(500, 'broken'));
    assert.deepEqual([rows(), list().querySelector('.ap-rows')], [[], null]); assert.match(list().textContent, /could not be loaded: broken/);
  }, { ...APP, vms: [...APP.vms!, { id: `${VM}2`, state: 'running' }] } as App);
});

test('the VM picked for the page is theirs too, and the view of the logs alone asks for none', async () => {
  await open(() => page([req(1)]), async ({ asked, pick, press }) => {
    await pick('VM', VM); assert.equal(asked.at(-1)!.vm, VM);
    await press(/Show every VM/); assert.equal(asked.at(-1)!.vm, undefined);
  }, { ...APP, vms: [...APP.vms!, { id: `${VM}2`, state: 'running' }] } as App);
  await open(() => page([req(1)]), async ({ asked, list }) => assert.deepEqual([list(), asked.length], [null, 0]), APP, 'logs');
});

const VISITS = { from: iso(NOW - 3_600_000), to: iso(NOW), step_s: 60, total: {}, releases: [], points: [{ t: iso(NOW - 600_000), requests: 9, p50_ms: 40, p95_ms: 900, p99_ms: 1900 }] };
const TWO = { ...APP, vms: [...APP.vms!, { id: `${VM}2`, state: 'running' }] } as App;

test('the slowest requests are read once, for the list and for the dots on the latency chart', async () => {
  const other = held();
  await open((p) => (p.vm ? other.promise : page([req(40, { t: iso(NOW - 7_200_000) }), req(31), req(12), req(1)])), async ({ node, asked, pick, rows, settle, polls }) => {
    const dots = () => [...node.querySelectorAll('.ap-spot')] as any[];
    assert.deepEqual(dots().map((d) => [d.getAttribute('aria-label').split(', ').slice(0, 2).join(' '), d.hasAttribute('data-over')]), [['1.20 s GET /r12', false], ['3.10 s GET /r31', true]], 'the slowest on top, none from outside the chart, none that was quick; one the axis does not reach says so');
    assert.equal(node.querySelectorAll('.ap-chart')[0].contains(dots()[0]), true); assert.match(node.querySelector('.ap-chart figcaption').textContent, /Slow requests/);
    assert.deepEqual([asked.length, asked[0].min_ms, asked[0].sort, asked[0].limit, rows().length], [1, undefined, 'slow', '50', 4]);
    await act(async () => polls.splice(0).forEach((f) => f())); await settle(); assert.equal(asked.length, 2, 'and read again, for both');
    const read = node.querySelector('.ap-chart-t'); assert.equal(read.hasAttribute('data-rest'), true);
    await act(async () => dots()[0].focus()); assert.match(read.textContent, /1\.20 s, GET \/r12/); assert.equal(read.hasAttribute('data-rest'), false, 'under the chart, as a time is');
    // Another VM: its dots are not known yet, and the old ones are not its own. The list has none either, and says that it is asking.
    await pick('VM', VM); assert.deepEqual([dots().length, rows().length, node.querySelector('.tr .ap-rows').getAttribute('aria-busy'), asked.at(-1)!.vm], [0, 0, 'true', VM]);
    await other.answer(page([req(12)])); assert.deepEqual([dots().length, rows().length], [1, 1]);
  }, TWO, 'observability', VISITS);
  await open(() => page([req(1)]), async ({ node }) => assert.doesNotMatch(node.querySelector('.ap-chart').textContent, /Slow requests/), APP, 'observability', VISITS);
});

test('the charts, what the VMs used, the requests and the logs are read two at a time, and all of them are read', async () => {
  const under: Array<{ what: string; end: () => void }> = [], answers: Record<string, any> = {
    requests: VISITS, traces: page([req(31), req(1)]), summary: { step_s: 60, buckets: [], vms: [] }, search: { lines: [], older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: [] },
    metrics: { points: [2, 1].map((n) => ({ t: iso(NOW - n * 60_000), cpu_pct: 20, mem_mb: 100 })), step_s: 60, mem_limit_mb: 512 },
  };
  const get = async (path: string) => {
    const what = new URL(path, 'http://x').pathname.split('/').pop()!;
    if (what === 'app_1') return APP;
    if (!answers[what]) return [];
    await new Promise<void>((end) => under.push({ what, end })); return answers[what];
  };
  await mount({ get }, <Saved><AppPage route={{ page: 'app', id: 'app_1', tab: 'observability' }} /></Saved>, async ({ node, polls, settle }) => {
    // Each round ends the read that began first, so that a third would be seen.
    const all = async () => { const done: string[] = []; for (await settle(); under.length; await settle()) { assert.ok(under.length <= 2, under.map((r) => r.what).join()); const r = under.shift()!; done.push(r.what); await act(async () => r.end()); } return [...new Set(done)].sort(); };
    assert.deepEqual(await all(), Object.keys(answers).sort());
    assert.deepEqual([node.querySelectorAll('.ap-spot').length, node.querySelectorAll('.ob-usage .ap-chart').length, node.querySelectorAll('.tr-row').length], [1, 2, 2]);
    await act(async () => polls.splice(0).forEach((f) => f())); assert.deepEqual((await all()).filter((w) => /traces|metrics|requests/.test(w)), ['metrics', 'requests', 'traces'], 'and when all are read again');
  });
});

test('more under the list are no more dots', async () => {
  await open((p) => page(Array.from({ length: 50 }, (_, i) => req((p.cursor ? 100 : 200) - i, { ms: 5000 })), { older: p.cursor ? null : 'c1' }), async ({ node, press, rows }) => {
    for (let i = 0; i < 2; i++) await press(/^Show more$/);
    assert.deepEqual([rows().length, node.querySelectorAll('.ap-spot').length], [60, 50]);
  }, APP, 'observability', VISITS);
});

test('the dots go on being read under someone who goes on in the list, which stays as it is, behind a filter too', async () => {
  let n = 0, under = 0, most = 0;
  const first = () => { n++; return page([req(30 + n), req(5)], { older: 'c1' }); }, on = held();
  await open(async (p) => {
    if (p.cursor === 'c2') return on.promise;
    most = Math.max(most, ++under); await null; under--;
    return p.errors ? page([req(9)], { older: 'c3' }) : p.cursor ? page([req(2)], { older: 'c2' }) : first();
  }, async ({ node, press, rows, polls, settle, asked }) => {
    const dots = () => [...node.querySelectorAll('.ap-spot')].map((d: any) => d.getAttribute('aria-label').split(', ')[1]), names = () => rows().map((r) => r.split('|')[0].slice(4));
    const later = async () => { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); };
    await later(); assert.deepEqual([dots(), names()], [['GET /r32'], ['/r32', '/r5']], 'both, as long as the list is the first page');
    await press(/^Show more$/); await later(); assert.deepEqual([dots(), names()], [['GET /r33'], ['/r32', '/r5', '/r2']]);
    await press(/^Show more$/); await later(); assert.deepEqual([dots(), names()], [['GET /r34'], ['/r32', '/r5', '/r2']], 'also while more is on its way');
    await on.answer(page([req(1)])); assert.deepEqual(names(), ['/r32', '/r5', '/r2', '/r1']);
    await act(async () => node.querySelector('input[name="traces-show"][value="errors"]').click());
    await later(); assert.deepEqual([dots(), names()], [['GET /r35'], ['/r9']]);
    await press(/^Show more$/); await later(); assert.equal(asked.filter((a) => a.errors).length, 2, 'the list with a filter is not read again by itself'); assert.deepEqual(dots(), ['GET /r36']);
    await act(async () => node.querySelector('input[name="traces-show"][value="all"]').click()); assert.deepEqual(names(), ['/r32', '/r5', '/r2', '/r1']);
    await press(/^Refresh the requests$/); assert.deepEqual([dots(), names()], [['GET /r37'], ['/r37', '/r5']]);
    assert.ok(most <= 2);
  }, APP, 'observability', VISITS);
});

test('a filter is the list\'s own question: the dots stay, and without it nothing is asked again', async () => {
  const errors = held();
  await open((p) => (p.errors ? errors.promise : page([req(31)])), async ({ node, asked, rows }) => {
    const show = (v: string) => act(async () => node.querySelector(`input[name="traces-show"][value="${v}"]`).click());
    await show('errors'); assert.deepEqual([rows(), node.querySelectorAll('.ap-spot').length], [[], 1], 'what no filter found is not what this one does');
    await errors.answer(page([req(9)])); assert.deepEqual([rows(), node.querySelectorAll('.ap-spot').length, asked.length], [['GET /r9|200|900 ms'], 1, 2]);
    await show('all'); assert.deepEqual([rows(), asked.length], [['GET /r31|200|3.10 s'], 2]);
  }, APP, 'observability', VISITS);
});

test('a dot opens what it stands for, and is no part of picking a time', async () => {
  const opened: string[] = [], picked: Span[] = [];
  // The slowest is the last in the page; the arrow keys go by time.
  const dots = { label: 'Slow', all: [['b', 5, 1], ['c', 9, 1.5], ['a', 5, 2]].map(([key, t, v]: any) => ({ key, t, v, label: `slow ${key}`, onOpen: () => opened.push(key) })) };
  await mount({}, <Chart label="Latency" over="now" points={[{ t: 1 }]} from={0} to={10} max={2} series={[{ value: () => 1 }]} fmt={String} at={null} onAt={() => {}} onPick={(s) => picked.push(s)} dots={dots} />, async ({ node }) => {
    const all = [...node.querySelectorAll('.ap-spot')] as any[], stops = () => all.filter((d) => d.tabIndex === 0).map((d) => d.getAttribute('aria-label'));
    const press = (key: string) => act(async () => { node.ownerDocument.activeElement.dispatchEvent(new (globalThis as any).window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
    const on = () => [node.ownerDocument.activeElement.getAttribute('aria-label'), node.querySelector('.ap-chart-t').textContent];
    assert.equal(node.querySelector('.ap-plot').contains(all[0]), false);
    assert.deepEqual(stops(), ['slow c'], 'one stop for Tab: the newest');
    await act(async () => all[1].focus()); assert.deepEqual(on(), ['slow c', 'slow c']);
    await press('ArrowRight'); assert.deepEqual(on(), ['slow c', 'slow c']);
    await press('ArrowLeft'); await press('ArrowLeft'); assert.deepEqual([on(), stops()], [['slow b', 'slow b'], ['slow b']], 'also where two are at one time');
    await press('End'); await press('Home'); assert.deepEqual(on(), ['slow b', 'slow b']);
    await act(async () => node.ownerDocument.activeElement.click()); assert.deepEqual([opened, picked], [['b'], []]);
    await act(async () => node.ownerDocument.activeElement.blur()); assert.equal(node.querySelector('.ap-chart-t').textContent, 'Now');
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

test('the first few are shown; Show more brings what is here before it asks for more', async () => {
  await open((p) => page(Array.from({ length: p.cursor ? 5 : 50 }, (_, i) => req((p.cursor ? 100 : 1) + i)), { older: p.cursor ? null : 'c1' }), async ({ rows, press, asked, node }) => {
    assert.equal(rows().length, 10);
    await press(/^Show more$/); assert.deepEqual([rows().length, asked.length], [35, 1]);
    await press(/^Show more$/); assert.deepEqual([rows().length, asked.length], [55, 2]); assert.equal(node.querySelector('.tr-more'), null);
  });
});

test('more go on under the rest, and a failure keeps them', async () => {
  let fails = true;
  await open((p) => { if (!p.cursor) return page([req(3)], { older: 'c1' }); if (fails) throw refused(500, 'broken'); return page([req(3), req(2)]); }, async ({ rows, press, toasts, node }) => {
    await press(/^Show more$/); assert.match(toasts[0], /Could not show more requests: broken/); assert.equal(rows().length, 1);
    fails = false;
    await press(/^Show more$/); assert.deepEqual(rows(), ['GET /r3|200|300 ms', 'GET /r2|200|200 ms']); assert.equal(node.querySelector('.tr-more'), null);
  });
});

test('nothing goes on under a list that is being read again by hand, and the new one is shown', async () => {
  const again = held(), down = held();
  let n = 0;
  await open((p) => (p.cursor ? page([req(2)]) : [() => page([req(1)], { older: 'c1' }), () => again.promise, () => down.promise, () => page([req(4)], { older: 'c1' })][n++]()), async ({ list, press, rows, asked, button, polls }) => {
    await act(async () => { button(/^Refresh the requests$/).click(); await null; button(/^Show more$/).click(); });   // one right after the other
    assert.deepEqual([asked.length, button(/^Show more$/).disabled], [2, true]);
    await press(/^Show more$/); assert.equal(asked.length, 2);
    await again.answer(page([req(3)], { older: 'c1' }));
    assert.deepEqual([rows(), list().querySelector('.ap-rows').getAttribute('aria-busy')], [['GET /r3|200|300 ms'], 'false']);
    await press(/^Refresh the requests$/); await down.fail(Object.assign(refused(503, 'telemetry_unavailable'), { retryAfter: 20 }));
    await press(/^Show more$/); assert.equal(asked.length, 3, 'nor while a store that is down is asked again');
    await act(async () => polls.splice(0).forEach((f) => f())); assert.deepEqual(rows(), ['GET /r4|200|400 ms']);
    await press(/^Show more$/); assert.deepEqual(rows(), ['GET /r4|200|400 ms', 'GET /r2|200|200 ms']);
  });
});

test('no traces: that and no more while the app cannot send any; how to begin once it can and never did', async () => {
  const none = (more: any) => () => page([], { routes: [], ...more }), young = { ...APP, createdAt: iso(NOW - 600_000) };
  for (const app of [APP, young]) await open(none({ sends: false }), async ({ list, asked }) => {
    assert.match(list().textContent, /No traces received\./); assert.doesNotMatch(list().textContent, /OpenTelemetry|deploy/); assert.equal(list().querySelector('.tr-none button, select, input'), null);
    assert.deepEqual(asked.map((a) => a.sort), ['slow', 'new']);
  }, app);
  await open(none({ sends: undefined }), async ({ list }) => assert.match(list().textContent, /No traces received\./), young);
  await open(none({}), async ({ list }) => assert.match(list().textContent, /Add OpenTelemetry and deploy to see each request, step by step\./), young);
  await open((p) => page(Date.parse(p.since) < NOW - 86_400_000 ? [req(1)] : []), async ({ list, press, rows }) => {
    assert.match(list().textContent, /No requests in this time/); assert.doesNotMatch(list().textContent, /OpenTelemetry/);
    await press(/^Show everything kept$/); assert.equal(rows().length, 1);
  });
});

test('the daily limit, one in so many and fewer days than asked for are each said in words of their own', async () => {
  const at = (from: number, to: number) => ({ since: iso(NOW - from * 60_000), until: iso(NOW - to * 60_000) }), notes = (list: any) => [...list.querySelectorAll('.tr-note')].map((n: any) => n.textContent.replace(/\b(\w+ \d+ )?\d\d:\d\d(:\d\d)?/g, '00:00')); // a day too, around midnight
  const said = async (more: any, says: string[]) => open(() => page([req(1)], more), async ({ list }) => assert.deepEqual(notes(list()), says));
  await said({ capped: [at(1, -60)] }, ['The daily limit was used up since 00:00. Requests of that time can be missing.']);
  await said({ capped: [at(50, 40), at(30, 20)] }, ['The daily limit was used up from 00:00 to 00:00, from 00:00 to 00:00. Requests of that time can be missing.']);
  await said({ sampled: [{ ...at(50, 40), one_of: 4 }] }, ['1 in 4 traces kept from 00:00 to 00:00']);
  await said({ sampled: [50, 40, 30, 20].map((m, i) => ({ ...at(m, m - 5), one_of: 3 + i })) }, ['1 in 3 traces kept from 00:00 to 00:00, 1 in 4 from 00:00 to 00:00, 1 in 5 from 00:00 to 00:00 and 1 more']);
  await said({ capped: [at(30, 20)], sampled: [{ ...at(50, 30), one_of: 8 }], kept_since: iso(NOW - 120_000) }, ['The daily limit was used up from 00:00 to 00:00. Requests of that time can be missing.', '1 in 8 traces kept from 00:00 to 00:00Kept since 00:00']);
  // An API that does not say it, and one trace in one, which is all of them.
  await said({ sampled: undefined }, []); await said({ sampled: [{ ...at(50, 40), one_of: 1 }] }, []);
});

test('what the first page said was left out stays when there is more of the list', async () => {
  const sampled = [{ since: iso(NOW - 3_000_000), until: iso(NOW - 2_000_000), one_of: 4 }];
  await open((p) => page([req(p.cursor ? 2 : 1)], p.cursor ? { sampled: [] } : { sampled, older: 'c1' }), async ({ list, press, rows }) => {
    await press(/^Show more$/); assert.equal(rows().length, 2); assert.match(list().textContent, /1 in 4 traces kept/);
  });
});

test('a trace that may have lost steps says so, and one that has not, does not', async () => {
  await open(() => page([req(2, { incomplete: true }), req(1)]), async ({ node }) =>
    assert.deepEqual([...node.querySelectorAll('.tr-title')].map((t: any) => [t.title, t.querySelector('svg title')?.textContent]), [['Some of its steps may be missing', 'Some of its steps may be missing'], ['', undefined]]));
});

test('no traces to speak of: a control plane without them, one that does not know the route, and an app of files', async () => {
  await open(() => [], async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => { throw refused(404, 'not_found'); }, async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => page([req(1)]), async ({ list, asked }) => { assert.equal(list(), null); assert.equal(asked.length, 0); }, { ...APP, vms: [], source: { kind: 'static' } } as any);
});

test('a store that is down is asked again a few times, which is said at once, and then left to whoever wants it', async () => {
  const down = () => { throw Object.assign(refused(503, 'telemetry_unavailable'), { retryAfter: 20 }); };
  let n = 0, ok = false;
  await open(() => { n++; return ok ? page([req(1)]) : down(); }, async ({ settle, list, press, rows, polls }) => {
    assert.match(list().textContent, /Not available right now\. Trying again…/);
    for (let i = 0; i < 20; i++) { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); }
    assert.equal(n, 5); assert.match(list().textContent, /could not be loaded: Not available right now\. Try again/); assert.doesNotMatch(list().textContent, /Trying again/);
    ok = true; await press(/^Try again$/); assert.deepEqual([n, rows().length], [6, 1]);
  });
});

test('a busy API is asked again by the page\'s own queue, and by nobody after it', async () => {
  const full = () => { throw Object.assign(refused(429, 'rate_limited'), { retryAfter: 0.001 }); };
  let n = 0;
  await open(() => { n++; return full(); }, async ({ settle, list, polls }) => {
    for (let i = 0; i < 40; i++) { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); }
    assert.equal(n, 10); assert.match(list().textContent, /could not be loaded: Too many searches at once\. Try again/);
  });
});

test('new partial traces do not keep the page asking for ever; Refresh does it', async () => {
  let n = 0;
  await open((p) => (p.errors ? page([req(++n, { t: iso(NOW), partial: true, name: null, route: null, status: null, ms: null })]) : page([])), async ({ node, polls, settle, press }) => {
    await act(async () => node.querySelector('input[name="traces-show"][value="errors"]').click());
    for (let i = 0; i < 10; i++) { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); }
    assert.equal(n, 4);
    await press(/^Refresh the requests$/); assert.equal(n, 5);
  });
});

test('the page stops asking by itself where the app cannot send traces', async () => {
  const wait = async ({ polls, settle }: any) => { for (let i = 0; i < 3; i++) { await act(async () => polls.splice(0).forEach((f: any) => f())); await settle(); } };
  await open(() => page([], { sends: false }), async (p) => { const n = p.asked.length; await wait(p); assert.equal(p.asked.length, n); });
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

test('requests one request made are rows of their own, however alike', () => {
  const t = whole([span('root', null, 0, 100), ...[1, 2, 3].map((n) => span(`r${n}`, 'root', n * 10, 8, { name: 'GET /a', entry: true })), ...[4, 5, 6].map((n) => span(`s${n}`, 'root', n * 10, 8, { name: 'GET /a' })), span('in', 'r2', 21, 1)]);
  assert.deepEqual(drawn(t), ['root', ' GET /a', ' GET /a', '  in', ' GET /a', ' GET /a ×3']);
});

test('what to look at first: what failed, what ran again and again, where most of the time went, or nothing', () => {
  const says = (...a: Parameters<typeof whole>) => { const t = whole(...a), w = whereItWent(t, entryOf(t, 'root')); return w && `${w.name} ${w.says}`.trim(); };
  const bad = { error: true };
  assert.equal(says([span('root', null, 0, 100, bad), span('load', 'root', 1, 90, bad), span('pool', 'load', 2, 80, { ...bad, message: 'no connection free' })]), 'pool failed: no connection free');
  assert.equal(says([span('root', null, 0, 100, { ...bad, events: [{ at_ms: T0 + 1, name: 'exception', attributes: { 'exception.message': 'boom' } }] })]), 'It failed: boom');
  const five = [1, 2, 3, 4, 5].map((n) => query(n, n * 10, 9));
  assert.equal(says([span('root', null, 0, 100), ...five]), 'SELECT ran 5 times, one after another: 45 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), ...five.map((s, i) => ({ ...s, start_ms: T0 + 10 + i, ms: 60 }))]), 'SELECT ran 5 times: 64 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), ...five.map((s) => ({ ...s, ms: 10.4 }))]), 'SELECT ran 5 times: 50 ms of 100 ms.', 'a little at the same time is not one after another');
  assert.equal(says([span('root', null, 0, 100), ...five.map((s) => ({ ...s, ms: 10 }))]), 'SELECT ran 5 times, one after another: 50 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), span('render', 'root', 10, 80)]), 'render took 80 ms of 100 ms.');
  assert.equal(says([span('root', null, 0, 100), span('render', 'root', 10, 30)]), null);
  assert.equal(says([span('render', 'root', 10, 95), span('root', null, 0, 100)]), 'render took 95 ms, 90 ms of it in the request’s 100 ms.', 'its whole time, and what of it the request waited for at most');
  assert.equal(says([span('root', null, 0, 1000), span('load', 'root', 100, 800), span('parse', 'load', 200, 200)]), 'load took 800 ms of 1.00 s, 600 ms of it outside its own steps.');
  const parts = [span('root', null, 0, 100), span('render', 'root', 10, 80)];
  assert.equal(says(parts, { partial: true }), null, 'half a request says nothing about where its time went');
  assert.equal(says(parts, { truncated: true }), null, 'nor does one cut off'); assert.equal(says(parts, { incomplete: true }), null, 'nor one that may have lost some');
  assert.equal(says([span('a', 'root', 0, 100), span('b', 'a', 10, 30)]), null);
  assert.equal(says([span('a', 'b', 0, 100), span('b', 'a', 10, 30)]), null, 'steps that only name each other have no request');
});

test('of two requests in one trace, a row is its own, and what stands out in it is among its own steps', () => {
  const far = { vm: `${VM}2`, entry: true };
  const t = whole([span('outer', null, 0, 1000), span('call', 'outer', 10, 300), span('inner', 'call', 500, 200, far), span('query', 'inner', 510, 180, { vm: far.vm }), span('render', 'outer', 320, 600)]);
  const says = (id: string) => { const w = whereItWent(t, entryOf(t, id)); return w && `${w.name} ${w.says}`; };
  assert.equal(says('outer'), 'render took 600 ms of 1.00 s.'); assert.equal(says('inner'), 'query took 180 ms of 200 ms.');
  assert.deepEqual(['outer', 'render', 'inner', 'query'].map((id) => entryOf(t, id)?.id), ['outer', 'outer', 'inner', 'inner'], 'a step is part of the request above it');
  assert.equal(entryOf(t, 'unknown'), null); assert.equal(entryOf(t, ''), null);
  const one = [span('root', null, 0, 100), span('orphan', 'gone', 1, 5)];
  assert.deepEqual([entryOf(whole(one), '')?.id, entryOf(whole(one), 'orphan'), entryOf(whole(one, { truncated: true }), '')], ['root', null, null]);
  assert.equal(entryOf(whole(one), 'not here'), null, 'the only other request is still another one');
  // The one over there failed; this one did not.
  const bad = whole([span('outer', null, 0, 100), span('inner', 'outer', 5, 50, { ...far, error: true, message: 'boom' })]);
  assert.equal(whereItWent(bad, entryOf(bad, 'outer')), null); assert.equal(whereItWent(bad, entryOf(bad, 'inner'))!.says, 'It failed: boom');
});

test('a partial row takes all it lacked from its request once that is here', () => {
  const row = trace(req(1, { span: 'child', partial: true, name: null, route: null, status: null, ms: null, vm: VM, release: 1 }));
  const t = whole([span('child', 'GET', 40, 10), span('GET', null, 0, 90, { error: true, release: 3, vm: `${VM}2`, attributes: { 'http.request.method': 'GET', 'http.route': '/a', 'http.response.status_code': 503 } })]);
  const r = arrived(row, t, entryOf(t, 'child'));
  assert.deepEqual([r.title, r.status, r.ms, r.error, r.vm, r.release, r.t, r.partial], ['GET /a', 503, 90, true, `${VM}2`, 3, T0, false]);
  assert.equal(arrived(row, t, null), row);
});

const FAILED = [span('GET /r1', null, 0, 100, { error: true, entry: true }), span('pool.acquire', 'GET /r1', 2, 80, { error: true, message: 'no connection free', attributes: { size: 20 }, events: [{ at_ms: T0 + 82, name: 'exception', attributes: { 'exception.type': 'PoolTimeout' } }] })];
const LINE = { id: 'l1', t: iso(NOW - 600_000), level: 'error', source: 'app', text: 'pool is full', cut: 0, vm: VM, release: 2, trace: 't1' };
/** What the drawer holds for a row of the list. `asked` has the searches for its lines; `lines` is the answer to them, or what of it is not usual. */
async function look(row: any, read: (q: URLSearchParams) => any, run: (p: Page & { asked: URLSearchParams[]; left: Array<[Partial<LogFilter>, Span]> }) => Promise<void>, lines: any = []) {
  const asked: URLSearchParams[] = [], left: Array<[Partial<LogFilter>, Span]> = [];
  const get = async (path: string) => {
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1/traces/t1') return read(u.searchParams);
    asked.push(u.searchParams); const l = await (typeof lines === 'function' ? lines() : lines); return { lines: Array.isArray(l) ? l : [], older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: [], ...(Array.isArray(l) ? {} : l) };
  };
  await mount({ get }, <Sheet open><Request app={APP} t={trace(row)} onLogs={(...a) => left.push(a)} /></Sheet>, async (p) => { await p.settle(); await run({ ...p, asked, left }); });
}

test('a request is shown step by step, with its own lines, and goes on in the page\'s log', async () => {
  await look(req(1, { span: 'GET /r1', status: 503, error: true }), () => ({ id: 't1', partial: false, truncated: false, spans: FAILED }), async ({ text, press, asked, left }) => {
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
  await look(req(1, { t: iso(NOW), span: 'pool.acquire', partial: true, name: null, route: null, status: null, ms: null }), () => ({ id: 't1', partial: !done, truncated: done, spans: done ? FAILED : FAILED.slice(1) }), async ({ text, polls, settle, asked }) => {
    assert.match(text(), /Its first step has not arrived\. These are the steps so far\./); assert.match(text(), /Partial/); assert.match(text(), /No matching lines found in this time\./);
    assert.doesNotMatch(text(), /pool\.acquire failed/, 'not known yet whether that is what went wrong');
    done = true; await act(async () => polls.splice(0).forEach((f) => f())); await settle();
    assert.doesNotMatch(text(), /has not arrived/); assert.match(text(), /Failed/);
    assert.deepEqual(asked.map((a) => a.get('since')), [iso(NOW - 60_000), iso(T0 - 60_000)], 'the lines are looked for around the request, not around the step that came first'); assert.match(text(), /It has more steps than fit here\. 2 are shown\./); assert.match(text(), /100 ms/);
  });
});

test('once a partial request has its time, nothing is said of the lines of the time before', async () => {
  for (const [before, said] of [[[LINE], /pool is full/], [[], /No matching lines/], [null, /The logs could not be loaded/]] as const) {
    const next = held();
    let done = false, n = 0;
    await look(req(1, { t: iso(NOW), span: 'pool.acquire', partial: true }), () => ({ id: 't1', partial: !done, spans: done ? FAILED : FAILED.slice(1) }), async ({ text, polls, settle }) => {
      assert.match(text(), said);
      done = true; await act(async () => polls.splice(0).forEach((f) => f())); await settle();
      assert.equal(n, 2); assert.doesNotMatch(text(), said); assert.doesNotMatch(text(), /No matching lines|Open in Logs/);
      await next.answer([{ ...LINE, text: 'the pool is back' }]); await settle(); assert.match(text(), /the pool is back/);
    }, () => { if (++n > 1) return next.promise; if (!before) throw refused(500, 'broken'); return before; });
  }
});

test('a request that may have lost steps, one that is cut off and one that is partial each say it in their own words', async () => {
  const words = { incomplete: /Some of its steps may be missing\./, truncated: /It has more steps than fit here/, partial: /Its first step has not arrived/ };
  // What the row said of it is older than what the trace itself says.
  for (const own of [null, 'incomplete', 'truncated', 'partial'] as const) for (const row of [{}, { partial: true, incomplete: true }])
    await look(req(1, { span: 'GET /r1', ...row }), () => ({ id: 't1', partial: false, incomplete: false, truncated: false, ...(own && { [own]: true }), spans: FAILED }), async ({ text }) => {
      for (const [k, w] of Object.entries(words)) assert.equal(w.test(text()), k === own, `${own}: ${k}`);
      assert.equal(/pool\.acquire failed/.test(text()), !own, 'where it went is only said of a whole one');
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

test('a trace that stays partial is not asked for for ever, and can be looked at again', async () => {
  let n = 0;
  await look(req(1, { t: iso(NOW), partial: true }), (q) => { n++; assert.equal(q.get('span'), 's1'); return { id: 't1', partial: true, spans: FAILED.slice(1) }; }, async ({ polls, settle, press }) => {
    for (let i = 0; i < 10; i++) { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); }
    assert.equal(n, 4);
    await press(/^Look again$/); await settle(); assert.equal(n, 5);
  });
});

test('logs that cannot be read are not taken for no logs', async () => {
  let fails = true;
  await look(req(1), () => ({ id: 't1', spans: FAILED }), async ({ text, press, settle }) => {
    assert.match(text(), /The logs could not be loaded: broken/); assert.doesNotMatch(text(), /No matching lines/);
    fails = false; await press(/^Try again$/); await settle(); assert.match(text(), /pool is full/); assert.doesNotMatch(text(), /could not/);
  }, () => { if (fails) throw refused(500, 'broken'); return [LINE]; });
});

test('steps that ran at the same time took the time they cover, not their sum', async () => {
  await look(req(1), () => ({ id: 't1', spans: [span('root', null, 0, 100), ...[1, 2, 3, 4].map((n) => query(n, 10, 50))] }), async ({ text }) => assert.match(text(), /SELECT×450 ms/));
});

test('another request of the trace is not what a row that is not in it stands for', async () => {
  await look(req(1), () => ({ id: 't1', spans: FAILED }), async ({ text }) => { assert.match(text(), /2 steps/); assert.doesNotMatch(text(), /pool\.acquire failed/); });
});

test('a search for the lines that did not see all of the time says so, with lines and without', async () => {
  const at = NOW - 640_000, says = (saved: any, run: (note: string, p: Page) => void | Promise<void>) => look(req(1), () => ({ id: 't1', spans: FAILED }), (p) => Promise.resolve(run(p.node.ownerDocument.querySelector('.td-lines').textContent, p)), saved);
  await says([], (s) => { assert.match(s, /No matching lines found in this time\./); assert.doesNotMatch(s, /stopped|kept|Open in Logs/i); });
  for (const lines of [[], [LINE]]) {
    await says({ lines, older: 'c1', searched_to: iso(at) }, async (s, { press }) => { assert.match(s, /The search stopped at .+\. Earlier lines can be missing\./); assert.equal(/No matching lines/.test(s), !lines.length); await press(/^Open in Logs$/); });
    await says({ lines, capped: [{ since: iso(at - 60_000), until: iso(at - 30_000), bytes: 5 }, { since: iso(at), until: iso(NOW + 3_600_000), bytes: 5 }] }, (s) => assert.match(s, /Only part of the log is kept from .+ to .+, since [^,]+\./));
    await says({ lines, kept_since: iso(at) }, (s) => assert.match(s, /Kept since /));
  }
  await says({ lines: [LINE], kept_since: iso(NOW - 7 * 86_400_000), searched_to: iso(at) }, (s) => assert.doesNotMatch(s, /stopped|kept/i, 'it saw all of it'));
});

test('a chain as deep as an answer is long', async () => {
  const deep = (n = 2000) => Array.from({ length: n }, (_, i) => span(`s${i}`, i ? `s${i - 1}` : null, i / 10, n - i / 5));
  const long = whole(deep(50_000));   // nowhere near where a stack ends
  assert.equal(stepRows(long.spans, new Set()).length, 50_000); assert.equal(whereItWent(long, entryOf(long, 's0'))!.name, 's49999');
  const t = whole(deep()), rows = stepRows(t.spans, new Set());
  assert.deepEqual([rows.length, rows.at(-1)!.step.id, rows.at(-1)!.depth], [2000, 's1999', 1999]);
  assert.deepEqual(whereItWent(t, entryOf(t, 's1999')), { name: 's1999', says: 'took 1.60 s of 2.00 s.' }, 'found from its deepest step too');
  await look(req(1, { span: 's0' }), () => ({ id: 't1', spans: deep() }), async ({ text, press, node }) => {
    const steps = () => node.ownerDocument.querySelectorAll('.td-step').length;
    assert.match(text(), /2,000 steps/); assert.equal(steps(), 300); await press(/^Show 1,700 more steps$/); assert.equal(steps(), 2000);
  });
});
