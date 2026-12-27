// The requests an app sent traces of: what is asked for, and the list under every answer it can get (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import type { App } from '../lib/apps';
import { ANY_TRACE, fmtTook, tracePage, tracesPath, traceTitle, withMoreTraces } from '../lib/appTraces';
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
async function open(traces: (q: Record<string, string>, signal?: AbortSignal) => any, run: (p: Page & { asked: Array<Record<string, string>>; rows: () => string[]; list: () => any; pick: (label: string, value: string) => Promise<void> }) => Promise<void>, app = APP, tab: 'observability' | 'logs' = 'observability') {
  const asked: Array<Record<string, string>> = [];
  const get = async (path: string, o?: { signal?: AbortSignal }) => {
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1') return app;
    if (u.pathname === '/v1/apps/app_1/traces') { asked.push(q(path)); return traces(q(path), o?.signal); }
    return u.pathname.endsWith('/logs/search') ? { lines: [], older: null, searched_to: iso(NOW - 3_600_000), kept_since: null, capped: null } : [];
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

test('some were left out, or fewer days are kept than asked for: both are said', async () => {
  const today = { since: iso(NOW - 60_000), until: iso(NOW + 3_600_000) }, before = { since: iso(NOW - 3 * 86_400_000), until: iso(NOW - 2 * 86_400_000) };
  for (const [capped, says] of [[[today], /^Only some requests are kept since .*Kept since /], [[before], /^Only some requests are kept from .*Kept since /], [[before, today], /^Only some requests are kept on 2 days, the last since .*Kept since /]] as [any, RegExp][])
    await open(() => page([req(1)], { capped, kept_since: iso(NOW - 120_000) }), async ({ list }) => assert.match(list().querySelector('.tr-note').textContent, says));
  await open(() => page([req(1)]), async ({ list }) => assert.equal(list().querySelector('.tr-note'), null));
});

test('no traces to speak of: a control plane without them, one that does not know the route, and an app of files', async () => {
  await open(() => [], async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => { throw refused(404, 'not_found'); }, async ({ list, node }) => { assert.equal(list(), null); assert.ok(node.querySelector('.ob')); });
  await open(() => page([req(1)]), async ({ list, asked }) => { assert.equal(list(), null); assert.equal(asked.length, 0); }, { ...APP, vms: [], source: { kind: 'static' } } as any);
});

test('too many searches at once is waited out a few times, said when it goes on, and then left to whoever wants it', async () => {
  const full = () => { throw Object.assign(refused(429, 'rate_limited'), { retryAfter: 0.001 }); };
  let n = 0;
  await open(() => (++n < 3 ? full() : page([req(1)])), async ({ settle, rows }) => { await settle(); await settle(); assert.equal(n, 3); assert.equal(rows().length, 1); });
  n = 0; let ok = false;
  await open(() => { n++; return ok ? page([req(1)]) : full(); }, async ({ settle, list, press, rows }) => {
    for (let i = 0; i < 20; i++) await settle();
    assert.equal(n, 5); assert.match(list().textContent, /could not be loaded: Too many searches at once\. Try again/); assert.doesNotMatch(list().textContent, /Trying again/);
    ok = true; await press(/^Try again$/); assert.deepEqual([n, rows().length], [6, 1]);
  });
});

test('new partial traces do not keep the page asking for ever; Refresh does it', async () => {
  let n = 0;
  await open(() => page([req(++n, { t: iso(NOW), partial: true, name: null, route: null, status: null, ms: null })]), async ({ polls, settle, press }) => {
    for (let i = 0; i < 10; i++) { await act(async () => polls.splice(0).forEach((f) => f())); await settle(); }
    assert.equal(n, 4);
    await press(/^Refresh the requests$/); assert.equal(n, 5);
  });
});

test('a failure says so and can be tried again, and never hides the logs', async () => {
  let fails = true;
  await open(() => { if (fails) throw refused(500, 'broken'); return page([req(1)]); }, async ({ list, press, rows, node }) => {
    assert.match(list().textContent, /The requests could not be loaded: broken/); assert.ok(node.querySelector('.ob'));
    fails = false; await press(/^Try again$/); assert.equal(rows().length, 1); assert.doesNotMatch(list().textContent, /could not/);
  });
});
