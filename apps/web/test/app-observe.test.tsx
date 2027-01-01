// Observability: the search it asks for, and the page under every answer it can get (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import { AT_ONCE, axisTop, barSpan, countsPath, fmtBytes, fmtMs, fmtSpan, linesIn, logCounts, logPage, logText, newLines, NO_FILTER, problemOf, ranDuring, rangeBackTo, readBack, readSaved, requestsPath, searchPath, visits, vmName, withAgain, withNewer, withOlder, withWaiting } from '../lib/appObserve';
import type { App, AppTab } from '../lib/apps';
import { held, mount, type Page } from './apps-rig';

const NOW = Date.now(), iso = (t: number) => new Date(t).toISOString();
const VM = 'sbx_01KDEVAAAAAAAAAAAAAAAAAAA1', OLD = 'sbx_01KDEVAAAAAAAAAAAAAAAAAAB2';
const APP: App = {
  id: 'app_1', slug: 'shop', state: 'running', health: 'healthy', port: 80, source: { kind: 'image', image: 'nginx:1.27' }, createdAt: iso(NOW - 40 * 86_400_000),
  currentDeploymentId: 'dpl_2', deployments: [{ id: 'dpl_2', seq: 2, status: 'live' }], vms: [{ id: VM, state: 'running' }],
};
const line = (n: number, more: any = {}) => ({ id: `l${n}`, t: iso(NOW - n * 1000), level: 'info', source: 'app', text: `line ${n}`, cut: 0, vm: VM, release: 2, trace: null, ...more });
const page = (lines: any[], more: any = {}) => ({ lines, older: null, searched_to: iso(NOW - 3_600_000), tail: null, kept_since: iso(NOW - 7 * 86_400_000), capped: null, ...more });
const refused = (status: number, code = '', more = {}) => Object.assign(new Error(code), { status, body: { code, error: code }, ...more });

/** The page of an installation that has a store. */
function Saved({ children }: { children: ReactNode }) { return <AppsProvider value={{ ...useApps(), telemetry: true }}>{children}</AppsProvider>; }
const at = (tab: AppTab) => <Saved><AppPage route={{ page: 'app', id: 'app_1', tab }} /></Saved>;
/** Mounts it over `search`, which gets each search's parameters. Everything asked for is in `asked`. */
async function observe(search: (q: URLSearchParams) => any, run: (p: Page & { asked: string[] }) => Promise<void>, { app = APP, tab = 'observability' as AppTab, summary = (_: URLSearchParams): any => { throw refused(501); }, requests = (_: URLSearchParams): any => { throw refused(501); }, metrics = (_: URLSearchParams): any => { throw refused(501); }, element = null as ReactNode } = {}) {
  const asked: string[] = [];
  const get = async (path: string) => {
    asked.push(path);
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1') return app;
    const deployment = u.pathname.match(/\/deployments\/(\w+)(\/logs)?$/);
    if (deployment) return deployment[2] ? { text: 'built', cursor: 5, done: true } : app.deployments!.find((d) => d.id === deployment[1]);
    if (u.pathname.endsWith('/logs/search')) return search(u.searchParams);
    if (u.pathname.endsWith('/logs/summary')) return summary(u.searchParams);
    if (u.pathname.endsWith('/requests')) return requests(u.searchParams);
    if (u.pathname.endsWith('/metrics')) return metrics(u.searchParams);
    return u.pathname.endsWith('/logs') ? { logs: 'from inside the VM' } : [];
  };
  await mount({ get }, element ?? at(tab), (p) => run({ ...p, asked }));
}
const texts = (node: any) => [...node.querySelectorAll('.ob-text')].map((x: any) => x.textContent);
const searches = (asked: string[]) => asked.filter((p) => p.includes('/logs/search')).map((p) => new URL(p, 'http://x').searchParams);
/** For the tests that wait some seconds: a busy machine takes them over the usual five. */
const LONG = { timeout: 30_000 };
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
/** Waits until the page says it, a second at most: how long that takes is up to the machine. */
const says = async (text: () => string, what: RegExp) => { for (let i = 0; i < 100 && !what.test(text()); i++) await wait(10); assert.match(text(), what); };

test('a search says the time, the words, the least level, the VM and the trace; a cursor holds the time itself', () => {
  const q = (p: string) => Object.fromEntries(new URL(p, 'http://x').searchParams);
  assert.deepEqual(q(searchPath('app_1', NO_FILTER, { span: null, range: '6h', now: NOW })), { since: iso(NOW - 21_600_000), limit: '200' });
  assert.deepEqual(q(searchPath('app_1', { q: ' 500 & up ', level: 'warn', vm: VM, trace: 'ab' }, { span: [NOW - 5, NOW], range: '1h', now: NOW })),
    { since: iso(NOW - 5), until: iso(NOW), q: '500 & up', level: 'warn,error', vm: VM, trace: 'ab', limit: '200' });
  assert.deepEqual(q(searchPath('app_1', { ...NO_FILTER, q: 'x'.repeat(300), level: 'error' }, { cursor: 'c/1', limit: 1000 })), { cursor: 'c/1', q: 'x'.repeat(256), level: 'error', limit: '1000' });
});

test('a page of lines: no colour codes, no repeats, and only what the API said', () => {
  const p = logPage(page([line(1, { text: '\u001b[31mred\u001b[0m' }), line(2, { level: 'later-kind', source: 'platform', release: undefined })], { older: 'c' }));
  assert.deepEqual(p.lines.map((l) => [l.text, l.level, l.platform, l.release]), [['red', 'info', false, 2], ['line 2', 'info', true, null]]);
  const both = withOlder(p, logPage(page([line(2), line(3)])));
  assert.deepEqual([both.lines.map((l) => l.id), both.older], [['l1', 'l2', 'l3'], null]);
  const over = [{ since: 1, until: null, bytes: 2 }];
  assert.deepEqual(withOlder({ ...p, capped: over }, both).capped, over);
  assert.match(logText(both.lines), /^\S+Z INFO {2}sbx_\w+ line 3\n[^\n]+line 2\n[^\n]+red\n$/, 'oldest first');
  assert.deepEqual(logPage(null), { lines: [], older: null, searchedTo: null, keptSince: null, capped: [], tail: null });
});

test('names, sizes and times', () => {
  const night = new Date(2026, 11, 26, 2, 13).getTime(), next = new Date(2026, 11, 27, 0, 1).getTime();
  assert.deepEqual([fmtSpan([night, next], next), fmtSpan([next - 480_000, next], next), fmtSpan([night, night + 300_000], next)], ['Dec 26 02:13 to Dec 27 00:01', '23:53 to Dec 27 00:01', 'Dec 26 02:13 to 02:18']);
  assert.deepEqual([0, 999, 1234, 250_400, 3_412_000_000].map(fmtBytes), ['0 B', '999 B', '1.2 KB', '250 KB', '3.4 GB']);
  assert.equal(vmName(VM), 'AAAAA1');
  assert.deepEqual([rangeBackTo(NOW - 5 * 86_400_000, NOW), rangeBackTo(NOW - 1000, NOW), rangeBackTo(null, NOW)], ['7d', '1h', '30d']);
  assert.match(fmtSpan([NOW - 60_000, NOW - 1000], NOW), /^(\w+ \d+ )?\d\d:\d\d:\d\d to (\w+ \d+ )?\d\d:\d\d:\d\d$/);
});

test('what each failure asks for next', () => {
  const next = (e: any) => { const p = problemOf(e); return [p.kind, p.again]; };
  assert.deepEqual([next(refused(404, 'telemetry_off')), next(refused(503)), next(refused(503, '', { retryAfter: 9 })), next(refused(429, '', { retryAfter: 2 })), next(new Error('offline')), next(refused(400, 'too_broad')), next(refused(400, 'bad_request')), next(refused(500)), next(refused(502)), next(refused(501))],
    [['off', 15_000], ['down', 5000], ['down', 9000], ['busy', 2000], ['down', 5000], ['broad', null], ['failed', null], ['failed', null], ['failed', null], ['off', null]]);
});

test('with a store Observability is there in place of Logs, and the old address still opens it', async () => {
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Observability', 'Deployments', 'Alerts', 'Variables', 'Settings']);
    assert.equal(node.querySelector('.ap-tabs [aria-current]').textContent, 'Observability');
    assert.deepEqual(texts(node), ['line 1']); assert.ok(!asked.some((p) => /\/logs\?/.test(p)), 'the VM is not asked');
  }, { tab: 'logs' });
});

test('without a store the page is as it was: the Logs tab, read from the VM, at either address', async () => {
  for (const tab of ['logs', 'observability'] as const) {
    const asked: string[] = [];
    await mount({ get: async (p: string) => { asked.push(p); return p === '/v1/apps/app_1' ? APP : { logs: 'from inside the VM' }; } }, <AppPage route={{ page: 'app', id: 'app_1', tab }} />, async ({ node, text }) => {
      assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Deployments', 'Logs', 'Alerts', 'Variables', 'Settings']);
      assert.match(text(), /from inside the VM/); assert.deepEqual(searches(asked), []);
    });
  }
});

test('a control plane that does not know the search shows the VM\'s own log, and is asked again', async () => {
  let old = true;
  await observe(() => { if (old) throw refused(404); return page([line(1)]); }, async ({ node, text, polls }) => {
    assert.match(text(), /from inside the VM/); assert.equal(node.querySelector('.ob'), null);
    old = false;
    await act(async () => polls.at(-1)!());
    assert.deepEqual(texts(node), ['line 1']); assert.doesNotMatch(text(), /from inside the VM/);
  });
});

test('typing searches once it stops, a level and Clear at once, and an answer that comes late is dropped', async () => {
  const slow = held();
  await observe((q) => (q.get('q') === 'one' ? slow.promise : page(q.get('level') ? [] : [line(1, { text: `for ${q.get('q')}` })])), async ({ node, asked, type, press, text }) => {
    await type('Search logs', 'o'); await type('Search logs', 'one'); await wait(350);
    assert.deepEqual(searches(asked).map((q) => q.get('q')), [null, 'one'], 'not once a letter');
    assert.deepEqual(texts(node), ['for null'], 'the last answer stays meanwhile'); assert.match(text(), /Searching…/);
    await type('Search logs', 'two'); await wait(350);
    await slow.answer(page([line(9, { text: 'for one' })]));
    assert.deepEqual(texts(node), ['for two']);
    await press(/^Errors$/);
    assert.equal(searches(asked).at(-1)!.get('level'), 'error'); assert.match(text(), /No lines match\./);
    await press(/^Clear filters$/);
    assert.deepEqual(texts(node), ['for null']);
  });
});

test('reading further back adds lines, keeps the filter, and says how far a search got', async () => {
  const older = [page([], { older: 'b', searched_to: iso(NOW - 7_200_000) }), page([line(400)])];
  await observe((q) => (q.get('cursor') ? older.shift() : page(q.get('q') ? [] : [line(1)], { older: 'a', searched_to: iso(NOW - 1_800_000) })), async ({ node, asked, press, type, text }) => {
    await press(/^Search before \d\d:\d\d$/); await press(/^Search before \d\d:\d\d$/);
    assert.deepEqual(texts(node), ['line 1', 'line 400']);
    assert.deepEqual(searches(asked).slice(-2).map((q) => [q.get('cursor'), q.get('since')]), [['a', null], ['b', null]]);
    assert.equal([...node.querySelectorAll('button')].some((b: any) => /^(Search before|Show earlier)/.test(b.textContent)), false, 'that is all');
    await type('Search logs', 'rare'); await wait(350);
    assert.match(text(), /Nothing back to \d\d:\d\d\.Keep searching/); older.push(page([line(500, { text: 'rare' })]));
    await press(/^Keep searching$/);
    assert.deepEqual(texts(node), ['rare']); assert.equal(searches(asked).at(-1)!.get('q'), 'rare');
  });
});

