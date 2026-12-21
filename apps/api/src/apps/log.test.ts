// A release's log only grows, so a cursor into it never jumps.
// Run: bun test src/apps/log.test.ts
import { describe, expect, test } from 'bun:test';
import { logPage, logText, newLogText } from './log';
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
    expect(newLogText('a'.repeat(500), `${'b'.repeat(500)}\n`)).toBe(`\n…\n${'b'.repeat(500)}\n`);
    // A word that is not finished yet waits for the next look.
    expect(newLogText('', 'one tw')).toBe('one ');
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
  const output = (r: () => number, size: number) => {
    let out = '';
    while (out.length < size) {
      out += `line ${out.length} `;
      if (r() < 0.5) out += secrets[Math.floor(r() * secrets.length)];
      if (r() < 0.2) out += ` https://user:pw${out.length}@git.test/x`;
      if (r() < 0.2) out += ` https://git.test/x?private_token=pt${out.length}&ref=main`;
      out += r() < 0.8 ? '\n' : ' ';
    }
    return out;
  };
  const follow = (out: string, cuts: number[]) => {
    let have = '';
    for (const at of [...cuts, out.length]) have += newLogText(have, out.slice(0, at).slice(-32768), at === out.length, secrets);
    return have;
  };

  test('wherever the looks fall, together they are the whole output without them', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = rand(seed), out = output(r, 9000);
      const cuts = Array.from({ length: 60 }, () => Math.floor(r() * out.length)).sort((a, b) => a - b);
      expect(follow(out, cuts)).toBe(redact(out, secrets));
    }
  });
  test('also when it is longer than the window, which then loses its beginning wherever it falls', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const r = rand(seed), out = output(r, 120_000), cuts: number[] = [];
      for (let at = 5000; at < out.length; at += 3000 + Math.floor(r() * 20_000)) cuts.push(at);
      expect(follow(out, cuts)).toBe(redact(out, secrets));
    }
  });
  test('a look at every character never keeps a part of one', () => {
    const out = `a key=tok-123456-and-more b\n${PEM}\nclone https://ghp_only@git.test/x done\n`;
    let have = '';
    for (let at = 1; at <= out.length; at++) {
      have += newLogText(have, out.slice(0, at), at === out.length, secrets);
      expect(redact(out, secrets)).toStartWith(have);
    }
    expect(have).toBe('a key=[REDACTED] b\n[REDACTED]\nclone https://[REDACTED]@git.test/x done\n');
  });
  test('the word a window was cut in is left out: a URL in it has lost what marks its credential', () => {
    const cut = `hunter22@git.test/x next words.\n`.padEnd(32768, 'z\n');
    expect(newLogText('', cut)).toBe(cut.slice(cut.indexOf(' ') + 1));
    expect(newLogText('', `…(truncated)…\n${cut.slice(0, 500)}`, true)).toStartWith('next words.\n');
  });
});

describe('nothing a build printed is lost', () => {
  const look = (...windows: string[]) => windows.reduce((have, w, i) => have + newLogText(have, w, i === windows.length - 1), '');
  test('a line that says the same as an earlier one', () => {
    const steps = 'Step 1/3\nStep 2/3\nStep 3/3\n';
    expect(look('Step 1/3', steps)).toBe(steps);
    expect(look('ok\n', 'ok\nok\nok\ndone\n')).toBe('ok\nok\nok\ndone\n');
    expect(look('ok\n', '---- podman build ----\nok\nok\nok\ndone\n')).toBe('ok\nok\nok\ndone\n');
  });
  test('a long output that was never cut, whatever its length below the limit', () => {
    const line = 'x'.repeat(31_000), log = `why it failed\n${'y'.repeat(31_009)}\n`;
    expect(look(line)).toBe(line);
    expect(look(log)).toBe(log);
    expect(look(log.slice(0, 500), log)).toBe(log);
    // Three bytes a character: over 32 KiB, and still whole.
    expect(look('…'.repeat(20_000))).toBe('…'.repeat(20_000));
  });
  test('what an ended build printed after the last look at it, when that was more than a window', () => {
    const end = `…(truncated)…\n${'lost '}${'the end\n'.repeat(3000)}\n[build failed] exit 1`;
    const have = 'STEP 1\n'.padEnd(600, 'a') + '\n';
    const all = have + newLogText(have, end, true);
    expect(all).toBe(`${have}\n…\n${end.slice(end.indexOf('lost ') + 5)}`);
    expect(newLogText(all, end, true)).toBe('');
  });
  test('a build that began again on another host is followed from its beginning, once', () => {
    let have = 'STEP 1\nSTEP 2\n';
    for (const w of ['STEP 1\n', 'STEP 1\nother\n', 'STEP 1\nother\nmore\n']) have += newLogText(have, w);
    expect(have).toBe('STEP 1\nSTEP 2\n\n…\nSTEP 1\nother\nmore\n');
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
