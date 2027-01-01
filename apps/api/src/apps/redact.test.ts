// What is taken out of text a build or an app printed, and what it costs.
// Run: bun test src/apps/redact.test.ts
import { describe, expect, test } from 'bun:test';
import { mark, redact, redactError } from './redact';

describe('the credentials of a URL', () => {
  test('any userinfo of an http URL, a password of any other, and nothing else', () => {
    for (const [text, out] of [
      ['clone https://bob:pw@h/x', 'clone https://[REDACTED]@h/x'],
      ['clone https://ghp_abc@h/x', 'clone https://[REDACTED]@h/x'],
      ['clone https://ghp_abc:@h/x', 'clone https://[REDACTED]@h/x'],
      ['clone HTTPS://:pw@h/x', 'clone HTTPS://[REDACTED]@h/x'],
      ['git+https://ghp_abc@h/x', 'git+https://[REDACTED]@h/x'],
      ['redis://:pw@h:6379/0', 'redis://[REDACTED]@h:6379/0'],
      ['postgres://app:p@w@db:5432/x', 'postgres://[REDACTED]@db:5432/x'],
      ['{"url":"https://bob:pw@h/x"}', '{"url":"https://[REDACTED]@h/x"}'],
      ['clone https:///bob:pw@h/x', 'clone https:///[REDACTED]@h/x'],
      ['https://a:b@h1 https://c:d@h2', 'https://[REDACTED]@h1 https://[REDACTED]@h2'],
    ]) expect(redact(text!, [])).toBe(out!);
    for (const text of ['ssh://git@github.com/a/b', 'https://h/a@2x.png', 'https://h:80/a?b=c#d', 'mail bob@h.test', '://', 'https://@h/']) expect(redact(text, [])).toBe(text);
  });
  test('credential parameters of a query or a fragment, by name; the others stay', () => {
    for (const name of ['token', 'access_token', 'private_token', 'Password', 'auth', 'authorization', 'key', 'api_key', 'apikey', 'client_secret', 'X-Amz-Signature', 'sig', 'pass', '%74oken']) {
      expect(redact(`GET https://h/x?a=1&${name}=v4lue&b=2`, [])).toBe(`GET https://h/x?a=1&${name}=[REDACTED]&b=2`);
      expect(redact(`to https://h/cb#${name}=v4lue`, [])).toBe(`to https://h/cb#${name}=[REDACTED]`);
    }
    for (const text of ['https://h/x?author=bob&page=2', 'https://h/x#section', 'token=left']) expect(redact(text, [])).toBe(text);
  });
  test('doing it twice changes nothing', () => {
    const once = redact('https://bob:pw@h/x?token=t tok-123456', ['tok-123456']);
    expect(redact(once, ['tok-123456'])).toBe(once);
  });
});