test('a store that goes down leaves what is shown and offers the VM\'s own log; it comes back by itself', async () => {
  let down = false;
  const search = () => { if (down) throw refused(503, 'telemetry_unavailable', { retryAfter: 20 }); return page([line(1)]); };
  await observe(search, async ({ node, text, press, polls }) => {
    down = true;
    await press(/^Errors$/);
    assert.match(text(), /Saved logs are not available right now/); assert.deepEqual(texts(node), [], 'the lines of another search are not passed off as this one\'s');
    await press(/^The VM’s own log$/);
    assert.match(text(), /from inside the VM/);
    await press(/^Saved logs$/);
    down = false;
    await act(async () => polls.at(-1)!());
    assert.deepEqual(texts(node), ['line 1']); assert.doesNotMatch(text(), /not available/);
  });
});

test('over the limit it says since when and how much, beside the lines there are', async () => {
  await observe(() => page([line(1)], { capped: { since: iso(NOW - 60_000), until: null, bytes: 3_412_000_000 } }), async ({ node, text, button }) => {
    assert.match(text(), /Only part of the log is kept since \d\d:\d\d\s*3\.4 GB left out\./); assert.deepEqual(texts(node), ['line 1']); button(/^The VM’s own log$/);
  });
});

test('a stretch over the limit that is past says both its ends', () => {
  const capped = (until: number | null) => logPage(page([], { capped: { since: iso(NOW - 9000), until: until && iso(until), bytes: 5 } })).capped;
  assert.deepEqual([capped(NOW - 5000), capped(NOW + 60_000), capped(null)].map(([c]) => c.until), [NOW - 5000, null, null]);
});

test('the times over the limit can be several: each is said, and what they left out together', async () => {
  const of = (from: number, to: number) => ({ since: iso(NOW - from * 60_000), until: iso(NOW - to * 60_000), bytes: 1_500_000 });
  await observe(() => page([line(1)], { capped: [of(50, 40), of(20, 10)] }), async ({ text }) => assert.match(text(), /Only part of the log is kept from .+ to .+, from .+ to .*\d\d:\d\d3(\.0)? MB left out\./));
  await observe(() => page([line(1)], { capped: [of(50, 45), of(40, 35), of(30, 25), of(20, 15), of(10, 5)] }), async ({ text }) => assert.match(text(), / and 2 more7\.5 MB left out/));
  await observe(() => page([line(1)], { capped: [] }), async ({ text }) => assert.doesNotMatch(text(), /Only part/));
});

test('a line that was too long to keep whole says how much is missing', async () => {
  await observe(() => page([line(1, { cut: 4100 })]), async ({ node }) => assert.deepEqual(texts(node), ['line 1 … 4.1 KB cut']));
});

test('an app that is asleep or stopped shows its saved lines, and nothing asks its VM', async () => {
  for (const state of ['sleeping', 'stopped']) {
    await observe(() => page([line(1)], { capped: { since: iso(NOW), until: iso(NOW + 3_600_000), bytes: 1 } }), async ({ node, text, asked }) => {
      assert.deepEqual(texts(node), ['line 1']); assert.doesNotMatch(text(), /The VM’s own log/); assert.ok(!asked.some((p) => /\/logs\?/.test(p)));
    }, { app: { ...APP, state, vms: [] } });
  }
});

test('a new app says there is no output yet; an old quiet one offers everything that is kept', async () => {
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /No output yet\./); assert.doesNotMatch(text(), /Search everything/); }, { app: { ...APP, createdAt: iso(NOW - 60_000) } });
  await observe(() => page([], { kept_since: iso(NOW - 6.9 * 86_400_000) }), async ({ text, press, asked }) => {
    assert.match(text(), /No output in this time\./);
    await press(/^Search everything kept$/);
    assert.ok(Math.abs(Date.parse(searches(asked).at(-1)!.get('since')!) - (NOW - 7 * 86_400_000)) < 5000);
    assert.match(text(), /Kept since/);
  });
});

