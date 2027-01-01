// The Workers tab's pure decisions, claimed: how versions are ordered (newest
// first, the active one never buried on a tie), what an activation tells the
// operator about running cells, and what the search box keeps. node:test like
// the other web tests — the web tsconfig has no bun types (CI typecheck failed
// on `bun:test`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { orderVersions, activationHint, filterWorkers, detailTabs, defaultDetailTab, resolveDetailTab } from '../app/dashboard/WorkersTab';

// THE DRAWER DOES NOT OFFER A CELL WHAT ANSWERS 501. A cell has no terminal,
// files or snapshots (runtimeGate.int.test.ts pins the 501s); until
// 2026-09-05 the sandbox drawer opened every cell on a Terminal tab that could
// only fail, and its logs — the one thing an operator opens a cell for — were
// reachable from the Workers tab alone (owner: "i told you if we have some
// access like logs or console for the cell thing").
test('a cell\'s drawer opens on Logs and lists nothing that 501s; a microVM keeps Terminal/Files/Snapshots', () => {
  const ids = (o: Parameters<typeof detailTabs>[0]) => detailTabs(o).map((t) => t.id);
  assert.deepEqual(ids({ isCell: true, mobile: false }), ['logs', 'ports', 'settings']);
  assert.deepEqual(ids({ isCell: false, mobile: false }), ['terminal', 'files', 'ports', 'snapshots', 'settings']);
  assert.deepEqual(ids({ isCell: true, mobile: true }), ['overview', 'logs', 'ports', 'settings']);
  assert.equal(defaultDetailTab({ isCell: true, mobile: false }), 'logs');
  assert.equal(defaultDetailTab({ isCell: false, mobile: false }), 'terminal');
  assert.equal(defaultDetailTab({ isCell: true, mobile: true }), 'overview');
});

// A QUICK ACTION OPENS THE DRAWER ON ITS OWN TAB. Terminal, logs and the ⋯ menu's
// Files, Snapshots and Network all land on that tab; a tab this box does not
// have falls back to the default instead of rendering nothing.
test('a quick action preselects its tab, and only a tab the box has', () => {
  const vm = { isCell: false, mobile: false };
  const cell = { isCell: true, mobile: false };
  for (const tab of ['terminal', 'files', 'ports', 'snapshots']) assert.equal(resolveDetailTab(tab, vm), tab);
  assert.equal(resolveDetailTab(null, vm), 'terminal');
  assert.equal(resolveDetailTab('logs', cell), 'logs');
  assert.equal(resolveDetailTab('files', cell), 'logs');
  assert.equal(resolveDetailTab('terminal', { isCell: false, mobile: true }), 'terminal');
  assert.equal(resolveDetailTab(null, { isCell: false, mobile: true }), 'overview');
  assert.equal(resolveDetailTab('overview', vm), 'terminal');
});

// COPY IS NOT MARKDOWN. The tab once wrote 'deploy with `pt worker deploy` — no
// storage credentials' into a <span>, so the dashboard showed the backticks
// (owner, 2026-09-05: "wtf is this ass text"). A command inside a sentence is a
// <code> element (the `code()` helper); a backtick inside a quoted string
// literal is the bug reintroduced. Template literals are not quoted strings
// and are untouched by this.
/** Every '…' / "…" string literal in a TS source, with its line — template literals (and the
 *  quotes inside their `${…}`) and `//` comments are skipped, so only real quoted prose is judged. */
export function quotedLiterals(src: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let i = 0, line = 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); const chunk = src.slice(i, e < 0 ? src.length : e + 2); line += chunk.split('\n').length - 1; i += chunk.length; continue; }
    if (c === '`') {                       // template literal: skip it, including nested `${ … }` expressions
      i++; let depth = 0;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '\n') line++;
        if (depth === 0 && src[i] === '`') { i++; break; }
        if (src[i] === '$' && src[i + 1] === '{') { depth++; i += 2; continue; }
        if (depth > 0 && src[i] === '}') { depth--; i++; continue; }
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      const start = line; let j = i + 1, text = '';
      while (j < src.length && src[j] !== c && src[j] !== '\n') { if (src[j] === '\\') { text += src[j + 1] ?? ''; j += 2; continue; } text += src[j++]; }
      out.push({ line: start, text }); i = j + 1; continue;
    }
    i++;
  }
  return out;
}

