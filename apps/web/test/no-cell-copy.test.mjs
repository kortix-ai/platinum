import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// THIS RELEASE SHIPS NO CELL RUNTIME AND NO WORKERS PAGE, and the dashboard must
// not talk about either.
//
// It did. The Workers tab was removed but the sandbox list's runtime filter kept
// its label -- "all runtimes (cells are under Workers)" -- and shipped to
// production that way, pointing at a page that does not exist. A dead code path
// is invisible; user-facing COPY is the opposite, and it is the thing a customer
// reads first.
//
// Quoted string literals only, so a comment explaining why something is absent
// does not trip the guard. Template literals are skipped for the same reason
// the sibling guard skips them: they are usually markup, not prose.
const ROOTS = ['app', 'components'];
const SKIP_DIRS = new Set(['node_modules', '.next', '.source', 'dist']);
// `cell` also means a table cell; only the runtime senses are forbidden.
const FORBIDDEN = /\b(celld|cells? runtime|runtime cells?|cells? are|a cell\b|the cell\b|Workers?\b)/;
// Real words that are not the runtime: a date-picker class, a grid cell, and
// React's own vocabulary. Kept narrow on purpose.
const ALLOWED = /dp-cell|cellpadding|table cell|grid cell|background workers|service worker|web worker/i;

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    if (SKIP_DIRS.has(e)) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(tsx?|jsx?|mjs)$/.test(p)) out.push(p);
  }
  return out;
}

/** Quoted literals in a source file, with line numbers; template literals and // comments skipped.
 *
 *  A CHARACTER SCANNER, not a regex. The regex version of this pomised the same
 *  thing and did not deliver: with a minimum length on the capture, the engine
 *  backtracks past a short literal and pairs the CLOSING quote of one string
 *  with the OPENING quote of the next -- on the very line this guard exists for
 *  it returned "' }, '" and never saw the offending text at all. It passed, and
 *  a guard that passes on the bug it was written for is worse than no guard.
 *  Pair quotes in order, then filter by length. */
function quoted(src) {
  const out = [];
  src.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\/\/.*$/, '');
    let j = 0;
    while (j < line.length) {
      const q = line[j];
      if (q !== "'" && q !== '"') { j++; continue; }
      let k = j + 1, buf = '';
      while (k < line.length && line[k] !== q) {
        if (line[k] === '\\') { buf += line[k + 1] ?? ''; k += 2; continue; }
        buf += line[k]; k++;
      }
      if (k >= line.length) break;      // unterminated on this line — stop, do not re-pair
      if (buf.length >= 4) out.push({ line: i + 1, text: buf });
      j = k + 1;                        // resume AFTER the closing quote
    }
  });
  return out;
}

test('no user-visible copy mentions the cell runtime or a Workers page', () => {
  const offenders = [];
  for (const root of ROOTS) {
    for (const file of walk(new URL(`../${root}`, import.meta.url).pathname)) {
      for (const { line, text } of quoted(readFileSync(file, 'utf8'))) {
        if (!FORBIDDEN.test(text) || ALLOWED.test(text)) continue;
        // Class names and import paths are not prose.
        if (/^[a-z0-9-]+(\s+[a-z0-9-]+)*$/.test(text) && !/\s(are|is|the|a)\s/.test(text)) continue;
        offenders.push(`${file.replace(/.*apps\/web\//, '')}:${line}  ${JSON.stringify(text)}`);
      }
    }
  }
  assert.deepEqual(offenders, [],
    'user-facing strings still mention the cell runtime or Workers:\n  ' + offenders.join('\n  '));
});

// ── the published docs, which are the other thing a customer reads ──────────
//
// The UI guard above scans quoted literals. Markdown has none, and the WORDS
// are innocent there: volumes.md says "each cell is 30 guest-side samples" and
// "a stale control-plane worker", and neither is the runtime. Matching on
// vocabulary would have failed those and taught someone to widen the allowlist
// until it matched nothing.
//
// So this matches on the SHAPE OF AN API THAT IS NOT THERE — a command, an
// endpoint, a client method, a runtime a caller is told to select. Those cannot
// be innocent: if the docs show it, a customer will type it, and it will 404.
//
// Internal notes are exempt. They are excluded from the site, the search index
// and the Ask-AI corpus (docs-site-exclude.txt), and their job is to record
// history that includes the parts not shipped.
const ABSENT_API = [
  [/\bpt\s+worker\b/, 'the `pt worker` CLI command'],
  [/\/v1\/workers/, 'the /v1/workers endpoints'],
  [/\b(client|pt)\.workers\b/, 'the Workers SDK client'],
  [/\bmanifest_from_wrangler\b|\bmanifestFromWrangler\b/, 'the Worker manifest helper'],
  [/runtime["'\s:=]+["']?cell\b/, 'creating a sandbox with the cell runtime'],
  [/--runtime\s+cell\b/, 'the --runtime cell CLI flag'],
  [/\bflags\.cell_runtime_enabled\b/, 'the cell runtime flag'],
  [/\bcelld\b/, 'celld'],
];

function publicDocs() {
  const root = new URL('../../../docs', import.meta.url).pathname;
  const excl = new Set(
    readFileSync(new URL('../docs-site-exclude.txt', import.meta.url).pathname, 'utf8')
      .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')));
  const out = [];
  (function walk(dir) {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (e !== 'internal' && e !== 'adr') walk(p); continue; }
      if (!e.endsWith('.md')) continue;
      if (excl.has(e) || excl.has(p.slice(root.length + 1))) continue;
      out.push(p);
    }
  })(root);
  return out;
}

test('the published docs do not document an API this release does not serve', () => {
  const docs = publicDocs();
  assert.ok(docs.length > 10, `expected to find the public docs, found ${docs.length}`);
  const offenders = [];
  for (const file of docs) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      for (const [re, what] of ABSENT_API) {
        if (re.test(line)) offenders.push(`${file.replace(/.*\/docs\//, 'docs/')}:${i + 1}  ${what}`);
      }
    });
  }
  assert.deepEqual(offenders, [],
    'published docs describe endpoints/commands that are not in this build:\n  ' + offenders.join('\n  '));
});