test('a line opens to its VM, release and trace, and to what happened around it; several VMs can be told apart', async () => {
  await observe(() => page([line(1, { trace: 'ab'.repeat(16) }), line(2, { vm: OLD, release: 1 })]), async ({ node, asked, press, text }) => {
    assert.deepEqual([...node.querySelectorAll('.ob-vm option')].map((o: any) => o.textContent), ['All VMs', 'AAAAA1 (#2)', 'AAAAB2 (#1)']);
    assert.deepEqual([...node.querySelectorAll('.ob-vm optgroup')].map((o: any) => o.getAttribute('label')), ['Running', 'Retired']);
    const time = node.querySelectorAll('.ob-line button');
    await act(async () => time[1].click());
    assert.match(text(), /B2 retired/); assert.match(text(), /Release#1/);
    await act(async () => time[0].click());
    assert.match(text(), /A1 running/); assert.equal(node.querySelector('.ob-detail a').getAttribute('href'), '#apps/app_1/deployments/dpl_2');
    await press(/^30 seconds around it$/);
    const q = searches(asked).at(-1)!, t = NOW - 1000;
    assert.deepEqual([q.get('since'), q.get('until'), q.get('vm')], [iso(t - 30_000), iso(t + 30_000), VM]);
    await press(/^Clear the picked time$/);
    await act(async () => node.querySelector('.ob-line button').click()); await press(/^Only this trace$/);
    assert.equal(searches(asked).at(-1)!.get('trace'), 'ab'.repeat(16)); assert.match(text(), /trace abababab/);
  });
});

test('a search that is too broad says so and is not repeated by itself', async () => {
  await observe(() => { throw refused(400, 'too_broad'); }, async ({ text, polls, asked }) => {
    assert.match(text(), /Pick a shorter time/); await wait(20);
    assert.deepEqual([polls.length, searches(asked).length], [0, 1]);
  });
});

test('two reads at once, and the others wait; one that is given up leaves its place', async () => {
  const open: Array<ReturnType<typeof held>> = [];
  let now = 0, most = 0;
  const api = { get: async (p: string) => { const h = held(); open.push(h); most = Math.max(most, ++now); try { return await h.promise; } finally { now--; } } };
  const gone = new AbortController(), settle = () => new Promise((r) => setTimeout(r, 0));
  const reads = [readSaved(api, '1'), readSaved(api, '2'), readSaved(api, '3', gone.signal), readSaved(api, '4')], third = reads[2].catch((e) => e.name);
  await settle(); assert.equal(open.length, AT_ONCE);
  gone.abort(); assert.equal(await third, 'AbortError');
  const first = assert.rejects(reads[0]); await open[0].fail(refused(500)); await first; await settle();
  assert.equal(open.length, 3, 'a read that failed lets the next one in'); await open[1].answer('b'); await open[2].answer('d');
  assert.deepEqual([await reads[1], await reads[3], most], ['b', 'd', 2]);
  const last = readSaved(api, '5'); await settle(); await open[3].answer('e'); assert.equal(await last, 'e', 'and nothing is left taken');
  const order: string[] = [], slow = { get: async (p: string) => { order.push(p); await settle(); } };
  await Promise.all(['a', 'b', 'c', '/logs/search'].map((p) => readSaved(slow, p))); assert.deepEqual(order, ['/logs/search', 'a', 'b', 'c'], 'the lines go first, whoever asked before');
});

test('a busy API is asked again after the time it says, and not without end; one that is down as often as it was asked to', async () => {
  let n = 0;
  const api = (status: number) => ({ get: async () => { n++; throw refused(status, '', { retryAfter: 0.01 }); } });
  await assert.rejects(readSaved(api(429), 'x')); assert.equal(n, 10);
  n = 0; await assert.rejects(readSaved(api(503), 'x')); assert.equal(n, 1);
  n = 0; await assert.rejects(readSaved(api(503), 'x', undefined, 3)); assert.equal(n, 3);
  n = 0; await assert.rejects(readSaved({ get: async () => { n++; throw refused(500); } }, 'x', undefined, 3)); assert.equal(n, 1);
});

test('a read that was sent keeps its place until it ends, also when nobody wants it any more; one that hangs gives it up', async () => {
  const open = new Map<string, ReturnType<typeof held>>(), settle = () => new Promise((r) => setTimeout(r, 0)), left = [new AbortController(), new AbortController(), new AbortController()];
  const api = { get: (p: string) => { const h = held(); open.set(p, h); return h.promise.finally(() => open.delete(p)); } };
  const old = left.map((c, i) => readSaved(api, `old ${i}`, c.signal).catch((e) => e.name));
  await settle(); left.forEach((c) => c.abort());
  assert.deepEqual(await Promise.all(old), ['AbortError', 'AbortError', 'AbortError'], 'whoever asked does not wait for it');
  const next = readSaved(api, 'new'); await settle();
  assert.deepEqual([...open.keys()], ['old 0', 'old 1'], 'the API can still be at both, and the third was never sent');
  await open.get('old 1')!.answer('late'); await settle(); assert.deepEqual([...open.keys()], ['old 0', 'new']);
  await open.get('old 0')!.fail(refused(503)); await open.get('new')!.answer('yes'); assert.equal(await next, 'yes');

  const timeout = AbortSignal.timeout, over: AbortController[] = [];
  AbortSignal.timeout = () => { const c = new AbortController(); over.push(c); return c.signal; };
  try {
    const stalled = ['x', 'y'].map((p) => readSaved(api, p).catch((e) => problemOf(e).kind)), after = readSaved(api, 'z');
    await settle(); assert.deepEqual([...open.keys()], ['x', 'y']);
    over.forEach((c) => c.abort(new DOMException('', 'TimeoutError')));
    assert.deepEqual(await Promise.all(stalled), ['down', 'down']); assert.ok(open.has('z')); await open.get('z')!.answer('at last'); assert.equal(await after, 'at last');
  } finally { AbortSignal.timeout = timeout; }
});

test('a read that throws at once frees its place like any other', async () => {
  for (let i = 0; i < 3; i++) await assert.rejects(readSaved({ get: () => { throw refused(500); } }, 'x'));
  assert.equal(await Promise.race([readSaved({ get: async () => 'read' }, 'y'), new Promise((r) => setTimeout(r, 200, 'still waiting'))]), 'read');
});

test('quick changes of the search: two reads at most, those between are never sent, and what comes late is thrown away', async () => {
  const open = new Map<string, (lines: any) => void>(), sent: string[] = [];
  let most = 0;
  const search = (q: URLSearchParams) => new Promise((go) => { const id = q.get('level') ?? q.get('q') ?? 'first'; sent.push(id); open.set(id, (l) => { open.delete(id); go(page([l])); }); most = Math.max(most, open.size); });
  const end = (id: string, l: any) => act(async () => { open.get(id)!(l); await new Promise((r) => setTimeout(r, 0)); });
  await observe(search, async ({ node, type, press }) => {
    for (const q of ['one', 'two', 'three']) { await type('Search logs', q); await wait(350); }
    await press(/^Errors$/); await wait(20);
    assert.deepEqual([sent, texts(node)], [['first', 'one'], []]);
    await end('first', line(1)); assert.deepEqual([sent, texts(node)], [['first', 'one', 'error'], []]);
    await end('error', line(2)); await end('one', line(3)); assert.deepEqual([texts(node), most], [['line 2'], 2]);
  });
});

test('while the API is busy with someone else the page says nothing of it: it is loading at first, and then keeps what it has', LONG, async () => {
  let busy = 2;
  const search = (q: URLSearchParams) => { if (busy-- > 0) throw refused(429, 'too_many', { retryAfter: 0.1 }); return q.get('tail') ? { lines: [line(0)], tail: 'b' } : page([line(1)], { tail: 'a' }); };
  await observe(search, async ({ node, text, press }) => {
    assert.match(text(), /Searching/); assert.doesNotMatch(text(), /too many|again/i);
    await wait(400); assert.deepEqual(texts(node), ['line 1']);
    await press(/^Live$/); busy = 3; await wait(2200);
    assert.deepEqual(texts(node), ['line 1']); assert.doesNotMatch(text(), /too many|again/i);
    await wait(500); assert.deepEqual(texts(node), ['line 0', 'line 1']);
  });
});

test('reading further back waits for a busy API instead of giving up', async () => {
  let busy = 2;
  await observe((q) => { if (!q.get('cursor')) return page([line(1)], { older: 'a' }); if (busy-- > 0) throw refused(429, '', { retryAfter: 0.01 }); return page([line(2)]); }, async ({ node, press, toasts }) => {
    await press(/^(Search before|Show earlier)/); await wait(100);
    assert.deepEqual([texts(node), toasts], [['line 1', 'line 2'], []]);
  });
});

test('a download asks for what is left only, and stops at its lines or its bytes', async () => {
  const asked: number[] = [];
  let n = 0;
  const pages = async (_: string | null, limit: number) => { asked.push(limit); return logPage(page(Array.from({ length: Math.min(limit, 700) }, () => line(++n)), { older: 'more' })); };
  const most = await readBack(pages, { lines: 1500, bytes: 1e9 });
  assert.deepEqual([asked, most.lines.length, most.cut], [[1000, 800, 100], 1500, 'lines']);
  const one = new TextEncoder().encode(logText([logPage(page([line(1, { text: 'ä'.repeat(100) })])).lines[0]])).length;
  let k = 0;
  const bytes = await readBack(async () => logPage(page(Array.from({ length: 10 }, () => line(1, { id: `x${k++}`, text: 'ä'.repeat(100) })), { older: 'more' })), { lines: 1000, bytes: one * 25 });
  assert.deepEqual([bytes.lines.length, bytes.cut], [25, 'bytes']);
  assert.deepEqual((await readBack(async () => logPage(page([line(1)])))).cut, null);
});

test('an API that cannot search is not asked again, and shows the VM\'s own log; one that broke is asked by hand', async () => {
  await observe(() => { throw refused(501); }, async ({ text, polls, asked }) => { assert.match(text(), /from inside the VM/); await wait(20); assert.deepEqual([polls.filter(Boolean).length <= 1, searches(asked).length], [true, 1]); });
  let broke = true;
  await observe(() => { if (broke) throw refused(500, 'boom'); return page([line(1)]); }, async ({ node, text, press, asked }) => {
    assert.match(text(), /could not be loaded/); await wait(20); assert.equal(searches(asked).length, 1);
    broke = false; await press(/^Try again$/); assert.deepEqual(texts(node), ['line 1']);
  });
});

test('while its VM runs the log inside it is always at hand, first of all when nothing was saved yet', async () => {
  await observe(() => page([]), async ({ node, text, press }) => {
    assert.match(text(), /No output yet\./); assert.ok(node.querySelector('.ob-none button'));
    await press(/^The VM’s own log$/); assert.match(text(), /from inside the VM/);
  }, { app: { ...APP, createdAt: iso(NOW - 60_000) } });
  await observe(() => page([line(1)]), async ({ button }) => { button(/^The VM’s own log$/); });});

test('new lines go on top once, a late one where its time is, and past the most it holds the oldest go', () => {
  const p = logPage(page([line(5), line(9)], { older: 'c' }));
  const fresh = newLines({ lines: [line(9), line(7), line(3), line(1)] }, p.lines);
  assert.deepEqual(fresh.map((l) => l.id), ['l1', 'l3', 'l7'], 'newest first, without the one it has');
  const now = withNewer(p, fresh);
  assert.deepEqual([now.lines.map((l) => l.id), now.cutAt, now.older], [['l1', 'l3', 'l5', 'l7', 'l9'], undefined, 'c']);
  const cut = withNewer(p, fresh, 3);
  assert.deepEqual([cut.lines.map((l) => l.id), cut.cutAt], [['l1', 'l3', 'l5'], cut.lines[2].t]);
  const out = withNewer({ ...p, from: NOW - 4000 }, fresh, 3);
  assert.deepEqual([out.cutAt, out.older], [undefined, null], 'what went is from before the time that was asked for');
  const wait = withWaiting(fresh, newLines({ lines: [line(6), line(0)] }, fresh), 4);
  assert.deepEqual([wait.fresh.map((l) => l.id), wait.over], [['l0', 'l1', 'l3', 'l6'], true]); assert.equal(withWaiting(fresh, [], 3).over, false);
});

test('past the most it holds, reading back goes on where the search stopped if a late line is from before that', () => {
  const shown = logPage(page([line(1), line(2)], { older: 'c', searched_to: iso(NOW - 2000) })), now = withNewer(shown, newLines({ lines: [line(9), line(8)] }, shown.lines), 3);
  assert.deepEqual([now.lines.map((l) => l.id), now.cutAt, now.older], [['l1', 'l2', 'l8'], undefined, 'c'], 'from the late line on, those between would never be read');
});

test('following, with late lines and more of them than it holds: whatever came in can be read, in any order of reading', () => {
  let seed = 7;
  const any = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let run = 0; run < 300; run++) {
    const all: any[] = [], SIZE = 4, MAX = 9, come = (from: number, n: number) => { const new_ = Array.from({ length: n }, () => line(any(3) ? any(from) : any(60), { id: `n${all.length}-${any(1e9)}` })); all.push(...new_); return new_; };
    // What the API answers for a time that ends at `to`, after `after`.
    const read = (to: string, after = '') => {
      const place = (l: any) => l.t + l.id, left = all.filter((l) => l.t <= to && (!after || place(l) < after)).sort((a, b) => (place(a) < place(b) ? 1 : -1)), lines = left.slice(0, SIZE), last = lines.at(-1);
      return logPage(page(lines, { older: left.length > SIZE ? place(last) : null, searched_to: left.length > SIZE ? last.t : iso(NOW - 3_600_000) }));
    };
    come(60, any(12));
    let shown = { ...read(iso(NOW)), from: NOW - 3_600_000 }, fresh: any[] = [];
    const take = () => { if (fresh.length) shown = withNewer(shown, fresh, MAX) as typeof shown; fresh = []; };
    const back = () => { shown = withOlder(shown, shown.cutAt ? read(iso(shown.cutAt)) : read(iso(NOW), shown.older!)) as typeof shown; };
    for (let i = any(12); i > 0; i--) {
      const what = any(3);
      if (what === 0) { fresh = withWaiting(fresh, newLines({ lines: come(1 + any(30), any(6)).sort((a, b) => (a.t < b.t ? -1 : 1)) }, [...fresh, ...shown.lines]), MAX).fresh; if (!shown.lines.length) take(); }
      else if (what === 1) take();
      else if (shown.cutAt || shown.older) back();
    }
    take(); for (let i = 0; (shown.cutAt || shown.older) && i < 200; i++) back();
    assert.deepEqual(shown.lines.map((l) => l.id).sort(), all.map((l) => l.id).sort(), `run ${run}`);
  }
});

test('a late line that waited while an older page brought it as well is there once, and takes no room', () => {
  const shown = logPage(page([line(5), line(9)], { older: 'c' })), waiting = newLines({ lines: [line(12), line(1)] }, shown.lines);
  const now = withNewer(withOlder(shown, logPage(page([line(12), line(15)]))), waiting, 5);
  assert.deepEqual([now.lines.map((l) => l.id), now.cutAt], [['l1', 'l5', 'l9', 'l12', 'l15'], undefined]);
});

test('Live starts with a new search, adds what comes in, and waits while a line is open; Pause stops asking', LONG, async () => {
  const tails: string[] = [];
  let n = 100;
  const search = (q: URLSearchParams) => {
    const tail = q.get('tail');
    if (!tail) return page([line(100)], { tail: 'a' });
    tails.push(tail); n--;
    return { lines: [line(n + 1), line(n)], tail: `t${n}`, more: true, skipped: false };
  };
  await observe(search, async ({ node, asked, press, text, button }) => {
    assert.equal(searches(asked).length, 1); await wait(50);
    await press(/^Live$/); assert.equal(searches(asked).length, 2, 'the lines since the page was opened');
    await wait(2100);
    assert.deepEqual(texts(node).slice(0, 2), ['line 99', 'line 100']); assert.equal(tails[0], 'a');
    await act(async () => node.querySelector('.ob-line button').click());
    const shown = texts(node).length;
    await wait(600);
    assert.equal(texts(node).length, shown, 'nothing moves under the open line'); assert.match(text(), /\d new/); assert.equal(tails[1], 't99');
    await act(async () => button(/^\d+ new$/).click());
    assert.ok(texts(node).length > shown); assert.equal(node.querySelector('.ob-detail'), null); assert.equal(new Set(texts(node)).size, texts(node).length, 'no line twice');
    await press(/^Pause$/); const was = tails.length; await wait(600);
    assert.ok(tails.length <= was + 1, 'it asks no more'); assert.ok(searches(asked).every((q) => !(q.get('tail') && q.get('since'))));
  });
});

test('too far behind, it searches again; a store that goes down is asked again later', LONG, async () => {
  let step = 0;
  const search = (q: URLSearchParams) => {
    if (!q.get('tail')) return page([line(50 - step)], { tail: 'a', older: 'o' });
    step++;
    if (step === 1) return { lines: [line(3)], tail: 'b', more: false, skipped: true };
    throw refused(503, '', { retryAfter: 20 });
  };
  await observe(search, async ({ node, text, press, polls, button }) => {
    await press(/^Live$/); await wait(2100);
    assert.deepEqual(texts(node), ['line 49'], 'a new search, in place of a hole'); assert.match(text(), /skipped to now/); button(/^(Search before|Show earlier)/);
    await wait(2100);
    assert.match(text(), /not available right now/); assert.deepEqual(texts(node), ['line 49']); assert.ok(polls.length > 0);
    await press(/^Pause$/); await press(/^Errors$/); assert.doesNotMatch(text(), /skipped to now/, 'another search has skipped nothing');
  });
});

test('while the store is down it is asked ever more rarely, once a minute in the end, until a read succeeds; Try again asks at once', LONG, async () => {
  let down = true;
  const search = (q: URLSearchParams) => { if (down) throw refused(503, '', { retryAfter: 15 }); return q.get('tail') ? { lines: [], tail: 'b' } : page([line(1)], { tail: 'a' }); };
  await observe(search, async ({ node, asked, text, press, polls }) => {
    const waits = async (times: number) => { const all = [polls.at(-1)!.ms]; while (all.length < times) { await act(async () => polls.at(-1)!()); all.push(polls.at(-1)!.ms); } return all.map((t) => t / 1000); };
    assert.deepEqual(await waits(5), [15, 30, 60, 60, 60]); assert.match(text(), /Saved logs are not available right now/);
    const n = searches(asked).length; await press(/^Try again$/); assert.deepEqual([searches(asked).length, polls.at(-1)!.ms], [n + 1, 60_000]);
    down = false; await press(/^Try again$/); assert.deepEqual(texts(node), ['line 1']); assert.doesNotMatch(text(), /not available/);
    await press(/^Live$/); down = true; await wait(2100);
    assert.deepEqual(await waits(4), [15, 30, 60, 60], 'following it as well');
    down = false; await act(async () => polls.at(-1)!()); down = true; await wait(2100); assert.deepEqual(await waits(2), [15, 30], 'it had answered');
  });
});

