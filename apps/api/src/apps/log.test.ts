// A release's log only grows, so a cursor into it never jumps.
// Run: bun test src/apps/log.test.ts
import { describe, expect, test } from 'bun:test';
import { endedLog, logPage, logText, newLogText, uncut } from './log';
import { redact } from './redact';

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

test('a look at every character of a growing output, and one at its end, keep it whole and no part of a secret', () => {
  const secrets = ['tok-123456', 'one two', 'first line\nsecond line\nQ=='];
  const out = `Step 1/3 key=tok-123456\nStep 2/3\n${secrets[2]}\nStep 3/3 https://ghp_only@git.test/x one two\nStep 3/3`;
  let have = '';
  for (let at = 1; at <= out.length; at++) have += newLogText(have, redact(out.slice(0, at), secrets, at < out.length), at === out.length);
  expect(have).toBe('Step 1/3 key=[REDACTED]\nStep 2/3\n[REDACTED]\nStep 3/3 https://[REDACTED]@git.test/x [REDACTED]\nStep 3/3');
});

test('a window loses the word it was cut in, and only when it was cut', () => {
  const cut = `hunter22@git.test/x next words.\n`.padEnd(32768, 'z\n');
  expect(uncut(cut)).toBe(cut.slice(cut.indexOf(' ') + 1));
  expect(uncut(`…(truncated)…\n${cut.slice(0, 500)}`)).toStartWith('next words.\n');
  for (const whole of ['', 'short', cut.slice(1), '…'.repeat(20_000)]) expect(uncut(whole)).toBe(whole);
  // One word as long as the window is not all given up.
  expect(uncut('x'.repeat(32768))).toBe('x'.repeat(32768 - 1024));
});

test('a secret an ended build was stopped inside is found, whatever was added after it', () => {
  const s = ['alpha-diagnostics-777'];
  for (const note of ['\n\n[build failed] exit 1', '\n[cancel] build cancelled by user', '\n[reconcile] build host lost', '\n[reconcile: build delivered but no heartbeat for 5 min]', '\n[ratify] no rootfs']) {
    expect(endedLog(`one\nkey=alpha-diagnostics-${note}`, s)).toBe(`one\nkey=[REDACTED]${note}`);
  }
  expect(endedLog('one\n\n[build failed] got alpha-diagnostics-777', s)).toBe('one\n\n[build failed] got [REDACTED]');
  expect(endedLog('one alpha-diagnostics-\n[other] two', s)).toBe('one alpha-diagnostics-\n[other] two');
});

test('a page is the text after the cursor; a cursor past the end or not a number is safe', () => {
  const text = logText({ build: 'built', app: 'crashed' });
  expect(text).toBe('built\n---- app log ----\ncrashed');
  expect(logPage(text, 5)).toEqual({ text: text.slice(5), cursor: text.length });
  expect(logPage(text, 1e9)).toEqual({ text: '', cursor: text.length });
  expect(logPage(text, NaN).text).toBe(text);
  expect(text.startsWith(logText({ build: 'built', app: null }))).toBe(true);
});
