// The full-size view's first reads, started as the dashboard's code loads (app/dashboard/live-prime.ts): only
// at the view's own address, both at once, each taken once, dropped when old, and a failed one is the
// caller's to make again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRIVE_LINK, PRIME_GLOBAL, PRIME_SCRIPT, PRIME_TTL_MS, _resetPrimed, fetchCall, primeFromLocation, primeView, takePrimed, type Call } from '../app/dashboard/live-prime';

const ID = 'brw_01M91S04DRMXH5MFT6M9NH1KY2';

/** A Call that records what it was asked and answers from `answer`. */
function recorder(answer: (path: string, init?: any) => Promise<any> = async () => ({})) {
  const asked: Array<[string, any]> = [];
  const call: Call = (path, init) => { asked.push([path, init]); return answer(path, init); };
  return { asked, call };
}

test('the view\'s own address primes both reads at once: the browser, and a drive link', () => {
  _resetPrimed();
  const r = recorder();
  assert.equal(primeFromLocation({ search: `?browser=${ID}`, hash: '#browsers' }, r.call, Date.now(), {}), ID);
  assert.deepEqual(r.asked, [[`/v1/browsers/${ID}`, undefined], [`/v1/browsers/${ID}/live-url`, { method: 'POST', body: DRIVE_LINK }]]);
  assert.deepEqual(DRIVE_LINK, { mode: 'drive', ttl_seconds: 900 });
});

test('any other address primes nothing: another tab, no browser, not a browser id', () => {
  for (const loc of [
    { search: `?browser=${ID}`, hash: '#sandboxes' }, { search: '', hash: '#browsers' }, { search: '?browser=sbx_123', hash: '#browsers' },
    { search: '?browser=brw_x%2F..%2Fsandboxes', hash: '#browsers' },
  ]) {
    _resetPrimed();
    const r = recorder();
    assert.equal(primeFromLocation(loc, r.call, Date.now(), {}), null, JSON.stringify(loc));
    // The inline script makes the same call: nothing.
    const page = runScript(loc);
    assert.deepEqual(page.fetched, []);
    assert.equal(page.window[PRIME_GLOBAL], undefined);
    assert.deepEqual(r.asked, []);
  }
});

test('each read is taken once, for its own browser only, and not after PRIME_TTL_MS', async () => {
  _resetPrimed();
  const r = recorder(async (path) => (path.endsWith('/live-url') ? { cdp_url: 'wss://x/?t=lv1.a.b' } : { id: ID, status: 'running' }));
  primeView(ID, r.call, 1000);
  assert.equal(takePrimed('brw_01OTHER0000000000000000000', 'link', 1000), null);
  const link = takePrimed(ID, 'link', 1000);
  assert.deepEqual(await link, { cdp_url: 'wss://x/?t=lv1.a.b' });
  assert.equal(takePrimed(ID, 'link', 1000), null);
  assert.deepEqual(await takePrimed(ID, 'browser', 1000), { id: ID, status: 'running' });
  assert.equal(takePrimed(ID, 'browser', 1000), null);
  // Old: dropped, so a link nobody took is not held on.
  primeView(ID, r.call, 1000);
  assert.equal(takePrimed(ID, 'link', 1000 + PRIME_TTL_MS + 1), null);
  assert.equal(takePrimed(ID, 'browser', 1000), null);
});

test('a read that failed (signed out, say) rejects for the caller, who asks again; one nobody takes raises nothing', async () => {
  _resetPrimed();
  let unhandled = 0;
  const count = () => { unhandled++; };
  process.on('unhandledRejection', count);
  try {
    primeView(ID, async () => { throw Object.assign(new Error('HTTP 401'), { status: 401 }); }, 5);
    await new Promise((r) => setTimeout(r, 10));
    const p = takePrimed(ID, 'link', 5)!;
    await assert.rejects(p, (e: any) => e.status === 401);
    assert.equal(unhandled, 0);
  } finally { process.off('unhandledRejection', count); }
});