test('a line read again after a day is there twice, each a row of its own; one read again sooner is there once', async () => {
  const DAY = 86_400_000, twice = (ago: number) => line(1, { id: 'same', t: iso(NOW - ago) }), first = logPage(page([twice(1000), line(5)], { older: 'c' }));
  assert.deepEqual(withOlder(first, logPage(page([line(5), twice(1000), twice(DAY + 2000)]))).lines.map((l) => NOW - l.t), [1000, 5000, DAY + 2000]);
  assert.deepEqual(withOlder(first, logPage(page([twice(60_000), line(9)]))).lines.map((l) => l.id), ['same', 'l5', 'l9'], 'what is followed can have come with another time than the search gives it');
  const file = [page([twice(1000)], { older: 'c' }), page([twice(1000), twice(DAY + 2000)])].map(logPage); assert.equal((await readBack(async () => file.shift()!)).lines.length, 2);
  assert.deepEqual(newLines({ lines: [twice(0)] }, [...first.lines, logPage(page([twice(3 * DAY)])).lines[0]]), [], 'while it is followed the same id is the same line, whenever it was read');
  const late = logPage(page([twice(0)])).lines, old = withOlder(first, logPage(page([twice(3 * DAY)])));
  assert.deepEqual(withNewer({ ...old, lines: old.lines.slice(1) }, late).lines.map((l) => NOW - l.t), [0, 5000, 3 * DAY], 'one that waits is not the one of days ago that was read meanwhile');
  const days = { ...old, lines: old.lines.slice(1) };
  assert.equal(withAgain(days, [], logPage(page([twice(0)]))).fresh.length, 1, 'nor is one that a second look finds');
  assert.equal(withAgain(first, [], logPage(page([twice(60_000), line(5)]))).fresh.length, 0);
  await observe(() => page([twice(1000), twice(DAY + 2000)]), async ({ node }) => {
    assert.equal(texts(node).length, 2);
    await act(async () => node.querySelectorAll('.ob-line button')[1].click()); assert.equal(node.querySelectorAll('.ob-detail').length, 1, 'only the one that was pressed opens');
  });
});

test('no lines so far is not no lines: it says how far back it looked, and how many there are only at the end', async () => {
  const back = [page([], { older: 'b', searched_to: iso(NOW - 2 * 3_600_000) }), page([])];
  await observe((q) => (q.get('cursor') ? back.shift() : page([], { older: 'a', searched_to: iso(NOW - 1_800_000) })), async ({ text, press }) => {
    assert.match(text(), /Nothing back to \d\d:\d\d\./); assert.doesNotMatch(text(), /0 lines/);
    await press(/^Keep searching$/); assert.match(text(), /Nothing back to/); assert.doesNotMatch(text(), /0 lines/);
    await press(/^Keep searching$/); assert.match(text(), /0 lines/);
  });
});

test('an API that no longer takes the place Live was at is searched anew, and followed from there; if it takes none, that is said', LONG, async () => {
  let refuse = 1, n = 0;
  const search = (q: URLSearchParams) => { if (!q.get('tail')) return page([line(1)], { tail: `t${++n}` }); if (refuse-- > 0) throw refused(400, 'bad_request'); return { lines: [line(0)], tail: 'next' }; };
  await observe(search, async ({ node, asked, press, text, button }) => {
    await press(/^Live$/); await wait(2100);
    assert.doesNotMatch(text(), /could not be loaded/); button(/^Pause$/); assert.equal(n, 3, 'one more search'); assert.equal(searches(asked).at(-1)!.get('tail'), null);
    await wait(2100); assert.equal(searches(asked).at(-1)!.get('tail'), 't3'); assert.deepEqual(texts(node), ['line 0', 'line 1']);
    refuse = Infinity; await wait(2100); await wait(2100); assert.match(text(), /could not be loaded/); assert.equal(n, 4, 'and no more than one');
  });
});

test('picking a moment stops Live, and an API that cannot follow does not offer it', async () => {
  await observe(() => page([line(1)], { tail: 'a' }), async ({ node, press, button }) => {
    await press(/^Live$/); button(/^Pause$/);
    await act(async () => node.querySelector('.ob-line button').click()); await press(/^30 seconds around it$/);
    button(/^Live$/);
  });
  await observe(() => page([line(1)]), async ({ node }) => assert.ok(![...node.querySelectorAll('button')].some((b: any) => b.textContent === 'Live')));
});

test('more lines than it holds came in behind an open one: it says so, and they are read from where they went, in the time first asked for', LONG, async () => {
  let n = 0;
  const search = (q: URLSearchParams) => (q.get('tail') ? { lines: Array.from({ length: n < 2500 ? 500 : 0 }, () => ({ ...line(0), id: `x${++n}`, t: iso(NOW + n), text: `new ${n}` })), tail: `t${n}`, more: n < 2500, skipped: false }
    : page([line(1)], { tail: q.get('until') ? null : 'a' }));
  await observe(search, async ({ node, asked, press, text, button }) => {
    await press(/^Live$/); await act(async () => node.querySelector('.ob-line button').click());
    await wait(3400);
    assert.equal(n, 2500); assert.match(text(), /2,000 new/); assert.match(text(), /skipped to now/); assert.deepEqual(texts(node), ['line 1'], 'the open line stays');
    const began = searches(asked)[1].get('since');
    await act(async () => button(/^2,000 new$/).click()); await press(/^Pause$/); await press(/^Show earlier lines$/);
    const back = searches(asked).at(-1)!;
    assert.deepEqual([back.get('since'), back.get('until')], [began, iso(NOW + 501)]);
  });
});

test('behind the VM\'s own log nothing is followed, and what was looked for is still there after it', LONG, async () => {
  await observe((q) => (q.get('tail') ? { lines: [], tail: 'b', more: false } : page([line(1)], { tail: 'a' })), async ({ asked, press, text, button }) => {
    await press(/^Errors$/); await press(/^Live$/); await press(/^The VM’s own log$/);
    assert.match(text(), /from inside the VM/);
    const was = searches(asked).length; await wait(2300); assert.equal(searches(asked).length, was);
    await press(/^Saved logs$/); button(/^Pause$/); assert.equal(searches(asked).at(-1)!.get('level'), 'error');
  });
});

const bucket = (n: number, info = 0, warn = 0, error = 0, step = 60_000) => ({ t: iso((Math.floor(NOW / step) - n) * step), info, warn, error });
/** As the API answers: every bucket of the time, whether or not a line is in it. */
const summary = { step_s: 60, buckets: Array.from({ length: 48 }, (_, i) => (i === 38 ? bucket(9, 300, 2, 1) : i === 44 ? bucket(3, 40, 5, 10) : bucket(47 - i))), total: 358, vms: [{ id: VM, release: 2, last_at: iso(NOW) }, { id: OLD, release: 1, last_at: iso(NOW - 1e6) }] };

const HOUR: [number, number] = [NOW - 3_600_000, NOW];

test('the count is over every level, and its bars are those the API answers with', () => {
  const q = Object.fromEntries(new URL(countsPath('app_1', { q: 'x', level: 'error', vm: VM, trace: '' }, NOW - 3_600_000, NOW), 'http://x').searchParams);
  assert.deepEqual(q, { since: iso(NOW - 3_600_000), until: iso(NOW), q: 'x', vm: VM }, 'and no limit, which it does not know');
  assert.equal(new URL(countsPath('app_1', NO_FILTER, NOW, null), 'http://x').searchParams.get('until'), null);
  const c = logCounts(summary, HOUR);
  assert.deepEqual([c.bars.length, c.step, c.bars.map((b) => iso(b.t))], [48, 60_000, summary.buckets.map((b) => b.t)]);
  assert.deepEqual([linesIn(c.bars, ''), linesIn(c.bars, 'warn'), linesIn(c.bars, 'error')], [358, 18, 11]);
  assert.deepEqual(logCounts({}, HOUR).bars, []);
  const some = logCounts({ ...summary, missing: [{ since: summary.buckets[10].t, until: summary.buckets[12].t }] }, HOUR);
  assert.deepEqual(some.bars.flatMap((b, i) => (b.part ? [i] : [])), [10, 11], 'a time that was left out is not a quiet one');
});

test('the first and the last bar pick no more than they counted: the time that was asked for ends inside them', async () => {
  const c = logCounts({ step_s: 60 }, [90_000, 200_000]), bar = (t: number) => ({ t, info: 1, warn: 0, error: 0, part: false });
  assert.deepEqual([60_000, 120_000, 180_000, 240_000].map((t) => barSpan(c, bar(t))), [[90_000, 119_999], [120_000, 179_999], [180_000, 200_000], [240_000, 299_999]]);
  const first = NOW - 3_600_000 - 100_000;
  await observe(() => page([line(1)], { older: 'c' }), async ({ node, asked }) => {
    await wait(20); const counted = asked.map((p) => new URL(p, 'http://x')).find((u) => u.pathname.endsWith('/logs/summary'))!.searchParams.get('since');
    await act(async () => node.querySelector('.ob-bars button').click());
    assert.deepEqual([searches(asked).at(-1)!.get('since'), searches(asked).at(-1)!.get('until')], [counted, iso(first + 299_999)]);
  }, { summary: () => ({ ...summary, step_s: 300, buckets: [{ t: iso(first), info: 3, warn: 0, error: 0 }] }) });
});

test('30 days show the days that are kept: yesterday\'s lines are in a bar, and the bar picks its own time', async () => {
  const H6 = 21_600_000, days = { ...summary, step_s: H6 / 1000, buckets: Array.from({ length: 31 }, (_, i) => bucket(30 - i, i === 26 ? 70 : 0, 0, 0, H6)) };
  await observe(() => page([line(1)], { older: 'c' }), async ({ node, text, press, asked }) => {
    await press(/^30d$/); await wait(20); assert.match(text(), /70 lines/);
    const bars = [...node.querySelectorAll('.ob-bars button')] as any[]; assert.equal(bars.length, 31);
    await act(async () => bars[26].click());
    const t = Date.parse(days.buckets[26].t); assert.deepEqual([searches(asked).at(-1)!.get('since'), searches(asked).at(-1)!.get('until')], [iso(t), iso(t + H6 - 1)]);
  }, { summary: () => days });
});

test('counts that could not be read again say of when they are, and are no total any more', async () => {
  let counted = 0;
  await observe((q) => (q.get('tail') ? { lines: [], tail: 'b' } : page([line(1), line(2)], { older: 'c', tail: 'a' })), async ({ node, text, press }) => {
    await wait(20); assert.match(text(), /358 lines, newest first/);
    await press(/^Live$/); await says(text, /Newest 2 lines/);
    assert.match(text(), /Counted at \d\d:\d\d/); assert.doesNotMatch(text(), /358 lines/); assert.ok(node.querySelector('.ob-bars[data-stale]'));
  }, { summary: () => { if (counted++) throw refused(503); return summary; } });
});