test('no user-facing string in WorkersTab carries a backtick — commands render as <code>', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../app/dashboard/WorkersTab.tsx'), 'utf8');
  const offenders = quotedLiterals(src).filter((s) => s.text.includes('`')).map((s) => `${s.line}: ${s.text.slice(0, 90)}`);
  assert.deepEqual(offenders, [], `backticks inside quoted prose:\n${offenders.join('\n')}`);
  assert.ok(src.includes("h('code', {"), 'the <code> helper is how a command is rendered');
});

test('quotedLiterals judges quoted strings only — template literals and comments are not prose', () => {
  const sample = "const a = 'x `y` z';\n// 'commented `tick`'\nconst t = `tpl ${plural(n, 'line')} \\`esc\\``;\nconst b = \"ok\";";
  assert.deepEqual(quotedLiterals(sample), [{ line: 1, text: 'x `y` z' }, { line: 4, text: 'ok' }]);
});

test('versions list newest first; on equal timestamps the active version comes first', () => {
  const out = orderVersions([
    { version: 'aaaaaaaaaaaaaaaa', uploaded_at: '2026-09-05T01:00:00Z', active: false },
    { version: 'bbbbbbbbbbbbbbbb', uploaded_at: '2026-09-05T03:00:00Z', active: false },
    { version: 'cccccccccccccccc', uploaded_at: '2026-09-05T03:00:00Z', active: true },   // alphabetically LAST — only the tie-break puts it first
    { version: 'dddddddddddddddd', uploaded_at: null, active: false },
  ]);
  assert.deepEqual(out.map((v) => v.version), ['cccccccccccccccc', 'bbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaa', 'dddddddddddddddd']);
});

test('an activation says what running cells will do; without any, just the version', () => {
  // celld 0.6: cells adopt the pointer in place.
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: false, cells: [{ id: 'a' }, { id: 'b' }] }),
    'shop → 5e515fcb2b5f8958 — 2 running cells adopt it within 30 s');
  assert.match(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: false, cells: [{ id: 'a' }] }), /1 running cell adopts it/);
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: false, cells: [] }), 'shop → 5e515fcb2b5f8958');
  // An older control plane still says restart, and the page still passes that on.
  assert.equal(activationHint('shop', { version: '5e515fcb2b5f8958', restart_required: true, cells: [{ id: 'a' }, { id: 'b' }] }),
    'shop → 5e515fcb2b5f8958 — restart 2 cells to load it (celld reads the version at boot)');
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

// ── cell logs: GET /v1/sandboxes/{id}/logs ─────────────────────────────────
// The query the panel sends, the sentence it shows when the read fails, and the
// heading over the block — the parts that do not need a browser.
import { logsQuery, describeLogsError, logsTitle, canStartFrom, LOG_TAIL_DEFAULT, LOG_TAIL_MAX, LOG_TAILS, CELL_LOG_SOURCES } from '../app/dashboard/WorkersTab';

test('logsQuery: no source → the key is omitted (the server picks celld); the tail is always explicit', () => {
  assert.equal(logsQuery(), '?tail=200');
  assert.equal(logsQuery(null, null), '?tail=200');
  assert.equal(logsQuery('', undefined), '?tail=200');
  assert.equal(logsQuery('   ', 1000), '?tail=1000');
  assert.equal(LOG_TAIL_DEFAULT, 200);
});

test('logsQuery: source first, then tail; the source is trimmed and URL-encoded', () => {
  assert.equal(logsQuery('boot', 1000), '?source=boot&tail=1000');
  assert.equal(logsQuery(' celld ', '2000'), '?source=celld&tail=2000');
  assert.equal(logsQuery('a b&c', 200), '?source=a%20b%26c&tail=200');
});