test('fetchCall: same origin with the session cookie, JSON in and out, a refusal rejects with its status', async () => {
  const seen: any[] = [];
  const f = (async (url: string, init: any) => { seen.push([url, init]); return new Response(url.endsWith('/gone') ? '{"error":"x"}' : '{"ok":1}', { status: url.endsWith('/gone') ? 404 : 200 }); }) as unknown as typeof fetch;
  const call = fetchCall(f);
  assert.deepEqual(await call('/v1/browsers/x/live-url', { method: 'POST', body: DRIVE_LINK }), { ok: 1 });
  assert.deepEqual(seen[0], ['/v1/browsers/x/live-url', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DRIVE_LINK) }]);
  await call('/v1/browsers/x');
  assert.deepEqual(seen[1], ['/v1/browsers/x', { method: 'GET', credentials: 'include' }]);
  await assert.rejects(call('/v1/browsers/gone'), (e: any) => e.status === 404);
});


/** PRIME_SCRIPT run as a page runs it, at `loc`, with a fetch that records and answers. */
function runScript(loc: { search: string; hash: string }, answer: (url: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} })) {
  const fetched: Array<[string, any]> = [];
  const window: Record<string, any> = {};
  const fetch = (url: string, init: any) => { fetched.push([url, init]); const a = answer(url); return Promise.resolve(new Response(JSON.stringify(a.body), { status: a.status })); };
  new Function('window', 'location', 'fetch', 'URLSearchParams', PRIME_SCRIPT)(window, loc, fetch, URLSearchParams);
  return { fetched, window };
}

test('the inline script (app/dashboard/layout.tsx) starts the same two reads as the page arrives; the code takes them off the window', async () => {
  _resetPrimed();
  const page = runScript({ search: `?browser=${ID}`, hash: '#browsers' }, (url) => ({ status: 200, body: url.endsWith('/live-url') ? { cdp_url: 'wss://x/?t=lv1.a.b' } : { id: ID } }));
  assert.deepEqual(page.fetched, [
    [`/v1/browsers/${ID}`, { credentials: 'include' }],
    [`/v1/browsers/${ID}/live-url`, { credentials: 'include', method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DRIVE_LINK) }],
  ]);
  const early = page.window[PRIME_GLOBAL];
  assert.equal(early.id, ID);
  // The code loads: it adopts them (no second call), and they are gone from the window.
  const r = recorder();
  assert.equal(primeFromLocation({ search: `?browser=${ID}`, hash: '#browsers' }, r.call, early.at + 300, page.window), ID);
  assert.deepEqual(r.asked, []);
  assert.equal(PRIME_GLOBAL in page.window, false);
  assert.deepEqual(await takePrimed(ID, 'link', early.at + 400), { cdp_url: 'wss://x/?t=lv1.a.b' });
  assert.deepEqual(await takePrimed(ID, 'browser', early.at + 400), { id: ID });
  // Another browser's, or an old one: left, and the code asks itself.
  for (const [g, at] of [[{ [PRIME_GLOBAL]: { ...early, id: 'brw_01OTHER0000000000000000000' } }, early.at], [{ [PRIME_GLOBAL]: early }, early.at + PRIME_TTL_MS + 1]] as const) {
    _resetPrimed();
    const r2 = recorder();
    primeFromLocation({ search: `?browser=${ID}`, hash: '#browsers' }, r2.call, at, g);
    assert.equal(r2.asked.length, 2);
    assert.equal(PRIME_GLOBAL in g, false);
  }
  // A refusal rejects with its status (signed out: 401), and nothing is left unhandled.
  const out = runScript({ search: `?browser=${ID}`, hash: '#browsers' }, () => ({ status: 401, body: { error: 'auth' } }));
  await assert.rejects(out.window[PRIME_GLOBAL].link, (e: any) => e.status === 401);
});

test('the dashboard\'s HTML carries the inline script, and the view\'s code adopts its reads', () => {
  const layout = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/layout.tsx'), 'utf8');
  assert.match(layout, /<script dangerouslySetInnerHTML=\{\{ __html: PRIME_SCRIPT \}\} \/>/);
  const view = readFileSync(join(import.meta.dirname, '..', 'app/dashboard/BrowserView.tsx'), 'utf8');
  assert.match(view, /primeFromLocation\(window\.location, /);
});
