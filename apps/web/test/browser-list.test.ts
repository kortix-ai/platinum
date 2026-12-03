// The browsers table's paging and filter (app/dashboard/browser-list.ts). It used to ask for one
// page of 100 and show it as the whole list, so the 101st browser, still running and billing, was
// invisible with nothing saying so (#3902). It now reads page after page by cursor, which never
// repeats or skips a row while browsers are being created, and filters by status.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAGE_MAX, STATUS_FILTERS, fetchUpTo, listPath, moreLabel, nextStep } from '../app/dashboard/browser-list';

// GET /v1/browsers over `n` rows, newest first: limit 1..100, keyset pages by `cursor`
// (c<index of the last row>), { rows, total, has_more, next_cursor }. `insertEachPage` rows are
// created at the top after every page, as browsers created while the table pages would be.
function server(n: number, opts: { insertEachPage?: number } = {}) {
  const asked: string[] = [];
  let ids = Array.from({ length: n }, (_, i) => `brw_${String(i).padStart(3, '0')}`);
  let made = 0;
  const get = async (url: string) => {
    asked.push(url);
    const q = new URL(url, 'http://x').searchParams;
    const limit = Math.min(Math.max(Number(q.get('limit')), 1), PAGE_MAX);
    const cursor = q.get('cursor');
    const from = cursor ? ids.indexOf(cursor.slice(1)) + 1 : 0;
    const rows = ids.slice(from, from + limit).map((id) => ({ id }));
    const more = from + rows.length < ids.length;
    const page = { rows, total: ids.length, has_more: more, next_cursor: more ? `c${rows[rows.length - 1].id}` : null };
    for (let i = 0; i < (opts.insertEachPage ?? 0); i++) ids = [`brw_new_${made++}`, ...ids];
    return page;
  };
  return { get, asked };
}

test('a list longer than one screen says how much it is not showing', async () => {
  const s = server(250);
  const r = await fetchUpTo(s.get, '/v1/browsers?status=active', 100);
  assert.equal(r.rows.length, 100);
  assert.equal(r.total, 250);
  assert.equal(r.more, true);
  assert.deepEqual(s.asked, ['/v1/browsers?status=active&limit=100']);
  assert.equal(moreLabel(r.rows.length, r.total), 'Showing 100 of 250');
  assert.equal(nextStep(r.rows.length, r.total), 100);
});

test('asking for more than a page reads page after page by cursor and stops at the end', async () => {
  const s = server(250);
  const r = await fetchUpTo(s.get, '/v1/browsers?status=active', 300);
  assert.equal(r.rows.length, 250);
  assert.equal(r.rows[249].id, 'brw_249');
  assert.equal(r.more, false);
  assert.deepEqual(s.asked, [
    '/v1/browsers?status=active&limit=100',
    '/v1/browsers?status=active&limit=100&cursor=cbrw_099',
    '/v1/browsers?status=active&limit=100&cursor=cbrw_199',
  ]);
  assert.equal(moreLabel(r.rows.length, r.total), '');
  assert.equal(nextStep(250, 250), 0);
  assert.equal(nextStep(200, 250), 50);
});

test('browsers created while the table pages neither repeat a row nor push one out', async () => {
  const s = server(250, { insertEachPage: 7 });
  const r = await fetchUpTo(s.get, '/v1/browsers?status=active', 250);
  const ids = r.rows.map((b: any) => b.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, Array.from({ length: 250 }, (_, i) => `brw_${String(i).padStart(3, '0')}`));
});

test('a short list is one request and no footer', async () => {
  const s = server(3);
  const r = await fetchUpTo(s.get, '/v1/browsers?status=active', 100);
  assert.equal(r.rows.length, 3);
  assert.equal(r.more, false);
  assert.equal(s.asked.length, 1);
  assert.equal(moreLabel(3, 3), '');
});

test('a list that shrank between pages, or a page with no cursor, cannot loop', async () => {
  let calls = 0;
  const r = await fetchUpTo(async () => { calls++; return { rows: [], total: 500, has_more: true, next_cursor: 'c' }; }, '/v1/browsers', 300);
  assert.equal(calls, 1);
  assert.equal(r.rows.length, 0);
  assert.equal(r.more, false);
  calls = 0;
  await fetchUpTo(async () => { calls++; return { rows: [{ id: 'a' }], total: 500, has_more: true, next_cursor: null }; }, '/v1/browsers', 300);
  assert.equal(calls, 1);
});

test('the status filter: live browsers by default; ended and all ask for the count the footer shows', () => {
  assert.deepEqual(STATUS_FILTERS.map((f) => f.value), ['active', 'running', 'paused', 'ended', 'all']);
  assert.equal(listPath('active'), '/v1/browsers?status=active');
  assert.equal(listPath('running'), '/v1/browsers?status=running');
  assert.equal(listPath('ended'), '/v1/browsers?status=ended&include=total');
  assert.equal(listPath('all'), '/v1/browsers?status=all&include=total');
});

test('the browsers table reads through fetchUpTo with the filter, not one fixed page', () => {
  const src = readFileSync(join(__dirname, '../app/dashboard/BrowsersTab.tsx'), 'utf8');
  assert.ok(src.includes("fetchUpTo((url) => api.get(url, { quiet: true }), listPath(filter), want)"));
  assert.ok(!src.includes("'/v1/browsers?limit=100'"), 'the table must not stop at one page of 100');
  assert.ok(src.includes('moreLabel(rows.length, total)'), 'the table must say when it is not showing everything');
  assert.ok(src.includes('STATUS_FILTERS.map('), 'the table offers the status filter');
});
