// A release's log only grows, so a cursor into it never jumps.
// Run: bun test src/apps/log.test.ts
import { describe, expect, test } from 'bun:test';
import { logPage, logText, newLogText, wholeLines } from './log';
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

describe('following a build that prints its secrets', () => {
  const PEM = `-----BEGIN KEY-----\n${'MIIabcdEFGH1234'.repeat(4)}\n${'zyxWVUTS98765/+='.repeat(4)}\nQ==\n-----END KEY-----`;
  const secrets = ['tok-123456', 'tok-123456-and-more', 'correct horse battery', PEM, 'and-more-of-it', '4711', 'x9', 'q r'];
  // A small repeatable generator: the same looks on every run.
  const rand = (seed: number) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const follow = (out: string, cuts: number[]) => {
    let have = '';
    for (const at of [...cuts, out.length]) have += newLogText(have, redact(wholeLines(out.slice(0, at).slice(-32768)), secrets, at < out.length), at === out.length);
    return have;
  };

  test('wherever the looks fall, together they are the whole output without them', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rand(seed);
      let out = '';
      while (out.length < 9000) {
        out += `line ${out.length} `;
        if (r() < 0.5) out += secrets[Math.floor(r() * secrets.length)];
        if (r() < 0.2) out += ` https://user:pw${out.length}@git.test/x`;
        if (r() < 0.2) out += ` https://git.test/x?private_token=pt${out.length}&ref=main`;
        out += r() < 0.8 ? '\n' : ' ';
      }
      const cuts = Array.from({ length: 60 }, () => Math.floor(r() * out.length)).sort((a, b) => a - b);
      expect(follow(out, cuts)).toBe(redact(out, secrets));
    }
  });
  test('a look at every character never keeps a part of one', () => {
    const out = `a key=tok-123456-and-more b\n${PEM}\nclone https://ghp_only@git.test/x done\n`;
    let have = '';
    for (let at = 1; at <= out.length; at++) {
      have += newLogText(have, redact(out.slice(0, at), secrets, at < out.length));
      expect(redact(out, secrets)).toStartWith(have);
    }
    expect(have).toBe('a key=[REDACTED] b\n[REDACTED]\nclone https://[REDACTED]@git.test/x done\n');
  });
  test('a first line the window may have cut is dropped: a URL in it has lost what marks its credential', () => {
    const cut = `hunter22@git.test/x\n${'y'.repeat(40)}\n`.padEnd(32768, 'z\n');
    expect(wholeLines(cut)).toBe(cut.slice(cut.indexOf('\n') + 1));
    expect(wholeLines(`…(truncated)…\n${cut}`)).not.toContain('hunter22');
    expect(wholeLines('short\nlog')).toBe('short\nlog');
    expect(wholeLines('x'.repeat(40_000))).toBe('');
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