test('the bars say how many lines match, by level, without asking again; one of them picks its time', async () => {
  let counted = 0;
  await observe(() => page([line(1)], { older: 'c', tail: 'a' }), async ({ node, text, press, asked, button }) => {
    await wait(20); assert.match(text(), /358 lines/);
    await press(/^Errors$/); assert.match(text(), /11 lines/); assert.equal(counted, 1);
    await press(/^Live$/); assert.equal(counted, 2, 'following, the count is kept up');
    const bars = [...node.querySelectorAll('.ob-bars button')] as any[], bar = bars.find((b) => /15 warnings|55 lines/.test(b.getAttribute('aria-label')))!;
    assert.match(bar.getAttribute('aria-label'), /^\d\d:\d\d:\d\d to (\w+ \d+ )?\d\d:\d\d:\d\d: 55 lines, 5 warnings, 10 errors$/); assert.equal(bar.children.length, 3);
    assert.equal(bars.filter((b) => b.tabIndex === 0).length, 1, 'one stop for the Tab key');
    await act(async () => bar.focus()); assert.match(text(), /55 lines, 5 warnings/);
    await act(async () => bar.click());
    const q = searches(asked).at(-1)!, t = Date.parse(bucket(3, 0).t);
    assert.deepEqual([q.get('since'), q.get('until'), q.get('level')], [iso(t), iso(t + 59_999), 'error']); button(/^Live$/);
  }, { summary: () => { counted++; return summary; } });
});

test('the lines and their counts are of one time, and move on together', LONG, async () => {
  const real = Date.now, H = 3_600_000;
  let late = 0;
  Date.now = () => real() + late;
  try {
    await observe((q) => page([line(1)], { older: 'c', tail: 'a' }), async ({ node, asked, press }) => {
      const back = async () => { await act(async () => { (globalThis as any).document.dispatchEvent(new (globalThis as any).window.Event('visibilitychange')); }); await wait(30); };
      /** Since when the lines are, and from when to when the counts, in ms. */
      const times = () => {
        const count = asked.filter((p) => p.includes('/logs/summary')).map((p) => new URL(p, 'http://x').searchParams).at(-1)!, t = (v: string | null) => v && Date.parse(v);
        return { lines: t(searches(asked).filter((q) => q.get('since')).at(-1)!.get('since')) as number, from: t(count.get('since')), to: t(count.get('until')) };
      };
      await wait(20); const first = times(); assert.deepEqual([first.from, first.to], [first.lines, first.lines + H]);
      await act(async () => node.querySelector('.ob-line button').click()); late = H; await back();
      assert.deepEqual(times(), first, 'who has a line open keeps the time it is of, and the counts are of the same');
      await act(async () => node.querySelector('.ob-line button').click()); await back();
      const second = times(); assert.ok(second.lines >= first.lines + H); assert.deepEqual([second.from, second.to], [second.lines, second.lines + H], 'back at the top both move on');
      late = 2 * H; await press(/^Errors$/); await wait(30);
      const third = times(); assert.ok(third.lines >= second.lines + H); assert.deepEqual([third.from, third.to], [third.lines, third.lines + H], 'another search does it too');
      await press(/^Live$/); await wait(30); const live = times(); assert.deepEqual([live.from, live.to], [live.lines, null], 'following, up to now');
      late = 3 * H; await back(); assert.deepEqual(times(), live, 'it goes back as far as the lines do');
      await press(/^Pause$/); await wait(30); const paused = times(); assert.deepEqual([paused.from, paused.lines], [live.lines, live.lines]); assert.ok(paused.to, 'and no longer up to now');
    }, { summary: () => summary });
  } finally { Date.now = real; }
});

test('a line that is printed while the page is read is no reason to count again; a clock that is behind the lines\' is', async () => {
  const ends = (asked: string[]) => asked.filter((p) => p.includes('/logs/summary')).map((p) => Date.parse(new URL(p, 'http://x').searchParams.get('until')!));
  await observe((q) => page(q.get('level') ? [line(9, { level: 'error' })] : [{ ...line(1), t: iso(Date.now() + 2000) }]), async ({ node, asked, press }) => {
    await wait(20); await press(/^Errors$/); await wait(20); assert.deepEqual([texts(node), ends(asked).length], [['line 9'], 1]);
  }, { summary: () => summary });
  const ahead = Date.now() + 90_000;
  await observe(() => page([{ ...line(1), t: iso(ahead) }]), async ({ asked }) => { await wait(20); assert.equal(ends(asked).at(-1), ahead, 'up to the newest of them'); }, { summary: () => summary });
});

test('a time that is missing is by the minute, however long a bar is: the bars it is in say so, and no other', () => {
  const H6 = 21_600, at = (i: number) => 4 * H6 * 1000 + i * H6 * 1000, buckets = Array.from({ length: 6 }, (_, i) => ({ t: iso(at(i)), info: 1, warn: 0, error: 0 }));
  const minutes = (from: number, n = 1) => ({ since: iso(from), until: iso(from + n * 60_000) });
  const parts = (missing: any[]) => logCounts({ step_s: H6, buckets, missing }, [at(0), at(6)]).bars.flatMap((b, i) => (b.part ? [i] : []));
  assert.deepEqual([parts([minutes(at(1) + 3_600_000)]), parts([minutes(at(3) - 60_000)]), parts([minutes(at(3) - 60_000, 2)]), parts([])], [[1], [2], [2, 3], []]);
  assert.deepEqual(parts(Array.from({ length: 100 }, (_, i) => minutes(at(4) + i * 180_000))), [4], 'a hundred of them in one bar');
});

test('a search that is not counted says why, as the API puts it: no bars, and no number that is not known', async () => {
  const why = 'A search by text is not counted for an app that has secrets.', none = { step_s: 60, not_counted: why, buckets: [], total: null, missing: [], uncertain_before: iso(NOW - 1_200_000), vms: [{ id: OLD, release: 1, last_at: iso(NOW) }] };
  const lines = [line(1), line(2)];
  await observe((q) => page(q.get('q') === 'nope' ? [] : lines, { older: q.get('q') === 'some' ? 'c' : null }), async ({ node, text, type }) => {
    await wait(20); assert.match(text(), /358 lines/); assert.doesNotMatch(text(), /not counted/);
    const find = async (q: string) => { await type('Search logs', q); await wait(350); await wait(20); assert.deepEqual([text().split(why).length, node.querySelector('.ob-bars')], [2, null], q); };
    await find('some'); assert.match(text(), /Newest 2 lines/); assert.deepEqual(texts(node), ['line 1', 'line 2']); assert.match(node.querySelector('.ob-vm').textContent, /AAAAB2/, 'its VMs are known all the same');
    await find('all'); assert.match(text(), /2 lines, newest first/);
    await find('nope'); assert.match(text(), /No lines match/); assert.doesNotMatch(text(), /0 lines/);
    assert.doesNotMatch(text(), /too low/);
    await type('Search logs', ''); await wait(20); assert.match(text(), /358 lines/); assert.doesNotMatch(text(), /not counted/);
  }, { summary: (q) => (q.get('q') ? none : { ...summary, not_counted: null }) });
});

test('once a search by text was not counted, the next one shows no bars while that is asked', async () => {
  const slow = held(), none = { step_s: 60, not_counted: 'Not counted here.', buckets: [], total: null, missing: [], vms: [] };
  await observe(() => page([line(1)]), async ({ node, text, type }) => {
    await type('Search logs', 'one'); await wait(350); await wait(20); assert.match(text(), /Not counted here\./);
    await type('Search logs', 'two'); await wait(350); await wait(20); assert.match(text(), /Not counted here\./); assert.equal(node.querySelector('.ob-bars'), null);
    await slow.answer(none);
  }, { summary: (q) => (q.get('q') === 'two' ? slow.promise : q.get('q') ? none : summary) });
});

test('counts that cannot be read are asked for ever more rarely, once a minute in the end', async () => {
  let down = true;
  await observe(() => page([line(1)]), async ({ text, polls }) => {
    const waits = [polls.at(-1)!.ms]; while (waits.length < 4) { await act(async () => polls.at(-1)!()); waits.push(polls.at(-1)!.ms); }
    assert.deepEqual(waits, [15_000, 30_000, 60_000, 60_000]);
    down = false; await act(async () => polls.at(-1)!()); assert.match(text(), /358 lines/);
  }, { summary: () => { if (down) throw refused(503, '', { retryAfter: 15 }); return summary; } });
});

test('a VM that printed nothing on this page can still be picked, with its release, and stays once it is', async () => {
  await observe(() => page([line(1)]), async ({ node }) => {
    await wait(20);
    const options = () => [...node.querySelectorAll('.ob-vm option')].map((o: any) => o.textContent);
    assert.deepEqual(options(), ['All VMs', 'AAAAA1 (#2)', 'AAAAB2 (#1)']);
    const vm = node.querySelector('.ob-vm select, select.ob-vm');
    await act(async () => { vm.value = OLD; vm.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
    await wait(20); assert.deepEqual(options(), ['All VMs', 'AAAAA1 (#2)', 'AAAAB2 (#1)']);
  }, { summary: (q) => (q.get('vm') ? { ...summary, vms: [summary.vms[1]] } : summary) });
});

test('counts that may be too low say so, quietly: the bars and the total stay', async () => {
  await observe(() => page([line(1)], { older: 'c' }), async ({ node, text }) => {
    await wait(20); assert.match(text(), /358 lines/); assert.match(text(), /Counts before \d\d:\d\d may be too low/); assert.equal(node.querySelectorAll('.ob-bars button').length, 48);
  }, { summary: () => ({ ...summary, uncertain_before: iso(NOW - 1_200_000) }) });
});

test('without a count the lines are there all the same', async () => {
  await observe(() => page([line(1)]), async ({ node, text }) => { await wait(20); assert.deepEqual(texts(node), ['line 1']); assert.match(text(), /1 line/); assert.equal(node.querySelector('.ob-bars'), null); });
});

const step = (i: number, more: any = {}) => ({ t: iso(NOW - (4 - i) * 60_000), requests: 100, s2: 96, s3: 0, s4: 0, s5: 3, no_answer: 1, wakes: 0, p50_ms: 40, p95_ms: 200, p99_ms: 900, bytes_in: 1000, bytes_out: 50_000, ...more });
const counted = (points: any[], more: any = {}) => ({ from: iso(NOW - 3_600_000), to: iso(NOW), step_s: 60, points, total: { requests: 300, errors: 12, p95_ms: 230 }, releases: [{ number: 47, id: 'dpl_2', at: iso(NOW - 1_800_000) }], capped: null, ...more });
const send = (plot: any, type: string, init: any) => act(async () => { plot.dispatchEvent(new (globalThis as any).window[type.startsWith('key') ? 'KeyboardEvent' : 'PointerEvent'](type, { bubbles: true, ...init })); });
const captions = (node: any) => [...node.querySelectorAll('.ob-requests figcaption')].map((f: any) => f.textContent);

test('visits: what failed is the app\'s 5xx and what its VM did not answer; no visit has no latency', () => {
  const v = visits(counted([step(2, { requests: 0, s5: 0, no_answer: 0, p50_ms: null, p95_ms: null, p99_ms: null }), step(1)], { capped: { since: iso(NOW - 9), until: iso(NOW - 5), requests: 7 } }));
  assert.deepEqual(v.points.map((p) => [p.requests, p.errors, p.p95]), [[100, 4, 200], [0, 0, null]]);
  assert.deepEqual([v.step, v.releases, v.capped], [60_000, [{ number: 47, t: NOW - 1_800_000 }], [{ since: NOW - 9, until: NOW - 5, requests: 7 }]]);
  assert.deepEqual(visits(null), { from: 0, to: 0, step: 0, points: [], total: { requests: 0, errors: 0, p95: null }, releases: [], missing: [], unsure: null, capped: [] });
  const lost = (step_s: number, requests = 100) => visits(counted([step(1), step(2, { requests }), step(3)], { step_s, missing: [{ since: step(2).t, until: step(3).t }] })).points.map((p) => p.short);
  assert.deepEqual([lost(60), lost(21_600)], [[false, true, false], [false, false, false]], 'a minute is nothing in 6 hours');
  assert.deepEqual(lost(21_600, 0), [false, true, false], 'but where none were counted it may have had them all');
  assert.equal(requestsPath('app_1', '7d', VM), `/v1/apps/app_1/requests?range=7d&vm=${VM}`);
  assert.deepEqual([[230, 100], [0, 100], [2900, 100], [1000, 10], [0.4, 5]].map(([v, least]) => axisTop(v, least)), [250, 100, 3000, 1000, 5]);
  assert.deepEqual([38, 999.6, 2900, 12_400].map(fmtMs), ['38 ms', '1 s', '2.9 s', '12 s']);
});

test('the charts say what the range comes to, and at one moment what each of them was then', async () => {
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    assert.deepEqual(captions(node), ['Latencyp95 230 msp50 p99 ', 'Requests300', 'Error rate4% 12 errors', 'Trafficout 200 KBin 4 KB']);
    assert.deepEqual([...node.querySelectorAll('.ob-requests .ap-mark')].map((m: any) => m.textContent), ['#47', '', '', ''], 'a release is on each, and named once');
    const plot = node.querySelectorAll('.ap-plot')[1];
    assert.deepEqual([...node.querySelectorAll('.ap-plot')].map((p: any) => p.getAttribute('aria-valuemax')), ['3', '2', '3', '2'], 'the minute that is still running is no drop');
    await send(plot, 'keydown', { key: 'End' }); await send(plot, 'keydown', { key: 'ArrowLeft' });
    assert.match(captions(node)[0], /^Latencyp95 200 msp50 40 msp99 900 ms/); assert.match(captions(node)[1], /^Requests100 in 1 min, 2 woke the app/);
    assert.equal(asked.filter((p) => p.includes('/requests')).join(), '/v1/apps/app_1/requests?range=1h');
  }, { requests: () => counted([step(1), step(2, { wakes: 2 }), step(3), { ...step(4), requests: 1 }]) });
});