test('logsQuery: the tail is clamped to the route\'s 1..2000 so the request never earns a 400 for it', () => {
  assert.equal(LOG_TAIL_MAX, 2000);
  assert.equal(logsQuery('celld', 5000), '?source=celld&tail=2000');
  assert.equal(logsQuery('celld', 2001), '?source=celld&tail=2000');
  assert.equal(logsQuery('celld', 0), '?source=celld&tail=1');
  assert.equal(logsQuery('celld', -7), '?source=celld&tail=1');
  assert.equal(logsQuery('celld', 999.9), '?source=celld&tail=999');   // an integer, floored
  assert.equal(logsQuery('celld', NaN), '?source=celld&tail=200');     // unusable → the default, not 1
  assert.equal(logsQuery('celld', 'lots'), '?source=celld&tail=200');
  assert.equal(logsQuery('celld', Infinity), '?source=celld&tail=200');
  for (const n of LOG_TAILS) assert.ok(n >= 1 && n <= LOG_TAIL_MAX, `selector option ${n} is within the route's bounds`);
});

test('409 is the stopped cell, worded as an invitation to start it — unless the state cannot be started from', () => {
  assert.equal(describeLogsError(409, { error: 'sandbox not running', code: 'sandbox_not_running', state: 'stopped' }),
    'cell is stopped — start it to read its logs');
  assert.equal(describeLogsError(409, { state: 'archived' }), 'cell is archived — start it to read its logs');
  assert.equal(describeLogsError(409, {}), 'cell is stopped — start it to read its logs');   // no state → assume stopped
  assert.equal(describeLogsError(409, { state: 'starting' }), 'cell is starting — its logs are readable once it is running');
  assert.equal(canStartFrom('stopped'), true);
  assert.equal(canStartFrom('archived'), true);
  assert.equal(canStartFrom(undefined), true);
  assert.equal(canStartFrom('starting'), false);
  assert.equal(canStartFrom('running'), false);
});

test('400 names the files the cell really has; the other statuses each get their own sentence', () => {
  assert.equal(describeLogsError(400, { error: 'unknown_source', sources: ['celld', 'boot'] }), 'unknown log source — this cell has: celld, boot');
  assert.equal(describeLogsError(400, { error: 'tail must be an integer in [1, 2000]' }), 'bad request — tail must be an integer in [1, 2000]');
  assert.equal(describeLogsError(400, null), 'bad request');
  assert.equal(describeLogsError(404, { error: 'not found' }), 'cell not found — it may have been deleted');
  assert.match(describeLogsError(501, { error: 'runtime_capability_unsupported' }), /cannot read logs/);
  assert.match(describeLogsError(429, {}), /rate limited/);
  assert.match(describeLogsError(502, { error: 'guest_command_failed' }), /could not run the log read/);
  assert.match(describeLogsError(504, { error: 'guest_timeout' }), /took too long/);
  // Not the generic sentence for any of the mapped statuses.
  for (const s of [400, 404, 409, 429, 501, 502, 504]) assert.notEqual(describeLogsError(s, {}), `HTTP ${s}`);
});

test('an unmapped failure shows the server\'s own error, else the status, else a plain "request failed"', () => {
  assert.equal(describeLogsError(500, { error: 'boom' }), 'boom');
  assert.equal(describeLogsError(500, 'plain text body'), 'plain text body');
  assert.equal(describeLogsError(500, {}), 'HTTP 500');
  assert.equal(describeLogsError(undefined, null), 'request failed');
});

test('logsTitle: the file, the count, and whether older lines were cut; a missing file says so', () => {
  const base = { source: 'celld', path: '/var/log/celld-0.log', sources: ['celld', 'boot'], exists: true, truncated: false };
  assert.equal(logsTitle({ ...base, lines: ['a', 'b', 'c'] }), 'celld · /var/log/celld-0.log · 3 lines');
  assert.equal(logsTitle({ ...base, lines: ['a'] }), 'celld · /var/log/celld-0.log · 1 line');
  assert.equal(logsTitle({ ...base, lines: ['a', 'b'], truncated: true }), 'celld · /var/log/celld-0.log · last 2 lines — older lines cut');
  assert.equal(logsTitle({ ...base, lines: [] }), 'celld · /var/log/celld-0.log · empty');
  assert.equal(logsTitle({ ...base, exists: false, lines: [] }), 'celld · /var/log/celld-0.log · no log file yet');
  assert.equal(logsTitle({ source: 'boot', lines: ['x'] }), 'boot · 1 line');   // no path → no separator for it
  assert.equal(logsTitle(null), '');
  assert.deepEqual(CELL_LOG_SOURCES, ['celld', 'boot']);   // the strip before the first answer names the real ones
});
