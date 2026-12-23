// A release's log only grows, so a cursor into it never jumps.
// Run: bun test src/apps/log.test.ts
import { describe, expect, test } from 'bun:test';
import { BUILD_LOG_CUT, BUILD_LOG_WINDOW, buildLogsForCompletion } from '../buildRetry';
import { NOT_SHOWN, RELEASE_LOG_MAX, endedLog, headBytes, isCut, logPage, logText, maskedLog, newLogText, releaseLogText, tailBytes, uncut } from './log';
import { redact } from './redact';

/** A look at a window, as followBuildLog takes it. */
const look = (have: string, window: string, ended = false, secrets: string[] = []) => have + newLogText(have, ended ? endedLog(window, secrets) : redact(uncut(window), secrets, true), ended, isCut(window));

describe('following a build through a window that slides', () => {
  test('each look adds only what is new, and together they are the whole output', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(i % 60)}\n`);
    let out = '', have = '';
    for (const l of lines) {
      out += l;
      if (out.length % 7 === 0) have = look(have, out.slice(-32768));
    }
    expect(look(have, out.slice(-32768), true)).toBe(out);
  });
  test('it meets the log however little is left of what was seen', () => {
    const out = Array.from({ length: 12_000 }, (_, i) => `line ${i}\n`).join('');
    for (const left of [12, 40, 399, 401, 5000]) expect(look(look('', out.slice(0, 32000)), out.slice(0, 32000 - left + 32768).slice(-32768), true)).toBe(out.slice(0, 32000 - left + 32768));
  });
  test('more than a window between two looks is marked, and all of the window follows', () => {
    expect(newLogText('a'.repeat(500), 'b'.repeat(500))).toBe(`\n…\n${'b'.repeat(500)}`);
    const have = look('', 'STEP 1\nSTEP 2\n'), window = `cut in ${'the middle\n'.repeat(3000)}`.slice(0, 32768);
    expect(look(have, window, true)).toBe(`${have}\n…\n${window.slice(4)}`);
  });
  test('a line that says the same as an earlier one is not lost, and neither is a long one', () => {
    for (const [first, all] of [['Step 1/3', 'Step 1/3\nStep 2/3\nStep 3/3\n'], ['ok\n', 'ok\nok\nok\ndone\n'], ['', 'x'.repeat(32_767)], ['a\n', `a\n${'y'.repeat(31_000)}\n`]] as const) {
      expect(look(look('', first), all, true)).toBe(all);
    }
  });
  test('a build that began again on another host is followed from its beginning, once', () => {
    let have = 'STEP 1\nSTEP 2\n';
    for (const w of ['STEP 1\n', 'STEP 1\nother\n', 'STEP 1\nother\nmore\n']) have = look(have, w);
    expect(have).toBe('STEP 1\nSTEP 2\n\n…\nSTEP 1\nother\nmore\n');
  });
});

describe('the summary of an ended build', () => {
  // As hosts/host-agent templates.go writes it for a build from a repository.
  type Phases = { clone: string; nixpacks?: string; plan?: string; railpack?: string; podman?: string; script?: string; fail?: string };
  const HEREDOCS = '\x1b[36m▶\x1b[0m Expanded Dockerfile heredocs (podman 4.9 lacks native support)\n\x1b[36m▶\x1b[0m 2 build variable(s) in the environment of 3 RUN step(s)\n';
  const summary = (p: Phases) => {
    let logs = `---- git clone (https://git.test/a/b) ----\n${p.clone}`;
    if (p.nixpacks !== undefined) logs += `\n---- nixpacks (framework detect) ----\n${p.nixpacks}`;
    if (p.plan !== undefined) logs += `\n---- railpack (plan) ----\n${p.plan}`;
    if (p.railpack !== undefined) logs += `\n---- railpack (build) ----\n${p.railpack}`;
    if (p.podman !== undefined) logs += `\n---- podman build ----\n${p.podman}`;
    if (p.script !== undefined) logs += `\n---- template-from-docker.sh ----\n${p.script}`;
    const bytes = Buffer.from(logs), end = bytes.subarray(Math.max(0, bytes.length - 32768)).toString();
    const sent = bytes.length <= 32768 ? logs : p.script === undefined ? end : `…(truncated)…\n${end}`;
    return buildLogsForCompletion(p.fail === undefined, sent, p.fail)!;
  };
  const stream = (p: Phases) => `${p.clone}${p.nixpacks ?? ''}${p.plan ?? ''}${p.railpack ?? ''}${p.podman === undefined ? '' : HEREDOCS}${p.podman ?? ''}${p.script ?? ''}`;
  const FAILED: Phases = { clone: 'Cloning into repo\n', podman: 'STEP 1/2: FROM a\nSTEP 2/2: RUN make\nmissing header.h\n', fail: 'podman build: exit status 1' };
  const BUILT: Phases = { clone: 'Cloning into repo\n', nixpacks: 'node 20\n', podman: 'STEP 1/1: FROM a\nCOMMIT\n', script: 'mkfs\nsealed\n' };

  const RAILPACK: Phases = { clone: 'Cloning into repo\n', plan: 'node 22.23.5\n', railpack: '#9 npm ci\n#9 DONE 2.1s\n', script: 'mkfs\nsealed\n' };

  test('adds what came after the last look, wherever that was, and says nothing twice', () => {
    for (const p of [FAILED, BUILT, RAILPACK, { ...RAILPACK, script: undefined, fail: 'Railpack build failed: a step exited with status 1' }]) {
      const live = stream(p), end = summary(p);
      const note = live.indexOf(HEREDOCS);
      for (let at = 0; at <= live.length; at++) {
        if (note >= 0 && at > note && at < note + HEREDOCS.length) continue; // the host sends its own line whole
        const seen = look('', live.slice(0, at)), all = look(seen, end, true);
        const told = all.replace(HEREDOCS, '').replace(/\n?---- .* ----\n/g, '');
        expect(told).toBe(`${p.fail ? live.trimEnd() : live}${p.fail ? `\n\n[build failed] ${p.fail}` : ''}`.replace(HEREDOCS, ''));
        expect(all).toStartWith(seen);
      }
    }
  });
  test('keeps the last step and its diagnostic when they were never looked at', () => {
    const all = look(look('', 'Cloning into repo\nSTEP 1/2: FROM a\n'), summary(FAILED), true);
    expect(all).toBe('Cloning into repo\nSTEP 1/2: FROM a\nSTEP 2/2: RUN make\nmissing header.h\n\n[build failed] podman build: exit status 1');
  });
  test('that does not line up follows whole, after a line that says so', () => {
    const end = summary(FAILED), seen = look('', 'something else\n');
    expect(look(seen, end, true)).toBe(`something else\n\n…\n${end}`);
    expect(look(look(seen, end, true), end, true)).toBe(look(seen, end, true));
  });
  test('a line that reads like a heading is the build\'s own when the build printed it', () => {
    for (const line of ['---- git clone (x) ----', '---- nixpacks (framework detect) ----', '---- podman build ----', '---- template-from-docker.sh ----']) {
      for (const before of ['', '\n']) {
        const p = { ...FAILED, podman: `STEP 1/2: FROM a\nSTEP 2/2: RUN make\n${before}${line}\nmissing header.h\n` }, live = stream(p);
        const looks = [...live.matchAll(/\n/g)].map((m) => m.index + 1);
        for (const at of looks) {
          const all = look(look('', live.slice(0, at)), summary(p), true);
          expect(all).toContain(`RUN make\n${before}${line}\nmissing header.h`);
        }
      }
    }
  });
  test('a build that began again shows what was different, a line of its script too', () => {
    const attempt = (mb: number): Phases => ({ ...BUILT, script: `\n\x1b[36m▶\x1b[0m ${mb} MB free\nunpacked\nsealed\n` }); // as template-from-docker.sh prints them
    const first = stream(attempt(3000));
    const all = look(look('', first.slice(0, first.indexOf('sealed'))), summary(attempt(6000)), true);
    expect(all).toContain('3000 MB free');
    expect(all).toContain('6000 MB free');
  });
  test('costs no more for text made of unfinished headings', () => {
    const next = `${'---- git clone ('.repeat(2000)}\nend\n`, have = `${'---- git clone ('.repeat(16_000)}\n`;
    const at = performance.now();
    for (const h of [have, `${have}${next}`, '---- git clone (x) ----\n'.repeat(10_000)]) for (const ended of [true, false]) look(h, next, ended);
    expect(performance.now() - at).toBeLessThan(1000);
  });
  const numbered = (n: number, what: string) => Array.from({ length: n }, (_, i) => `${what} ${i} ${'x'.repeat(i % 60)}\n`).join('');
  test('a build longer than it holds ends with every line once, wherever it was last looked at', () => {
    for (const p of [
      { clone: numbered(20, 'clone'), nixpacks: numbered(30, 'plan'), podman: numbered(1500, 'step'), script: numbered(80, 'bake') },
      { clone: numbered(20, 'clone'), nixpacks: numbered(300, 'plan'), podman: numbered(300, 'step'), script: numbered(300, 'bake') },
    ] as Phases[]) {
      const live = stream(p), end = summary(p);
      expect(end).toStartWith('…(truncated)…');
      expect(end).toContain('---- template-from-docker.sh ----');
      for (const back of [0, 1, 5, 40, 79, 80, 81, 200]) {
        const ends = [0, ...[...live.matchAll(/\n/g)].map((m) => m.index + 1)];
        let have = '';
        for (const at of [20_000, 40_000, 60_000].filter((n) => n < ends.at(-1 - back)!)) have = look(have, live.slice(0, live.indexOf('\n', at) + 1).slice(-32768));
        have = look(have, live.slice(0, ends.at(-1 - back)).slice(-32768));
        const told = look(have, end, true).split('\n').filter((l) => /^(clone|plan|step|bake) /.test(l));
        expect(told).toEqual(live.replace(HEREDOCS, '').trimEnd().split('\n'));
      }
    }
  });
  test('one whose last lines are in it twice is not joined there: it follows whole', () => {
    const block = numbered(25, 'again');
    const p: Phases = { clone: 'c\n', podman: `${numbered(1500, 'step')}${block}${numbered(5, 'between')}`, script: `${numbered(20, 'bake')}${block}end\n` };
    const live = stream(p), have = look('', live.slice(0, live.lastIndexOf('end\n')).slice(-32768));
    const all = look(have, summary(p), true);
    expect(all).toContain('\n…\n');
    expect(all).toEndWith('end\n');
  });
  test('one that only repeats, later, what the log ends with loses nothing that came before that', () => {
    const block = numbered(25, 'again');
    const p: Phases = { clone: 'c\n', podman: `${block}${numbered(1500, 'step')}`, script: `${numbered(20, 'bake')}${block}end\n` };
    const have = look('', `c\n${HEREDOCS}${block}`), end = summary(p);
    expect(end.split(block)).toHaveLength(2);
    expect(look(have, end, true)).toBe(`${have}\n…\n${look('', end, true)}`);
  });
  test('loses and repeats no line of any build, however long, whenever it is looked at', () => {
    let seed = 11;
    const r = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    for (let run = 0; run < 300; run++) {
      let n = 0;
      const lines = (max: number) => Array.from({ length: r(max) }, () => `line ${n++} ${'é'.repeat(r(3))}${'x'.repeat(r(80))}\n`).join('');
      const long = run % 2 ? 900 : 60;
      const p: Phases = { clone: lines(10), ...(r(2) ? { nixpacks: lines(20) } : {}), podman: lines(long), ...(r(2) ? { script: lines(long) } : { fail: 'exit status 1' }) };
      const live = stream(p);
      let have = '';
      // The host sends whole lines.
      for (let at = r(9000); at < live.length; at += 1 + r(24_000)) { at = live.indexOf('\n', at) + 1; have = look(have, live.slice(0, at).slice(-32768)); }
      const all = look(have, summary(p), true);
      const told = all.split('\n');
      let from = 0;
      for (const l of live.replace(HEREDOCS, '').trimEnd().split('\n')) {
        from = told.indexOf(l, from) + 1;
        if (!from) throw new Error(`run ${run}: lost ${l}`);
      }
      const numbers = told.filter((l) => /^line \d+ /.test(l));
      expect(new Set(numbers).size).toBe(numbers.length);
      if (p.fail) expect(all).toEndWith('[build failed] exit status 1');
    }
  });
});