test('a drag over a chart, or Enter, picks the time of the log; the charts keep their range', async () => {
  await observe(() => page([line(1)]), async ({ node, asked, press }) => {
    const plot = node.querySelector('.ap-plot');
    plot.getBoundingClientRect = () => ({ left: 0, width: 600 });
    await send(plot, 'pointerdown', { clientX: 300, pointerType: 'mouse' }); await send(plot, 'pointermove', { clientX: 303, pointerType: 'mouse' }); await send(plot, 'pointerup', { clientX: 303, pointerType: 'mouse' });
    assert.equal(node.querySelector('.ap-picked'), null, 'a click picks nothing');
    await send(plot, 'pointerdown', { clientX: 400, pointerType: 'mouse' }); await send(plot, 'pointermove', { clientX: 300, pointerType: 'mouse' }); await send(plot, 'pointerup', { clientX: 300, pointerType: 'mouse' });
    const last = () => searches(asked).at(-1)!;
    assert.deepEqual([last().get('since'), last().get('until')], [iso(NOW - 1_800_000), iso(NOW - 1_200_000)]);
    assert.equal(node.querySelectorAll('.ap-picked').length, 4); assert.equal(asked.filter((p) => p.includes('/requests')).length, 1);
    await press(/Clear the picked time/);
    assert.equal(node.querySelector('.ap-picked'), null);
    await send(plot, 'pointerdown', { clientX: 400, pointerType: 'touch' }); await send(plot, 'pointermove', { clientX: 300, pointerType: 'touch' }); await send(plot, 'pointerup', { clientX: 300, pointerType: 'touch' });
    assert.equal(node.querySelector('.ap-picked'), null, 'a finger reads it');
    await send(plot, 'keydown', { key: 'Home' }); await send(plot, 'keydown', { key: 'Enter' });
    assert.deepEqual([last().get('since'), last().get('until')], [iso(NOW - 180_000), iso(NOW - 120_001)]);
  }, { requests: () => counted([step(1), step(2), step(3)]) });
});

test('Enter on the last step picks that step to its end, and nothing of the one that is still counting', async () => {
  const t = (ago: number) => ({ t: iso(NOW - ago * 1000) });
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    const pick = async (chart: number, key: string) => {
      const plot = node.querySelectorAll('.ap-plot')[chart];
      await send(plot, 'keydown', { key }); await send(plot, 'keydown', { key: 'Enter' }); const q = searches(asked).at(-1)!; return [q.get('since'), q.get('until')];
    };
    assert.deepEqual(await pick(1, 'End'), [iso(NOW - 80_000), iso(NOW - 20_001)], 'the requests, drawn without it');
    assert.deepEqual(await pick(0, 'End'), [iso(NOW - 20_000), iso(NOW - 1)], 'the latency, drawn with it: up to now');
    assert.deepEqual(await pick(1, 'Home'), [iso(NOW - 440_000), iso(NOW - 380_001)], 'nor what is missing after one');
  }, { requests: () => counted([step(1, t(440)), step(2, t(140)), step(3, t(80)), step(4, t(20))]) });
});

test('the VM picked for the log is the charts\' too, and is let go from the top of the page', async () => {
  await observe(() => page([line(1), line(2, { vm: OLD, release: 1 })]), async ({ node, asked, press }) => {
    const vm = node.querySelector('.ob-vm select, select.ob-vm');
    await act(async () => { vm.value = OLD; vm.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
    assert.equal(asked.filter((p) => p.includes('/requests')).at(-1), `/v1/apps/app_1/requests?range=1h&vm=${OLD}`);
    await press(/Show every VM/); assert.equal(node.querySelector('.ob-chip'), null);
  }, { requests: () => counted([step(1)]) });
});

test('only the logs: no chart is asked for, and the way back is there', async () => {
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    assert.deepEqual([texts(node), node.querySelector('.ob-requests'), asked.some((p) => p.includes('/requests'))], [['line 1'], null, false]);
    assert.equal(node.querySelector('[aria-label="Show the charts too"]').getAttribute('href'), '#apps/app_1/observability');
  }, { tab: 'logs' });
});

test('a static site has its visitors, and no log', async () => {
  await observe(() => assert.fail('it prints nothing'), async ({ node, asked }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Observability', 'Deployments', 'Alerts', 'Settings']);
    assert.equal(captions(node).length, 4); assert.deepEqual(asked.filter((p) => /logs|requests|metrics/.test(p)), ['/v1/apps/app_1/requests?range=24h']);
  }, { app: { ...APP, source: { kind: 'static', bundle_s3_key: 'x' }, vms: [] } as App, requests: () => counted([step(1)]) });
});

test('no visits yet: empty charts and no error; what was not counted is said', async () => {
  await observe(() => page([]), async ({ node }) => { assert.deepEqual(captions(node).slice(0, 3), ['LatencyNo sample', 'Requests0', 'Error rateNo sample']); assert.deepEqual([...node.querySelectorAll('.ob-requests .ap-plot')].map((p: any) => p.getAttribute('aria-label')), ['Latency, last hour', 'Requests, last hour', 'Error rate, last hour', 'Traffic, last hour'], 'none has a peak'); },
    { requests: () => counted([], { total: { requests: 0, errors: 0, p95_ms: null }, releases: [] }) });
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /1,200 requests were not counted from \d\d:\d\d to (\w+ \d+ )?\d\d:\d\d\./); }, // the day too, just after midnight
    { requests: () => counted([step(1)], { capped: { since: iso(NOW - 9 * 60_000), until: iso(NOW - 60_000), requests: 1200 } }) });
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /1,200 requests were not counted since \d\d:\d\d\./); },
    { requests: () => counted([step(1)], { capped: { since: iso(NOW - 9 * 60_000), until: iso(NOW + 3_600_000), requests: 1200 } }) });
});

test('a store that is down says so for the charts, and they come back by themselves; an API without them shows the log', async () => {
  let down = true;
  await observe(() => page([line(1)]), async ({ node, polls, text, press }) => {
    assert.match(text(), /Requests are not available right now\. Trying again/); assert.deepEqual(texts(node), ['line 1'], 'the log goes on');
    down = false; await press(/^Try again$/);
    assert.equal(captions(node).length, 4);
    down = true; await act(async () => polls.pop()!());
    assert.equal(captions(node).length, 4, 'what is shown stays'); assert.match(text(), /Not available right now/);
  }, { requests: () => { if (down) throw refused(503, '', { retryAfter: 20 }); return counted([step(1)]); } });
  await observe(() => page([line(1)]), async ({ node, text }) => { assert.deepEqual([texts(node), node.querySelector('.ap-plot')], [['line 1'], null]); assert.doesNotMatch(text(), /not available/i); });
});

test('visits left out at several times are said together, with each time', async () => {
  const of = (from: number, to: number) => ({ since: iso(NOW - from * 60_000), until: iso(NOW - to * 60_000), requests: 600 });
  await observe(() => page([]), async ({ text }) => assert.match(text(), /1,800 requests were not counted from .+ to .+, from .+ to .+, since [^,]*\d\d:\d\d\./), { requests: () => counted([step(1)], { capped: [of(50, 40), of(30, 20), of(10, -600)] }) });
  await observe(() => page([]), async ({ text }) => assert.doesNotMatch(text(), /not counted/), { requests: () => counted([step(1)], { capped: [] }) });
});

test('a time that was not counted breaks the line and is marked; it is no drop to zero', async () => {
  const none = { requests: 0, s5: 0, no_answer: 0, p50_ms: null, p95_ms: null, p99_ms: null, bytes_in: 0, bytes_out: 0 };
  const lines = (node: any) => [...node.querySelectorAll('.ob-requests .ap-plot')].map((p: any) => [...p.querySelector('g').querySelectorAll('path')].reduce((n: number, l: any) => n + l.getAttribute('d').match(/M/g).length, 0));
  const points = [step(0), step(1), step(2, none), step(3), step(4)];
  await observe(() => page([]), async ({ node }) => { assert.deepEqual([lines(node), node.querySelector('.ap-missing')], [[2, 1, 2, 1], null], 'no visitors are a zero'); }, { requests: () => counted(points) });
  await observe(() => page([]), async ({ node }) => {
    assert.deepEqual([lines(node), node.querySelectorAll('.ap-missing').length], [[2, 2, 2, 2], 4]);
    const plot = node.querySelectorAll('.ap-plot')[1];
    await send(plot, 'keydown', { key: 'End' }); await send(plot, 'keydown', { key: 'ArrowLeft' }); assert.match(captions(node)[1], /^RequestsNo sample/);
  }, { requests: () => counted(points, { missing: [{ since: step(2).t, until: step(3).t }] }) });
});

