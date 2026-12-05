// The browsers table's paging (app/dashboard/browser-list.ts). It used to ask for one page of
// 100 and show it as the whole list, so the 101st browser, still running and billing, was
// invisible with nothing saying so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAGE_MAX, fetchUpTo, medianStart, moreLabel, nextStep, startLabel } from '../app/dashboard/browser-list';

// GET /v1/browsers over `n` rows: limit 1..200, offset, { rows, total, has_more }.
function server(n: number) {
  const asked: string[] = [];
  const get = async (url: string) => {
    asked.push(url);
    const q = new URL(url, 'http://x').searchParams;
    const limit = Math.min(Math.max(Number(q.get('limit')), 1), PAGE_MAX);
    const offset = Number(q.get('offset'));
    const rows = Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, i) => ({ id: `brw_${offset + i}` }));
    return { rows, total: n, has_more: offset + rows.length < n };
  };
  return { get, asked };
}

test('a list longer than one screen says how much it is not showing', async () => {
  const s = server(250);
  const r = await fetchUpTo(s.get, '/v1/browsers', 100);
  assert.equal(r.rows.length, 100);
  assert.equal(r.total, 250);
  assert.equal(r.more, true);
  assert.deepEqual(s.asked, ['/v1/browsers?limit=100&offset=0']);
  assert.equal(moreLabel(r.rows.length, r.total), 'Showing 100 of 250');
  assert.equal(nextStep(r.rows.length, r.total), 100);
});

test('asking for more than a page reads page after page and stops at the end', async () => {
  const s = server(250);
  const r = await fetchUpTo(s.get, '/v1/browsers', 300);
  assert.equal(r.rows.length, 250);
  assert.equal(r.rows[249].id, 'brw_249');
  assert.equal(r.more, false);
  assert.deepEqual(s.asked, ['/v1/browsers?limit=200&offset=0', '/v1/browsers?limit=100&offset=200']);
  assert.equal(moreLabel(r.rows.length, r.total), '');
  assert.equal(nextStep(250, 250), 0);
  assert.equal(nextStep(200, 250), 50);
});

test('a short list is one request and no footer', async () => {
  const s = server(3);
  const r = await fetchUpTo(s.get, '/v1/browsers', 100);
  assert.equal(r.rows.length, 3);
  assert.equal(r.more, false);
  assert.equal(s.asked.length, 1);
  assert.equal(moreLabel(3, 3), '');
});

test('a list that shrank between pages cannot loop', async () => {
  let calls = 0;
  const r = await fetchUpTo(async () => { calls++; return { rows: [], total: 500, has_more: true }; }, '/v1/browsers', 300);
  assert.equal(calls, 1);
  assert.equal(r.rows.length, 0);
  assert.equal(r.more, false);
});

test('a path that already has a query keeps it', async () => {
  const s = server(5);
  await fetchUpTo(s.get, '/v1/browsers/profiles?x=1', 100);
  assert.deepEqual(s.asked, ['/v1/browsers/profiles?x=1&limit=100&offset=0']);
});

test('the browsers table reads through fetchUpTo, not one fixed page', () => {
  const src = readFileSync(join(__dirname, '../app/dashboard/BrowsersTab.tsx'), 'utf8');
  assert.ok(src.includes("fetchUpTo((url) => api.get(url, { quiet: true }), '/v1/browsers', want)"));
  assert.ok(!src.includes("'/v1/browsers?limit=100'"), 'the table must not stop at one page of 100');
  assert.ok(src.includes('moreLabel(rows.length, total)'), 'the table must say when it is not showing everything');
});

test('a start reads in tenths of a second, a dash while there is none; the median counts only the ones that started', () => {
  assert.equal(startLabel(1260), '1.3 s');
  assert.equal(startLabel(0), '0.0 s');
  assert.equal(startLabel(null), '—');
  assert.equal(startLabel(undefined), '—');
  assert.equal(medianStart([]), null);
  assert.equal(medianStart([{ started_in_ms: null }, {}]), null);
  assert.deepEqual(medianStart([{ started_in_ms: 3000 }, { started_in_ms: null }, { started_in_ms: 1000 }, { started_in_ms: 2000 }]), { ms: 2000, n: 3 });
  assert.deepEqual(medianStart([{ started_in_ms: 1000 }, { started_in_ms: 2001 }]), { ms: 1501, n: 2 });
});

test('the browsers table shows each start and the median above it', () => {
  const src = readFileSync(join(import.meta.dirname, '../app/dashboard/BrowsersTab.tsx'), 'utf8');
  assert.match(src, /h\('th', \{ title: 'How long the create took' \}, 'start'\)/);
  assert.match(src, /startLabel\(b\.started_in_ms\)/);
  assert.match(src, /const median = medianStart\(rows\);/);
  assert.match(src, /'started in ' \+ startLabel\(b\.started_in_ms\)/);
});
