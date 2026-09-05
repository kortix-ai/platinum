// The Workers tab's pure decisions, claimed: how versions are ordered (newest
// first, the active one never buried on a tie), what an activation tells the
// operator about running cells, and what the search box keeps. node:test like
// the other web tests — the web tsconfig has no bun types (CI typecheck failed
// on `bun:test`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { orderVersions, activationHint, filterWorkers } from '../app/dashboard/WorkersTab';

test('versions list newest first; on equal timestamps the active version comes first', () => {
  const out = orderVersions([
    { version: 'aaaaaaaaaaaaaaaa', uploaded_at: '2026-09-05T01:00:00Z', active: false },
    { version: 'bbbbbbbbbbbbbbbb', uploaded_at: '2026-09-05T03:00:00Z', active: false },
    { version: 'cccccccccccccccc', uploaded_at: '2026-09-05T03:00:00Z', active: true },   // alphabetically LAST — only the tie-break puts it first
    { version: 'dddddddddddddddd', uploaded_at: null, active: false },
  ]);
  assert.deepEqual(out.map((v) => v.version), ['cccccccccccccccc', 'bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 'dddddddddddddddd']);
});

test('an activation with running cells says how many to restart; without any, just the version', () => {
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: true, cells: [{ id: 'a' }, { id: 'b' }] }),
    'shop → 5e515fcb2b5f8958 — restart 2 cells to load it (celld reads the version at boot)');
  assert.match(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: true, cells: [{ id: 'a' }] }), /restart 1 cell to/);
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: false, cells: [] }), 'shop → 5e515fcb2b5f8958');
});

const rows = [
  { name: 'shop',      script_name: 'shop-worker',  version: '5e515fcb2b5f8958', cells: 2 },
  { name: 'Checkout',  script_name: 'checkout',     version: 'ABCDEF0123456789', cells: 0 },
  { name: 'mailer',    script_name: null,           version: null,               cells: 1 },   // never activated — no version to match on
];
const names = (out: any[]) => out.map((w) => w.name);

test('search: an empty or whitespace query keeps every worker, in the given order', () => {
  assert.deepEqual(filterWorkers(rows, ''), rows);
  assert.deepEqual(filterWorkers(rows, '   '), rows);
  assert.deepEqual(filterWorkers(rows, undefined as any), rows);
  assert.deepEqual(filterWorkers(undefined as any, 'shop'), []);
});

test('search matches the worker name as a substring, case-insensitively, trimming the query', () => {
  assert.deepEqual(names(filterWorkers(rows, 'SHOP')), ['shop']);
  assert.deepEqual(names(filterWorkers(rows, 'check')), ['Checkout']);
  assert.deepEqual(names(filterWorkers(rows, '  mail ')), ['mailer']);
  assert.deepEqual(names(filterWorkers(rows, 'o')), ['shop', 'Checkout']);   // substring, not prefix — 'shOp', 'checkOut'
});

test('search matches the active version by PREFIX only, case-insensitively', () => {
  assert.deepEqual(names(filterWorkers(rows, '5e51')), ['shop']);
  assert.deepEqual(names(filterWorkers(rows, 'abcdef')), ['Checkout']);      // stored upper-case, typed lower-case
  assert.deepEqual(names(filterWorkers(rows, '5FCB2B')), []);                // inside the hash, not a prefix
  assert.deepEqual(names(filterWorkers(rows, 'ABCDEF0123456789')), ['Checkout']);   // the whole hash is a prefix of itself
});

test('search also matches the script name; no match at all returns []', () => {
  assert.deepEqual(names(filterWorkers(rows, 'shop-worker')), ['shop']);
  assert.deepEqual(filterWorkers(rows, 'nothing-here'), []);
  assert.deepEqual(filterWorkers([], 'shop'), []);
});