test('6 hours with none counted and one minute lost are not known, and a range with nothing else says so; others beside them are drawn, and hatched', async () => {
  const none = { requests: 0, s5: 0, no_answer: 0, p50_ms: null, p95_ms: null, p99_ms: null, bytes_in: 0, bytes_out: 0 }, H6 = 21_600_000;
  const at6 = (i: number, more: any = {}) => step(4, { t: iso(NOW - (i + 1) * H6), ...more }), of = (points: any[], total: any = {}) => counted(points, { from: iso(NOW - 30 * 86_400_000), step_s: 21_600, missing: [{ since: iso(NOW - 2 * H6), until: iso(NOW - 2 * H6 + 60_000) }], total: { requests: 300, errors: 12, p95_ms: 230, ...total } });
  const second = async (node: any) => { const plot = node.querySelectorAll('.ap-plot')[1]; await send(plot, 'keydown', { key: 'End' }); await send(plot, 'keydown', { key: 'ArrowLeft' }); return [captions(node)[1].replace(/[A-Z][a-z]{2} \d.*/, ''), node.querySelectorAll('.ap-missing').length]; };
  await observe(() => page([]), async ({ node }) => assert.deepEqual(await second(node), ['RequestsNo sample', 4]), { requests: () => of([at6(2), at6(1, none), at6(0)]) });
  await observe(() => page([]), async ({ node }) => assert.deepEqual(await second(node), ['Requests100 in 6 h', 4]), { requests: () => of([at6(2), at6(1), at6(0)]) });
  await observe(() => page([]), async ({ node }) => assert.deepEqual(captions(node), ['LatencyNo sample', 'RequestsNo sample', 'Error rateNo sample', 'TrafficNo sample']), { requests: () => of([at6(1, none)], { requests: 0, errors: 0, p95_ms: null }) });
});

test('another VM or range shows that it loads, never the numbers of the last one; what was left out is of the whole app', async () => {
  const late = held(); let n = 0;
  await observe(() => page([line(1), line(2, { vm: OLD, release: 1 })]), async ({ node, text }) => {
    assert.match(text(), /1,200 requests were not counted/);
    const vm = node.querySelector('.ob-vm select, select.ob-vm');
    await act(async () => { vm.value = OLD; vm.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
    assert.deepEqual([captions(node), !!node.querySelector('[aria-label="Requests"][aria-busy]')], [[], true]);
    await late.answer(counted([step(1)], { capped })); assert.match(text(), /1,200 requests of the whole app were not counted/);
  }, { requests: () => (n++ ? late.promise : counted([step(1)], { capped })) });
});
const capped = { since: iso(NOW - 9 * 60_000), until: iso(NOW - 60_000), requests: 1200 };

test('visits that may be too few are said once on the page, and still drawn; the lines are asked for first, then the visits', async () => {
  const low = { uncertain_before: iso(NOW - 1_200_000) };
  await observe(() => page([line(1)]), async ({ node, text, asked }) => {
    await wait(20); assert.deepEqual([text().match(/Counts before \d\d:\d\d may be too low/g)?.length, captions(node)[1], node.querySelectorAll('.ob-bars button').length], [1, 'Requests300', 48]);
    assert.deepEqual(asked.flatMap((p) => p.match(/logs\/\w+|\/requests/) ?? []), ['logs/search', '/requests', 'logs/summary']);
  }, { requests: () => counted([step(1), step(2)], low), summary: () => ({ ...summary, ...low }) });
});

test('over 30 days the moment read out has its day, the last one too', async () => {
  await observe(() => page([]), async ({ node }) => {
    await send(node.querySelectorAll('.ap-plot')[1], 'keydown', { key: 'End' });
    assert.match(node.querySelector('.ap-chart-t').textContent, /^[A-Z][a-z]{2} \d+ \d\d:\d\d$/);
  }, { requests: () => counted([step(1), step(2)], { from: iso(NOW - 30 * 86_400_000) }) });
});

test('a static site says when its visitors cannot be read, and asks again', async () => {
  const site = { ...APP, source: { kind: 'static', bundle_s3_key: 'x' }, vms: [] } as App; let old = true;
  await observe(() => assert.fail('it prints nothing'), async ({ node, text, polls }) => {
    assert.match(text(), /Requests are not available right now\. Trying again/);
    old = false; await act(async () => polls.pop()!()); assert.equal(captions(node).length, 4);
  }, { app: site, requests: () => { if (old) throw refused(404, 'not_found'); return counted([step(1)]); } });
});

const FROM = NOW - 3 * 86_400_000;
const NEXT = { id: 'dpl_2', seq: 2, status: 'live', started_at: iso(NOW - 86_400_000), finished_at: iso(NOW - 86_340_000), createdAt: iso(NOW - 86_400_000) };
const GONE = { id: 'dpl_1', seq: 1, status: 'superseded', templateId: 't', can_rollback: true, started_at: iso(FROM), finished_at: iso(FROM + 60_000), createdAt: iso(FROM), steps: ['build', 'boot', 'health', 'switch'].map((name) => ({ name, status: 'done', started_at: iso(FROM), finished_at: iso(FROM + 1000) })) } as any;
const release = (d: any, more: any = {}) => ({ app: { ...APP, deployments: [NEXT, d].filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i), ...more } as App, element: <Saved><AppPage route={{ page: 'deployment', id: 'app_1', deployment: d.id }} /></Saved> });
const choose = (node: any, label: string) => act(async () => [...node.querySelectorAll('[role=radio]')].find((r: any) => r.textContent === label).click());

test('a release that is gone ran from its start until a while after the next took its place; the live one still runs', () => {
  assert.deepEqual(ranDuring({ deployments: [NEXT, GONE] }, GONE), [FROM, NOW - 86_340_000 + 600_000]);
  assert.equal(ranDuring({ deployments: [NEXT, GONE] }, NEXT), null);
  const [a, b] = ranDuring({ deployments: [NEXT, GONE] }, { ...GONE, started_at: iso(NOW - 60 * 86_400_000) })!; assert.equal(b - a, 30 * 86_400_000, 'the API takes no longer question');
  assert.deepEqual(ranDuring({ deployments: [NEXT, GONE] }, { ...NEXT, status: 'failed' }), [NOW - 86_400_000, NOW - 86_340_000 + 600_000]);
});

test('what a release printed is on its page: its own lines, of its own time, whatever else is looked for', async () => {
  await observe(() => page([line(1, { vm: OLD, release: 1, text: 'first release' })]), async ({ node, asked, press, type, settle }) => {
    assert.deepEqual(searches(asked), [], 'not before it is wanted');
    await choose(node, 'Runtime log');
    const last = () => Object.fromEntries(searches(asked).at(-1)!), its = { since: iso(FROM), until: iso(NOW - 86_340_000 + 600_000), release: '1', limit: '200' };
    assert.deepEqual([texts(node), last()], [['first release'], its]);
    assert.deepEqual([...node.querySelectorAll('.ob-vm option')].map((o: any) => o.textContent), ['All VMs', 'AAAAB2 (#1)'], 'and no VM of another');
    await type('Search logs', 'nope'); await wait(350); await settle();
    assert.deepEqual(last(), { ...its, q: 'nope' });
    await press(/Clear search/); assert.deepEqual(last(), its);
    await act(async () => node.querySelector('.ob-line').click()); await press(/30 seconds around it/);
    assert.deepEqual([last().release, last().vm], ['1', OLD]);
    await press(/Clear the picked time/); assert.equal(last().since, its.since);
    await choose(node, 'Build log'); assert.equal(node.querySelector('.ob-box'), null);
  }, release(GONE));
});

test('a release with nothing kept says so; the live one can be followed; one that never started, a static site and an API without a store have the build log only', async () => {
  await observe(() => page([]), async ({ node, text }) => { await choose(node, 'Runtime log'); assert.match(text(), /Nothing is kept that this release printed\./); }, release(GONE));
  await observe(() => page([line(1)], { tail: 't' }), async ({ node, button }) => { await choose(node, 'Runtime log'); assert.ok(button(/^Live$/)); }, release(NEXT));
  for (const it of [release({ ...GONE, status: 'failed', steps: [{ name: 'build', status: 'failed' }] }), release({ ...GONE, source: { kind: 'static', bundle_s3_key: 'x' } }), { ...release(GONE), element: <AppPage route={{ page: 'deployment', id: 'app_1', deployment: 'dpl_1' }} /> }])
    await observe(() => page([]), async ({ node }) => { assert.equal(node.querySelector('[role=radio]'), null); assert.ok(node.querySelector('.ap-log')); }, it);
});

test('a followed release that ends leaves Live, says so, and its last lines are still read until its time is over', async () => {
  // It was replaced 9 min 30 s ago: there are 30 s left in which it may still print.
  let last = false; const ended = Date.now() - 570_000;
  const search = (q: URLSearchParams) => (q.get('tail') ? { lines: [], tail: 'b' } : page([...(last ? [line(1, { release: 1, text: 'bye' })] : []), line(5, { release: 1, text: 'hello' })], { tail: q.get('until') ? null : 'a' }));
  const runs = release({ ...GONE, status: 'live', finished_at: iso(FROM + 60_000) }, { deployments: [{ ...GONE, status: 'live' }] });
  await observe(search, async ({ node, text, press, button, polls, asked }) => {
    await choose(node, 'Runtime log'); await press(/^Live$/); assert.ok(button(/^Pause$/));
    runs.app.deployments = [{ ...NEXT, finished_at: iso(ended) } as any, GONE];
    await act(async () => { document.dispatchEvent(new (globalThis as any).window.Event('visibilitychange')); });
    assert.match(text(), /This release has ended\. Its last lines may still come in\./); assert.ok(![...node.querySelectorAll('button')].some((b: any) => /^(Live|Pause)$/.test(b.textContent)));
    assert.deepEqual(texts(node), ['hello']); assert.equal(searches(asked).at(-1)!.get('until'), iso(ended + 600_000));
    last = true; const was = searches(asked).length, due = polls.splice(0);
    for (const p of due) await act(async () => p());
    assert.deepEqual([texts(node), searches(asked).length], [['bye', 'hello'], was + 1]);
  }, runs);
});

test('the first a release that has ended prints is more than one answer holds: all of it can be read', async () => {
  const burst = Array.from({ length: 300 }, (_, i) => line(i + 1, { release: 1, text: `bye ${i + 1}` })), ended = Date.now() - 570_000;
  let last = false;
  const search = (q: URLSearchParams) => (q.get('cursor') ? page(burst.slice(200)) : last ? page(burst.slice(0, 200), { older: 'rest' }) : page([]));
  await observe(search, async ({ node, text, press, polls, asked }) => {
    await choose(node, 'Runtime log'); assert.match(text(), /Nothing is kept/); assert.match(text(), /has ended/);
    last = true; for (const p of polls.splice(0)) await act(async () => p());
    assert.equal(texts(node).length, 200); assert.doesNotMatch(text(), /skipped/);
    await press(/^(Show earlier|Search before)/); assert.equal(searches(asked).at(-1)!.get('cursor'), 'rest');
    assert.deepEqual([texts(node).length, texts(node)[299]], [300, 'bye 300']);
  }, release(GONE, { deployments: [{ ...NEXT, finished_at: iso(ended) }, GONE] }));
});

/** An API that has these lines, and gives `size` of them at once at most, with where to go on. */
const keeps = (all: any[], size: number) => (q: URLSearchParams) => {
  const order = (a: any, b: any) => (a.t < b.t ? 1 : a.t > b.t ? -1 : a.id < b.id ? 1 : -1);
  const [since, until, after] = q.get('cursor') ? JSON.parse(q.get('cursor')!) : [q.get('since'), q.get('until'), null];
  const left = all.filter((l) => l.t >= since && l.t <= until && (!after || order(l, after) > 0)).sort(order), lines = left.slice(0, Math.min(size, Number(q.get('limit')))), last = lines.at(-1);
  const more = left.length > lines.length;
  return page(lines, { older: more ? JSON.stringify([since, until, { t: last.t, id: last.id }]) : null, searched_to: more ? last.t : since });
};
/** A release that has ended and still prints. Each step is what comes in before its log is read again; then every line
 *  there is has to be on the page, or behind the button that reads further back. */
async function endsWith(size: number, first: any[], steps: Array<{ comes: any[]; /** reads further back first */ back?: boolean; /** has a line open meanwhile */ open?: boolean }>, what = '') {
  const all = [...first], ended = Date.now() - 570_000;
  await observe(keeps(all, size), async ({ node, polls }) => {
    const back = () => [...node.querySelectorAll('button')].find((b: any) => /^(Show earlier|Search before|Keep searching)/.test(b.textContent)) as any, press = (b: any) => act(async () => { b?.click(); await new Promise((r) => setTimeout(r, 0)); });
    const shut = () => press(node.querySelector('.ob-line button[aria-expanded=true]'));
    await choose(node, 'Runtime log');
    for (const step of steps) {
      if (step.back) await press(back());
      if (step.open) await press(node.querySelector('.ob-line button'));
      all.push(...step.comes); for (const p of polls.splice(0)) await act(async () => p()); await wait(1);
    }
    await shut();
    for (let i = 0; back() && i < 200; i++) { const n = texts(node).length; await press(back()); assert.ok(!back() || texts(node).length > n, `${what}: it was pressed for nothing`); }
    assert.deepEqual([...new Set<string>(texts(node))].sort(), all.map((l) => l.text).sort(), what); assert.equal(texts(node).length, all.length, `${what}: each once`);
  }, release(GONE, { deployments: [{ ...NEXT, finished_at: iso(ended) }, GONE] }));
}
const printed = (from: number, n: number, more: any = {}) => Array.from({ length: n }, (_, i) => line(from + i, { release: 1, ...more }));

test('one line is shown and more earlier ones come late than one answer holds: all of them can be read', () => endsWith(200, printed(1, 1), [{ comes: printed(2, 300) }]));

test('after any refresh, every line the API has can be reached', LONG, async () => {
  await endsWith(10, printed(100, 35), [{ comes: printed(300, 1), back: true }, { comes: printed(120.5, 1), back: true }], 'late ones far down');
  await endsWith(10, printed(100, 25), [{ comes: printed(1, 25) }], 'a burst of new ones');
  await endsWith(10, printed(100, 5), [{ comes: printed(100.5, 25) }], 'a burst between those shown');
  await endsWith(10, printed(100, 5), [{ comes: printed(90, 2), open: true }, { comes: printed(200, 40) }], 'while a line is open');
  await endsWith(10, [], [{ comes: [] }, { comes: Array.from({ length: 30 }, (_, i) => line(5, { id: `same${i + 10}`, text: `same ${i}`, release: 1 })) }], 'all at one time');
  let seed = 7;
  const any = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  for (let run = 0, id = 1000; run < 30; run++) {
    const some = () => printed(0, any(3) ? any(6) : any(40)).map((l) => ({ ...l, id: `r${++id}`, text: `line ${id}`, t: iso(NOW - any(400) * 1000) }));
    await endsWith(10, some(), Array.from({ length: 1 + any(4) }, () => ({ comes: some(), back: !any(2), open: !any(3) })), `run ${run}`);
  }
});

test('a release\'s empty search offers no wider one, for it went over all its time; a time picked in it does', async () => {
  await observe((q) => page(q.get('q') ? [] : [line(1, { vm: OLD, release: 1 })]), async ({ node, text, press, type }) => {
    await choose(node, 'Runtime log'); await type('Search logs', 'nope'); await wait(350);
    assert.match(text(), /No lines match/); assert.doesNotMatch(text(), /Search everything kept/);
    await press(/Clear search/); await act(async () => node.querySelector('.ob-line').click()); await press(/30 seconds around it/);
    await type('Search logs', 'nope'); await wait(350); assert.match(text(), /Search everything kept/);
    await press(/Search everything kept/); assert.equal(node.querySelector('.ob-chip'), null);
  }, release(GONE));
});

const sample = (i: number, more: any = {}) => ({ t: iso(NOW - i * 60_000), cpu_pct: 20 + i, mem_mb: 512, mem_limit_mb: 2048, vms: 2, disk_used_mb: 3072, disk_limit_mb: 10_240, ...more });
const used = (points: any[], more: any = {}) => ({ points, mem_limit_mb: 2048, step_s: 60, ...more });
const resources = (node: any) => [...node.querySelectorAll('.ob-usage figcaption')].map((f: any) => f.textContent);

test('Enter on a sample picks its own time, not all the time until the app was up again', async () => {
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    const plot = node.querySelector('.ob-usage .ap-plot'); await send(plot, 'keydown', { key: 'Home' }); await send(plot, 'keydown', { key: 'Enter' });
    const q = searches(asked).at(-1)!; assert.deepEqual([q.get('since'), q.get('until')], [iso(NOW - 40 * 60_000), iso(NOW - 39 * 60_000 - 1)]);
  }, { metrics: () => used([sample(40), sample(2), sample(1)]) });
});