describe('the secrets it is given', () => {
  test('overlapping ones go as one', () => {
    expect(redact('x abcdefgh y', ['abcdef', 'cdefgh'])).toBe('x [REDACTED] y');
  });
  test('a short one goes too, wherever it is printed', () => {
    expect(redact('pin=4711 or x4711y', ['4711'])).toBe('pin=[REDACTED] or x[REDACTED]y');
    for (const line of ['pin abc', 'PIN=abc', '{"pin":"abc"}', "pin='abc', ok", 'pin is abc.', 'abc', 'a/abc/b', 'b:abc@h', 'pin abc\n']) {
      expect(redact(line, ['abc'])).toBe(line.replace('abc', '[REDACTED]'));
      expect(redact(line, ['abc\n'])).toBe(line.replace('abc', '[REDACTED]'));
    }
    expect(redact('PIN=!@! x', ['!@!'])).toBe('PIN=[REDACTED] x');
    expect(redact('a_7_b n=7', ['7'])).toBe('a_[REDACTED]_b n=[REDACTED]');
    // The limit: a letter or a digit right next to it.
    expect(redact('ID=prefixabc abc1 4abc', ['abc'])).toBe('ID=prefixabc abc1 4abc');
  });
  test('space that is part of a secret counts towards its length, and stays in the text', () => {
    expect(redact('PIN123\nnext', ['123\n'])).toBe('PIN[REDACTED]\nnext');
    expect(redact('PIN123 next', ['123\n'])).toBe('PIN123 next');
    expect(redact('a 12  b12', ['  12  '])).toBe('a [REDACTED]  b12');
    expect(redact(`x7${' '.repeat(200)}y`, [`7${' '.repeat(200)}`])).toBe(`x[REDACTED]${' '.repeat(200)}y`);
  });
  test('a very short one leaves an ordinary line readable', () => {
    const line = '#12 3.415 added 1204 packages from node:20.11-alpine in 11s, on port 8080 (production)';
    expect(redact(line, ['1', 'a', 'on', 'pro', 'dd', '', ' ', '\n'])).toBe(line.replace(', on port', ', [REDACTED] port'));
    expect(redact('a }\nb {\n', ['{\n  "key": "v4lue-here"\n}'])).toBe('a }\nb {\n');
  });
  test('each line of a longer one, and the part of one a cut left at either end', () => {
    const pem = 'BEGIN-KEY\nline-one-of-it\nline-two-of-it\nEND-KEY';
    expect(redact(pem, [pem])).toBe('[REDACTED]');
    expect(redact('got line-two-of-it here', [pem])).toBe('got [REDACTED] here');
    expect(redact('of-the-secret and then the-beg', ['the-beginning-of-the-secret'])).toBe('[REDACTED] and then [REDACTED]');
    const long = Array.from({ length: 400 }, (_, i) => i.toString(36)).join('-');
    expect(redact(`a ${long} b ${long.slice(0, 700)}`, [long])).toBe('a [REDACTED] b [REDACTED]');
  });
  test('for a text that grows, each answer is how the next begins, and the last is the whole one', () => {
    const s = ['tok-123456', 'two words here', 'abc', '!@!', 'x y', 'first line\nsecond line\nQ==\n}'];
    const text = `pin abc, PIN=!@! x y\nkey=tok-123456 is two words here\n${s[5]}\nclone https://bob:pw@h/x?token=t&a=b abcd tok-12 end\n`;
    let had = '';
    for (let n = 0; n <= text.length; n++) {
      const now = redact(text.slice(0, n), s, true);
      expect(now).toStartWith(had);
      had = now;
    }
    expect(redact(text, s)).toBe(had);
    expect(had).toBe('pin [REDACTED], PIN=[REDACTED] [REDACTED]\nkey=[REDACTED] is [REDACTED]\n[REDACTED]\nclone https://[REDACTED]@h/x?token=[REDACTED]&a=b abcd tok-12 end\n');
  });
  test('text that begins inside a secret is held until it is known to have left it', () => {
    const s = ['prefix hello world', 'abcdef-lastpart'];
    expect(redact('hello ', s, true)).toBe('');
    expect(redact('hello world done\n', s, true)).toBe('[REDACTED] done\n');
    expect(redact('hello there done\n', s, true)).toBe('hello there done\n');
    // All there is, is a part of one: its end, or its middle.
    expect(redact('lastpart', s)).toBe('[REDACTED]');
    expect(redact('cdef-last', s)).toBe('[REDACTED]');
    expect(redact('last', s)).toBe('last');
  });
  test('the contract holds for any secrets, and any text cut anywhere', () => {
    let seed = 7;
    const r = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const word = (n: number, of = 'ab \n-') => Array.from({ length: 1 + r(n) }, () => of[r(of.length)]).join('');
    for (let run = 0; run < 3000; run++) {
      const secrets = Array.from({ length: 1 + r(3) }, () => word(run % 10 ? 14 : 150));
      let text = '';
      while (text.length < 60) text += r(3) ? word(8) : r(4) ? secrets[r(secrets.length)] : `https://${word(4, 'ab')}@h?token=${word(3, 'ab')} `;
      text = text.slice(r(30));
      let had = '';
      for (let n = 0; n <= text.length; n++) {
        const now = redact(text.slice(0, n), secrets, true);
        if (!now.startsWith(had)) throw new Error(JSON.stringify({ secrets, text: text.slice(0, n), had, now }));
        had = now;
      }
      const whole = redact(text, secrets);
      if (!whole.startsWith(had)) throw new Error(JSON.stringify({ secrets, text, had, whole }));
      for (const s of secrets) if (s.trim() && s.length >= 4 && whole.replaceAll('[REDACTED]', '\0').includes(s.trim().length >= 4 ? s.trim() : s)) throw new Error(JSON.stringify({ secrets, text, whole }));
    }
  }, 30_000);   // 3,000 rounds take 3 s on a quiet machine, and the limit is 5 s when none is given
  test('text that is still growing stops before what may become one', () => {
    const s = ['tok-123456', 'two words here'];
    expect(redact('a tok-12', s, true)).toBe('a ');
    expect(redact('a two words ', s, true)).toBe('a ');
    expect(redact('a tok-123456 b ', s, true)).toBe('a [REDACTED] b ');
    expect(redact('a tok-123456 b', s)).toBe('a [REDACTED] b');
    // Not known yet to be a token of its own.
    expect(redact('pin abc', ['abc'], true)).toBe('pin ');
    expect(redact('pin x y', ['x y'], true)).toBe('pin ');
  });
});

