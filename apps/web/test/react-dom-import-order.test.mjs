// react-dom/client decides at import whether the DOM fires `input` events, and
// bun runs every test file in one process, so the first file to load it decides
// for all of them. Loaded before any DOM exists, React never hears an input's
// typing in any later file: forgot-password's two typing tests failed whenever
// CI's directory order ran spawn-sandbox-modal-runtime first (2026-10-31). Load
// it with `await import('react-dom/client')` after a DOM is on globalThis.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';

test('no web test imports react-dom/client before a DOM exists', () => {
  const dir = new URL('./', import.meta.url);
  const offenders = readdirSync(dir)
    .filter(f => /\.(m?js|tsx?)$/.test(f))
    // `import { x } from 'react-dom/client'` and a bare `import 'react-dom/client'`.
    .filter(f => /^\s*import\s+(?:[^;'"]*\sfrom\s+)?['"]react-dom\/client['"]/m.test(readFileSync(new URL(f, dir), 'utf8')));
  expect(offenders).toEqual([]);
});

test('the guard catches both static forms and lets the dynamic one through', () => {
  const re = /^\s*import\s+(?:[^;'"]*\sfrom\s+)?['"]react-dom\/client['"]/m;
  expect(re.test("import { createRoot } from 'react-dom/client';")).toBe(true);
  expect(re.test("import 'react-dom/client';")).toBe(true);
  expect(re.test("const { createRoot } = await import('react-dom/client');")).toBe(false);
  expect(re.test("import { renderToStaticMarkup } from 'react-dom/server';")).toBe(false);
});
