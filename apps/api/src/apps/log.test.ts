// A release's log only grows, so a cursor into it never jumps.
// Run: bun test src/apps/log.test.ts
import { describe, expect, test } from 'bun:test';
import { logPage, logText, newLogText } from './log';

describe('following a build through a window that slides and is rewritten', () => {
  test('each look adds only what is new, and together they are the whole output', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(i % 60)}\n`);
    let out = '', have = '';
    for (const l of lines) {
      out += l;
      if (out.length % 7 === 0) have += newLogText(have, out.slice(-32768));
    }
    have += newLogText(have, out.slice(-32768));
    expect(have).toBe(out);
  });
  test('more than a window between two looks is marked, not glued together', () => {
    expect(newLogText('a'.repeat(500), 'b'.repeat(500))).toBe(`\n…\n${'b'.repeat(500)}`);
  });
  test('the rewritten summary of an ended build adds its failure line, once', () => {
    const have = 'STEP 1\nboom\n';
    const more = newLogText(have, '---- podman build ----\nSTEP 1\nother\n\n[build failed] exit 1', true);
    expect(more).toBe('\n[build failed] exit 1\n');
    expect(newLogText(have + more, '---- podman build ----\nSTEP 1\nother\n\n[build failed] exit 1', true).replace(/\s/g, '')).toBe('');
  });
});

test('a page is the text after the cursor; a cursor past the end or not a number is safe', () => {
  const text = logText({ build: 'built', app: 'crashed' });
  expect(text).toBe('built\n---- app log ----\ncrashed');
  expect(logPage(text, 5)).toEqual({ text: text.slice(5), cursor: text.length });
  expect(logPage(text, 1e9)).toEqual({ text: '', cursor: text.length });
  expect(logPage(text, NaN).text).toBe(text);
  expect(text.startsWith(logText({ build: 'built', app: null }))).toBe(true);
});