test('a build\'s error as its host words it: what a cut left of a secret goes too', () => {
  const s = ['alpha-diagnostics-777'];
  const by = 'rootfs build: exit status 1 — ';
  expect(redactError(`${by}E: got alpha-diagnostics-777 from alpha-diag…`, s)).toBe(`${by}E: got [REDACTED] from [REDACTED]…`);
  expect(redactError(`${by}nostics-777: no space left on device`, s)).toBe(`${by}[REDACTED]: no space left on device`);
  expect(redactError(`${by}got alpha-diag… [reconcile: build host lost]`, s)).toBe(`${by}got [REDACTED]… [reconcile: build host lost]`);
  for (const plain of ['podman build: exit status 1', `${by}E: no package a… b — c…`, '', '…', '— ']) expect(redactError(plain, s)).toBe(plain);
});

test('what is marked stays as it is when it is read again, also for a value that is the mark\'s own word', () => {
  for (const s of [['REDACTED'], ['alpha-777', 'RED'], ['[REDACTED]']]) {
    const once = redact(`a ${s[0]} https://${s[0]}@x.test/?token=${s[0]} b`, s);
    expect(redact(once, s)).toBe(once);
    expect(redactError(once, s)).toBe(once);
  }
  expect(redact('a REDACTED b', ['REDACTED'])).toBe('a [REDACTED] b');
});

describe('a text that is marked once and then cut', () => {
  const lines = (text: string, secrets: string[], growing = false) => {
    const m = mark(text, secrets, growing), out: string[] = [];
    for (let from = 0, nl = 0; (nl = text.indexOf('\n', from)) >= 0 && nl < m.settled; from = nl + 1) out.push(m.slice(from, nl));
    return out;
  };
  test('a credential that goes over several lines is gone from each, also from one that is too short to look for', () => {
    const pem = '-----BEGIN-----\nline-one-of-it\nQ==\n-----END-----';
    expect(lines(`key=${pem} ok\nnext Q==\n`, [pem])).toEqual(['key=[REDACTED]', '[REDACTED]', '[REDACTED]', '[REDACTED] ok', 'next Q==']);
    // A line by itself says nothing of what it is a part of.
    expect(redact('Q==', [pem])).toBe('Q==');
  });
  test('the lines are those of the whole answer, when no credential goes over a line', () => {
    const s = ['tok-123456', 'abc'], text = 'a tok-123456\nhttps://bob:pw@h/x\n\npin abc\n[REDACTED]\nplain\n';
    expect(`${lines(text, s).join('\n')}\n`).toBe(redact(text, s));
  });
  test('one that has begun at the end of what there is so far is not settled', () => {
    const s = ['first line\nsecond line'];
    expect(lines('ok\nis first line\n', s, true)).toEqual(['ok']);
    expect(lines('ok\nis first line\nsecond line\n', s, true)).toEqual(['ok', 'is [REDACTED]', '[REDACTED]']);
  });
  test('cutting it into many lines costs what the text does', () => {
    const text = 'x\n'.repeat(512 * 1024), at = performance.now();
    expect(lines(text, ['tok-123456']).length).toBe(512 * 1024);
    const ms = performance.now() - at;
    console.log(`1 MiB as ${512 * 1024} lines: ${Math.round(ms)} ms`);
    // One search a line would allocate 32 GiB of tables.
    expect(ms).toBeLessThan(3000);
  });
});

test('hostile text and secrets cost time in proportion to their size', () => {
  const n = 256 * 1024;
  const lengths = Array.from({ length: 256 }, (_, i) => 'a'.repeat(i + 1));
  const ab = Array.from({ length: 200 }, (_, i) => `${'a'.repeat(40_000 - i)}b${'a'.repeat(i)}`);
  for (const [what, text, secrets] of [
    ['a scheme that never ends', 'a'.repeat(n), []],
    ['a URL that never ends', `https://${'a:'.repeat(n / 2)}`, []],
    ['only separators', '://'.repeat(n / 3), []],
    ['only parameters', '?a&token='.repeat(n / 9), []],
    ['secrets of every length', 'a'.repeat(n), lengths],
    ['secrets that match almost everywhere', `${'a'.repeat(39_999)}c`.repeat(6), ab],
  ] as const) {
    const at = performance.now();
    redact(text, secrets);
    const ms = performance.now() - at;
    console.log(`${what}: ${Math.round(ms)} ms`);
    // The expression this replaced took 386 ms for 32,000 characters, and four times that for twice as many.
    expect(ms).toBeLessThan(3000);
  }
});
