// Observability: the search it asks for, and the page under every answer it can get (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import { AT_ONCE, axisTop, countsPath, fmtBytes, fmtMs, fmtSpan, linesIn, logCounts, logPage, logText, newLines, NO_FILTER, problemOf, rangeBackTo, readBack, readSaved, requestsPath, searchPath, visits, vmName, withNewer, withOlder, withWaiting } from '../lib/appObserve';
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
async function observe(search: (q: URLSearchParams, signal?: AbortSignal) => any, run: (p: Page & { asked: string[] }) => Promise<void>, { app = APP, tab = 'observability' as AppTab, summary = (_: URLSearchParams): any => { throw refused(501); }, requests = (_: URLSearchParams): any => { throw refused(501); } } = {}) {
  const asked: string[] = [];
  const get = async (path: string, o?: { signal?: AbortSignal }) => {
    asked.push(path);
    const u = new URL(path, 'http://x');
    if (u.pathname === '/v1/apps/app_1') return app;
    if (u.pathname.endsWith('/logs/search')) return search(u.searchParams, o?.signal);
    if (u.pathname.endsWith('/logs/summary')) return summary(u.searchParams);
    if (u.pathname.endsWith('/requests')) return requests(u.searchParams);
    return u.pathname.endsWith('/logs') ? { logs: 'from inside the VM' } : [];
  };
  await mount({ get }, at(tab), (p) => run({ ...p, asked }));
}
const texts = (node: any) => [...node.querySelectorAll('.ob-text')].map((x: any) => x.textContent);
const searches = (asked: string[]) => asked.filter((p) => p.includes('/logs/search')).map((p) => new URL(p, 'http://x').searchParams);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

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
  const over = { since: 1, until: null, bytes: 2 };
  assert.deepEqual(withOlder({ ...p, capped: over }, both).capped, over);
  assert.match(logText(both.lines), /^\S+Z INFO {2}sbx_\w+ line 3\n[^\n]+line 2\n[^\n]+red\n$/, 'oldest first');
  assert.deepEqual(logPage(null), { lines: [], older: null, searchedTo: null, keptSince: null, capped: null, tail: null });
});

test('names, sizes and times', () => {
  assert.deepEqual([0, 999, 1234, 250_400, 3_412_000_000].map(fmtBytes), ['0 B', '999 B', '1.2 KB', '250 KB', '3.4 GB']);
  assert.equal(vmName(VM), 'AAAAA1');
  assert.deepEqual([rangeBackTo(NOW - 5 * 86_400_000, NOW), rangeBackTo(NOW - 1000, NOW), rangeBackTo(null, NOW)], ['7d', '1h', '30d']);
  assert.match(fmtSpan([NOW - 60_000, NOW - 1000], NOW), /^\d\d:\d\d:\d\d to \d\d:\d\d:\d\d$/);
});

test('what each failure asks for next', () => {
  const next = (e: any) => { const p = problemOf(e); return [p.kind, p.again]; };
  assert.deepEqual([next(refused(404, 'telemetry_off')), next(refused(503)), next(refused(503, '', { retryAfter: 9 })), next(refused(429, '', { retryAfter: 2 })), next(new Error('offline')), next(refused(400, 'too_broad')), next(refused(400, 'bad_request')), next(refused(500)), next(refused(502)), next(refused(501))],
    [['off', 15_000], ['down', 5000], ['down', 9000], ['busy', 2000], ['down', 5000], ['broad', null], ['failed', null], ['failed', null], ['failed', null], ['off', null]]);
});

test('with a store Observability is there in place of Logs, and the old address still opens it', async () => {
  await observe(() => page([line(1)]), async ({ node, asked }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Observability', 'Deployments', 'Variables', 'Settings']);
    assert.equal(node.querySelector('.ap-tabs [aria-current]').textContent, 'Observability');
    assert.deepEqual(texts(node), ['line 1']); assert.ok(!asked.some((p) => /\/logs\?/.test(p)), 'the VM is not asked');
  }, { tab: 'logs' });
});