test('CPU, memory and disk over the page\'s range, read at the moment the other charts are; Overview has them no more', async () => {
  await observe(() => page([line(1)]), async ({ node, asked, press, show }) => {
    assert.deepEqual(resources(node), ['CPU21%Now', 'VM memory512 MiB of 2 GiB, with file cacheNow', 'Disk3 GiB of 10 GiBNow']);
    await send(node.querySelectorAll('.ob-requests .ap-plot')[1], 'keydown', { key: 'Home' });
    assert.match(resources(node)[0], /^CPU23%\d\d:\d\d$/);
    assert.equal(node.querySelectorAll('.ob-usage .ap-mark').length, 3, 'a release is on these too');
    await act(async () => [...node.querySelectorAll('[role=radio]')].find((r: any) => r.textContent === '30d').click());
    assert.ok(asked.includes('/v1/apps/app_1/metrics?range=30d'));
    const before = asked.length;
    await show(at('overview'));
    assert.equal(asked.slice(before).some((p) => p.includes('/metrics')), false); assert.equal(node.querySelector('.ap-chart'), null);
  }, { requests: () => counted([step(1), step(2), step(3)]), metrics: () => used([sample(3), sample(2), sample(1)]) });
});

test('the last sample of an app that sleeps is not of now; one with nothing in the range says so; an API that gives no disk has two charts', async () => {
  await observe(() => page([]), async ({ node }) => { assert.match(resources(node).join('|'), /^CPU50%Last at .*\d\d:\d\d\|VM memory512 MiB of 2 GiB, with file cacheLast at .*\d\d:\d\d\|Disk3 GiB of 10 GiBLast at .*\d\d:\d\d$/); }, { metrics: () => used([sample(32), sample(31), sample(30)]) });
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /No samples in this time\./); }, { metrics: () => used([]) });
  await observe(() => page([]), async ({ node }) => { assert.equal(resources(node).length, 2); }, { metrics: () => used([sample(2, { disk_used_mb: undefined }), sample(1, { disk_limit_mb: undefined })]) });
});

test('a gap and what is of now go by the step the API gives; one sample alone is drawn', async () => {
  const drawn = (node: any) => [...node.querySelector('.ob-usage .ap-plot').querySelectorAll('path')].map((p: any) => [p.getAttribute('class'), p.getAttribute('d').match(/M/g).length]);
  // Two runs an hour and a half apart, and one sample between them.
  const runs = [92, 91, 90, 45, 2, 1, 0].map((i) => sample(i * 5));
  await observe(() => page([]), async ({ node }) => { assert.deepEqual([drawn(node), /Now/.test(resources(node)[0])], [[[null, 2], ['ap-lone', 1]], true]); }, { metrics: () => used(runs, { step_s: 300 }) });
  // The same samples four minutes old: of now where one comes every five, and not where one comes every minute.
  for (const [step_s, now] of [[300, true], [60, false]] as const) await observe(() => page([]), async ({ node }) => { assert.deepEqual([drawn(node), /Now/.test(resources(node)[0])], [[['ap-lone', 1]], now]); }, { metrics: () => used([sample(4)], { step_s }) });
});

test('while the API does not answer, what was read ages: "Now" becomes the time of the last sample, and the chart stays where it was', async () => {
  const real = Date.now;
  let down = false;
  try {
    await observe(() => page([]), async ({ node, polls, text }) => {
      const axis = () => node.querySelector('.ob-usage .ap-axis').textContent, was = axis();
      assert.match(resources(node)[0], /Now$/);
      down = true; Date.now = () => real() + 20 * 60_000;
      await act(async () => { polls.splice(0).forEach((f) => f()); await new Promise((r) => setTimeout(r, 20)); });
      assert.match(resources(node).join('|'), /^CPU21%Last at .*\d\d:\d\d\|.*file cacheLast at .*\d\d:\d\d\|.*GiBLast at .*\d\d:\d\d$/); assert.equal(axis(), was); assert.match(text(), /Not available right now/);
    }, { metrics: () => { if (down) throw refused(503); return used([sample(3), sample(2), sample(1)]); } });
  } finally { Date.now = real; }
});

test('a disk that could not be read is asked for again soon, and only then the page says so; what was read before stays', LONG, async () => {
  const bare = { disk_used_mb: null, disk_limit_mb: null }, off = { disk_unavailable: true };
  let n = 0;
  await observe(() => page([]), async ({ node, text, polls }) => {
    await act(async () => { polls.splice(0).forEach((f) => f()); await new Promise((r) => setTimeout(r, 20)); });
    assert.equal(n, 2); assert.doesNotMatch(text(), /Disk could not/);
    await wait(3100); assert.equal(n, 3); assert.match(text(), /Disk could not be read right now/);
    assert.deepEqual(resources(node).slice(1), ['VM memory512 MiB of 2 GiB, with file cacheNow', 'Disk3 GiB of 10 GiBNow']);
  }, { metrics: () => (n++ ? used([sample(2, bare), sample(1, bare), sample(0, bare)], off) : used([sample(2), sample(1)])) });
  n = 0;
  await observe(() => page([]), async ({ node, text }) => {
    assert.equal(resources(node).length, 2);
    await wait(3100); assert.equal(resources(node).length, 3); assert.doesNotMatch(text(), /Disk could not/);
  }, { metrics: () => (n++ ? used([sample(1)]) : used([sample(1, bare)], off)) });
  // The newest sample is there before how full the disks are.
  await observe(() => page([]), async ({ node }) => assert.deepEqual(resources(node).slice(2), ['Disk3 GiB of 10 GiBNow']), { metrics: () => used([sample(2), sample(1), sample(0, bare)]) });
});

test('an API that knows two ranges is not read as if it had the others', async () => {
  await observe(() => page([]), async ({ node }) => {
    assert.equal(resources(node).length, 3);
    await act(async () => [...node.querySelectorAll('[role=radio]')].find((r: any) => r.textContent === '7d').click());
    assert.equal(node.querySelector('.ob-usage'), null);
  }, { metrics: () => used([sample(2), sample(1)], { step_s: undefined }) });
});

test('a store that is down leaves CPU and memory of the last hour; of one VM they are shown only by an API that can', async () => {
  await observe(() => { throw refused(503); }, async ({ node, text }) => { assert.equal(resources(node).length, 3); assert.match(text(), /Requests are not available right now/); },
    { requests: () => { throw refused(503); }, metrics: () => used([sample(2), sample(1)]) });
  for (const [knows, charts] of [[true, 3], [false, 0]] as const) await observe(() => page([line(1), line(2, { vm: OLD, release: 1 })]), async ({ node, asked }) => {
    const vm = node.querySelector('.ob-vm select, select.ob-vm');
    await act(async () => { vm.value = OLD; vm.dispatchEvent(new (globalThis as any).window.Event('change', { bubbles: true })); });
    assert.ok(asked.includes(`/v1/apps/app_1/metrics?range=1h&vm=${OLD}`)); assert.equal(resources(node).length, charts);
  }, { metrics: () => used([sample(2), sample(1)], knows ? {} : { step_s: undefined }) });
});
