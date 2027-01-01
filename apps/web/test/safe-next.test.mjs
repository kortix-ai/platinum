// ?next= returns the user only to a path on this origin. `/<TAB>/evil.example`
// passed the old prefix check, and location.replace strips the tab into
// `//evil.example`: an open redirect from platinum.dev, straight after sign-in.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const start = source.indexOf('function safeNext()');
const body = source.slice(start, source.indexOf('\n}\n', start) + 2);

function safeNextFor(search) {
  const window = { location: { search, origin: 'https://platinum.dev' } };
  return new Function('window', 'URLSearchParams', 'URL', `${body}; return safeNext();`)(window, URLSearchParams, URL);
}

test('same-origin paths come back as paths', () => {
  expect(safeNextFor('?next=/ptxp/app')).toBe('/ptxp/app');
  expect(safeNextFor('?next=' + encodeURIComponent('/dashboard?tab=keys#x'))).toBe('/dashboard?tab=keys#x');
});

test('anything that leaves the origin is refused, including the tab and newline spellings', () => {
  for (const n of ['//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', '/\r\n/evil.example',
    'https://evil.example/', 'javascript:alert(1)', 'evil.example', '', '\t//evil.example']) {
    expect({ n, got: safeNextFor('?next=' + encodeURIComponent(n)) }).toEqual({ n, got: null });
  }
  expect(safeNextFor('')).toBeNull();
});

test('the redirect really would have left: the browser parser turns the old accepted value into another host', () => {
  expect(new URL('/\t/evil.example', 'https://platinum.dev').host).toBe('evil.example');
});