test('a look at every character of a growing output, and one at its end, keep it whole and no part of a secret', () => {
  const secrets = ['tok-123456', 'one two', 'first line\nsecond line\nQ=='];
  const out = `Step 1/3 key=tok-123456\nStep 2/3\n${secrets[2]}\nStep 3/3 https://ghp_only@git.test/x one two\nStep 3/3`;
  let have = '';
  for (let at = 1; at <= out.length; at++) have = look(have, out.slice(0, at), at === out.length, secrets);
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

describe('the release command\'s part', () => {
  const ran = (stdout: string, more: Partial<Parameters<typeof releaseLogText>[0]> = {}) => ({ cmd: ['x'], stdout, stderr: '', how: 'exited 0', ...more });
  test('is at most RELEASE_LOG_MAX bytes, keeps the end, and cuts no character in half', () => {
    for (const pad of ['', 'a', 'ab', 'abc']) {
      const text = releaseLogText(ran(`${pad}${'日本🚀é'.repeat(40_000)}`, { cmd: ['sh', '-c', '🚀'.repeat(2000)], stderr: 'the reason', how: `exited 1 ${'é'.repeat(3000)}` }), []);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(RELEASE_LOG_MAX);
      expect(Buffer.byteLength(text)).toBeGreaterThan(RELEASE_LOG_MAX - 8);
      expect(text).not.toContain('\ufffd');
      expect(text).toContain('the reason\n[release] exited 1');
    }
  });
  test('short output is whole, stdout then stderr; NUL, which Postgres cannot hold, goes', () => {
    expect(releaseLogText(ran('a\0b', { cmd: ['npm', 'run', 'it\'s'], stderr: 'why' }), [])).toBe(`\n[release] $ npm run 'it'\\''s'\nab\nwhy\n[release] exited 0\n`);
  });
  test('a secret is taken out before anything is cut, so no half of one is left', () => {
    const secret = 's'.repeat(100);
    expect(releaseLogText(ran(secret + 'y'.repeat(RELEASE_LOG_MAX - 60)), [secret])).not.toContain('ss');
  });
  test('either stream can end inside a secret, whatever is added after it', () => {
    const text = releaseLogText(ran('key=tok-1234', { stderr: 'again tok-1234', cmd: ['login', 'tok-12345678'], how: 'did not finish: tok-1234' }), ['tok-12345678']);
    expect(text).toBe('\n[release] $ login \'[REDACTED]\'\nkey=[REDACTED]\nagain [REDACTED]\n[release] did not finish: [REDACTED]\n');
  });
  test('with secrets that cannot be told, nothing of it is shown', () => {
    const text = releaseLogText(ran('out', { cmd: ['login', 'tok'], stderr: 'err', how: 'did not finish: tok' }), null);
    expect(text.split(NOT_SHOWN.trim())).toHaveLength(4);
    expect(text).not.toMatch(/tok|out\n|err\n/);
  });
  test('head and tail count bytes', () => {
    expect([headBytes('aé🚀', 2), headBytes('aé🚀', 3), headBytes('aé🚀', 6), headBytes('aé', 99)]).toEqual(['a', 'aé', 'aé', 'aé']);
    expect([tailBytes('🚀éa', 2), tailBytes('🚀éa', 3), tailBytes('🚀éa', 6), tailBytes('éa', 99)]).toEqual(['a', 'éa', 'éa', 'éa']);
  });
});

test('a build\'s output that was masked where it is kept reads the same when its release is closed again', () => {
  const s = ['alpha-diagnostics-777'];
  const long = Array.from({ length: 3000 }, (_, i) => `line ${i} alpha-diagnostics-777`).join('\n');
  for (const window of ['one alpha-diagnostics-777\n[cancel] x', long.slice(-BUILD_LOG_WINDOW), `${BUILD_LOG_CUT}${long.slice(-9000)}\n\n[build failed] exit 1`]) {
    const log = endedLog(window, s), masked = maskedLog(window, s);
    expect(masked).not.toContain('alpha');
    expect(isCut(masked)).toBe(isCut(window));
    expect(maskedLog(masked, s)).toBe(masked);
    expect(newLogText(`before\n${log}`, endedLog(masked, s), true, true)).toBe('');
  }
});

test('the line a host added is one also when the build printed nothing before it', () => {
  const s = ['alpha-diagnostics-777'];
  expect(endedLog('[build failed] podman build: exit status 1 — got alpha-diag…', s)).toBe('[build failed] podman build: exit status 1 — got [REDACTED]…');
  expect(endedLog('\n\n[build failed] exit 1 — got alpha-diag…', s)).toBe('\n\n[build failed] exit 1 — got [REDACTED]…');
});

test('a build that prints lines like the host\'s own costs no more than another', () => {
  const secrets = Array.from({ length: 100 }, (_, i) => `variable-${i}-${'x'.repeat(i)}`);
  const line = `[build failed] ${'.'.repeat(36)}\n`;
  const text = line.repeat(5000).padEnd(256 * 1024, '.\n');
  const plain = text.replaceAll('[build failed]', '(build failed)');
  const ms = (t: string) => { const at = performance.now(); endedLog(t, secrets); return performance.now() - at; };
  ms(plain);
  const [usual, noted] = [ms(plain), ms(text)];
  console.log(`endedLog, 256 KiB, 100 variables: ${Math.round(usual)} ms; with 5,000 such lines: ${Math.round(noted)} ms`);
  expect(noted).toBeLessThan(usual * 4 + 100);
  expect(ms('\n'.repeat(256 * 1024))).toBeLessThan(usual * 4 + 100);
});
