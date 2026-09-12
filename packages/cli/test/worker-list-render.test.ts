// `pt worker list` renders the rows the API sends TODAY, including the two
// shapes that arrived on 2026-09-05: a worker that exists only through its
// cells (#873: version null, script_name null, cells N) and `get`'s cells as an
// array. A row with a null version must show as '-', never crash on
// `.slice`, never print "null".
import { test, expect } from 'bun:test';
import { render } from '../src/output';
import { COLS } from '../src/commands/worker';

function capture(fn: () => void): string {
  const orig = process.stdout.write.bind(process.stdout); let out = '';
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
  try { fn(); } finally { (process.stdout as any).write = orig; }
  return out.replace(/\x1b\[[0-9;]*m/g, '');
}

const rows = [
  { name: 'shop', script_name: 'shop', version: '207f8bf857f44685', cells: 1 },
  { name: 'cells-only', script_name: null, version: null, cells: 1 },
];

test('a cells-only worker (version null) renders as "-" in the table, alongside a deployed one', () => {
  const out = capture(() => render(rows, 'table', COLS));
  const lines = out.trim().split('\n');
  expect(lines[0]).toMatch(/NAME\s+VERSION\s+SCRIPT\s+CELLS/);
  expect(lines.find((l) => l.startsWith('shop'))).toMatch(/207f8bf857f44685\s+shop\s+1/);
  expect(lines.find((l) => l.startsWith('cells-only'))).toMatch(/cells-only\s+-\s+-\s+1/);
  expect(out).not.toContain('null');
  expect(out).not.toContain('undefined');
});

test('json output passes the null version through untouched — a script can tell "never activated" from a version', () => {
  const out = capture(() => render(rows, 'json', COLS));
  const parsed = JSON.parse(out);
  expect(parsed[1]).toEqual({ name: 'cells-only', script_name: null, version: null, cells: 1 });
});

test("get's cells arrive as an array of {id,state}; the cells column shows the count", () => {
  const got = [{ name: 'shop', script_name: 'shop', version: '207f8bf857f44685', cells: [{ id: 'sbx_a', state: 'running' }, { id: 'sbx_b', state: 'stopped' }] }];
  const out = capture(() => render(got, 'table', COLS));
  expect(out.trim().split('\n')[1]).toMatch(/shop\s+207f8bf857f44685\s+shop\s+2$/);
});