test('without a store the page is as it was: the Logs tab, read from the VM, at either address', async () => {
  for (const tab of ['logs', 'observability'] as const) {
    const asked: string[] = [];
    await mount({ get: async (p: string) => { asked.push(p); return p === '/v1/apps/app_1' ? APP : { logs: 'from inside the VM' }; } }, <AppPage route={{ page: 'app', id: 'app_1', tab }} />, async ({ node, text }) => {
      assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Deployments', 'Logs', 'Variables', 'Settings']);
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
  assert.deepEqual([capped(NOW - 5000), capped(NOW + 60_000), capped(null)].map((c) => c!.until), [NOW - 5000, null, null]);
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
});

test('a busy API is asked again after the time it says, for a read someone asked for, and not without end', async () => {
  let n = 0;
  const api = { get: async () => { n++; throw refused(429, '', { retryAfter: 0.01 }); } };
  await assert.rejects(readSaved(api, 'x')); assert.equal(n, 1);
  n = 0; await assert.rejects(readSaved(api, 'x', undefined, 3)); assert.equal(n, 3);
  n = 0; await assert.rejects(readSaved({ get: async () => { n++; throw refused(500); } }, 'x', undefined, 3)); assert.equal(n, 1);
});

test('a search that another one replaced is ended, so that no more than one is open', async () => {
  const open = new Set<string>(), ended: string[] = [];
  let most = 0;
  const search = (q: URLSearchParams, signal?: AbortSignal) => {
    const id = q.get('level') ?? q.get('q') ?? 'first';
    if (id === 'error') return page([line(1)]);
    open.add(id); most = Math.max(most, open.size);
    return new Promise((_, no) => signal!.addEventListener('abort', () => { open.delete(id); ended.push(id); no(signal!.reason); }));
  };
  await observe(search, async ({ node, type, press }) => {
    await type('Search logs', 'one'); await wait(350); await type('Search logs', 'two'); await wait(350);
    await press(/^Errors$/); await wait(20);
    assert.deepEqual([ended, open.size, most], [['first', 'one', 'two'], 0, 1]); assert.deepEqual(texts(node), ['line 1']);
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

test('Live starts with a new search, adds what comes in, and waits while a line is open; Pause stops asking', async () => {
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

test('too far behind, it searches again; a store that goes down is asked again later', async () => {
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

test('picking a moment stops Live, and an API that cannot follow does not offer it', async () => {
  await observe(() => page([line(1)], { tail: 'a' }), async ({ node, press, button }) => {
    await press(/^Live$/); button(/^Pause$/);
    await act(async () => node.querySelector('.ob-line button').click()); await press(/^30 seconds around it$/);
    button(/^Live$/);
  });
  await observe(() => page([line(1)]), async ({ node }) => assert.ok(![...node.querySelectorAll('button')].some((b: any) => b.textContent === 'Live')));
});

test('more lines than it holds came in behind an open one: it says so, and they are read from where they went, in the time first asked for', async () => {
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

test('behind the VM\'s own log nothing is followed, and what was looked for is still there after it', async () => {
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

test('the count is over every level, and its bars are those the API answers with', () => {
  const q = Object.fromEntries(new URL(countsPath('app_1', { q: 'x', level: 'error', vm: VM, trace: '' }, { span: null, range: '1h', now: NOW }), 'http://x').searchParams);
  assert.deepEqual(q, { since: iso(NOW - 3_600_000), q: 'x', vm: VM }, 'and no limit, which it does not know');
  const c = logCounts(summary);
  assert.deepEqual([c.bars.length, c.step, c.bars.map((b) => iso(b.t))], [48, 60_000, summary.buckets.map((b) => b.t)]);
  assert.deepEqual([linesIn(c.bars, ''), linesIn(c.bars, 'warn'), linesIn(c.bars, 'error')], [358, 18, 11]);
  assert.deepEqual(logCounts({}).bars, []);
  const some = logCounts({ ...summary, missing: [{ since: summary.buckets[10].t, until: summary.buckets[12].t }] });
  assert.deepEqual(some.bars.flatMap((b, i) => (b.part ? [i] : [])), [10, 11], 'a time that was left out is not a quiet one');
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
    await press(/^Live$/); await wait(20);
    assert.match(text(), /Newest 2 lines/); assert.match(text(), /Counted at \d\d:\d\d/); assert.doesNotMatch(text(), /358 lines/); assert.ok(node.querySelector('.ob-bars[data-stale]'));
  }, { summary: () => { if (counted++) throw refused(503); return summary; } });
});

test('the bars say how many lines match, by level, without asking again; one of them picks its time', async () => {
  let counted = 0;
  await observe(() => page([line(1)], { older: 'c', tail: 'a' }), async ({ node, text, press, asked, button }) => {
    await wait(20); assert.match(text(), /358 lines/);
    await press(/^Errors$/); assert.match(text(), /11 lines/); assert.equal(counted, 1);
    await press(/^Live$/); assert.equal(counted, 2, 'following, the count is kept up');
    const bars = [...node.querySelectorAll('.ob-bars button')] as any[], bar = bars.find((b) => /15 warnings|55 lines/.test(b.getAttribute('aria-label')))!;
    assert.match(bar.getAttribute('aria-label'), /^\d\d:\d\d:\d\d to \d\d:\d\d:\d\d: 55 lines, 5 warnings, 10 errors$/); assert.equal(bar.children.length, 3);
    assert.equal(bars.filter((b) => b.tabIndex === 0).length, 1, 'one stop for the Tab key');
    await act(async () => bar.focus()); assert.match(text(), /55 lines, 5 warnings/);
    await act(async () => bar.click());
    const q = searches(asked).at(-1)!, t = Date.parse(bucket(3, 0).t);
    assert.deepEqual([q.get('since'), q.get('until'), q.get('level')], [iso(t), iso(t + 59_999), 'error']); button(/^Live$/);
  }, { summary: () => { counted++; return summary; } });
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
  assert.deepEqual([v.step, v.releases, v.capped], [60_000, [{ number: 47, t: NOW - 1_800_000 }], { since: NOW - 9, until: NOW - 5, requests: 7 }]);
  assert.deepEqual(visits(null), { from: 0, to: 0, step: 0, points: [], total: { requests: 0, errors: 0, p95: null }, releases: [], missing: [], capped: null });
  const lost = (step_s: number) => visits(counted([step(1), step(2), step(3)], { step_s, missing: [{ since: step(2).t, until: step(3).t }] })).points.map((p) => p.short);
  assert.deepEqual([lost(60), lost(21_600)], [[false, true, false], [false, false, false]], 'a minute is nothing in 6 hours');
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
    assert.deepEqual([...node.querySelectorAll('.ap-tabs a')].map((a: any) => a.textContent), ['Overview', 'Observability', 'Deployments', 'Settings']);
    assert.equal(captions(node).length, 4); assert.deepEqual(asked.filter((p) => /logs|requests|metrics/.test(p)), ['/v1/apps/app_1/requests?range=24h']);
  }, { app: { ...APP, source: { kind: 'static', bundle_s3_key: 'x' }, vms: [] } as App, requests: () => counted([step(1)]) });
});

test('no visits yet: empty charts and no error; what was not counted is said', async () => {
  await observe(() => page([]), async ({ node }) => { assert.deepEqual(captions(node).slice(0, 3), ['LatencyNo sample', 'Requests0', 'Error rateNo sample']); },
    { requests: () => counted([], { total: { requests: 0, errors: 0, p95_ms: null }, releases: [] }) });
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /1,200 requests were not counted, \d\d:\d\d to \d\d:\d\d\./); },
    { requests: () => counted([step(1)], { capped: { since: iso(NOW - 9 * 60_000), until: iso(NOW - 60_000), requests: 1200 } }) });
  await observe(() => page([]), async ({ text }) => { assert.match(text(), /1,200 requests were not counted, since \d\d:\d\d\./); },
    { requests: () => counted([step(1)], { capped: { since: iso(NOW - 9 * 60_000), until: iso(NOW + 3_600_000), requests: 1200 } }) });
});

test('a store that is down says so for the charts, and they come back by themselves; an API without them shows the log', async () => {
  let down = true;
  await observe(() => page([line(1)]), async ({ node, polls, text }) => {
    assert.match(text(), /Requests are not available right now\. Trying again/); assert.deepEqual(texts(node), ['line 1'], 'the log goes on');
    down = false; await act(async () => polls.pop()!());
    assert.equal(captions(node).length, 4);
    down = true; await act(async () => polls.pop()!());
    assert.equal(captions(node).length, 4, 'what is shown stays'); assert.match(text(), /Not available right now/);
  }, { requests: () => { if (down) throw refused(503, '', { retryAfter: 20 }); return counted([step(1)]); } });
  await observe(() => page([line(1)]), async ({ node, text }) => { assert.deepEqual([texts(node), node.querySelector('.ap-plot')], [['line 1'], null]); assert.doesNotMatch(text(), /not available/i); });
});

test('a time that was not counted breaks the line and is marked; it is no drop to zero', async () => {
  const none = { requests: 0, s5: 0, no_answer: 0, p50_ms: null, p95_ms: null, p99_ms: null, bytes_in: 0, bytes_out: 0 };
  const lines = (node: any) => [...node.querySelectorAll('.ob-requests .ap-plot')].map((p: any) => p.querySelector('path').getAttribute('d').match(/M/g)?.length ?? 0);
  const points = [step(0), step(1), step(2, none), step(3), step(4)];
  await observe(() => page([]), async ({ node }) => { assert.deepEqual([lines(node), node.querySelector('.ap-missing')], [[2, 1, 2, 1], null], 'no visitors are a zero'); }, { requests: () => counted(points) });
  await observe(() => page([]), async ({ node }) => {
    assert.deepEqual([lines(node), node.querySelectorAll('.ap-missing').length], [[2, 2, 2, 2], 4]);
    const plot = node.querySelectorAll('.ap-plot')[1];
    await send(plot, 'keydown', { key: 'End' }); await send(plot, 'keydown', { key: 'ArrowLeft' }); assert.match(captions(node)[1], /^RequestsNo sample/);
  }, { requests: () => counted(points, { missing: [{ since: step(2).t, until: step(3).t }] }) });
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

test('over 30 days the moment read out has its day, the last one too', async () => {
  await observe(() => page([]), async ({ node }) => {
    await send(node.querySelectorAll('.ap-plot')[1], 'keydown', { key: 'End' });
    assert.match(node.querySelector('.ap-chart-t').textContent, /^[A-Z][a-z]{2} \d+ \d\d:\d\d$/);
  }, { requests: () => counted([step(1), step(2)], { from: iso(NOW - 30 * 86_400_000) }) });
});

test('a static site says when its visitors cannot be read, and asks again', async () => {
  const site = { ...APP, source: { kind: 'static', bundle_s3_key: 'x' }, vms: [] } as App; let old = true;
  await observe(() => assert.fail('it prints nothing'), async ({ node, text, polls }) => {
    assert.match(text(), /Not available right now\. Trying again/);
    old = false; await act(async () => polls.pop()!()); assert.equal(captions(node).length, 4);
  }, { app: site, requests: () => { if (old) throw refused(404, 'not_found'); return counted([step(1)]); } });
});
