// GET /v1/sandboxes/:id/logs — the pure half. Every claim here was checked to
// FAIL under a mutation of sandboxLogs.ts before the code was restored (see the
// commit message for the mutants).
import { test, expect } from 'bun:test';
import { RUNTIMES } from './runtimes';
import { requiredCapability } from './runtimeGate';
import {
  LOG_SOURCES, DEFAULT_TAIL, MAX_TAIL, LOG_MISSING_EXIT,
  LOG_WINDOW_BYTES, appLogEnd, appTailArgv,
  logSourcesFor, resolveLogSource, parseTailQuery, tailArgv, parseLogTail,
} from './sandboxLogs';

test('every runtime in the log table is a registered runtime, and every path is absolute', () => {
  for (const [rt, sources] of Object.entries(LOG_SOURCES)) {
    expect(RUNTIMES[rt], rt).toBeDefined();
    for (const [name, def] of Object.entries(sources)) {
      expect(def.path.startsWith('/'), `${rt}.${name}`).toBe(true);
      expect(def.description.length, `${rt}.${name}`).toBeGreaterThan(0);
    }
  }
});

test('a cell exposes exactly the two files its boot script writes', () => {
  // infra/celld/celld-boot.sh: `LOG="$LOG_DIR/celld-boot.log"; exec >>"$LOG" 2>&1`
  // and start_node's `>>"$LOG_DIR/celld-$1.log" 2>&1`, with $1 = 0 (CELLD_NODES=1).
  expect(resolveLogSource('cell', 'celld')).toMatchObject({ ok: true, path: '/var/log/celld-0.log' });
  expect(resolveLogSource('cell', 'boot')).toMatchObject({ ok: true, path: '/var/log/celld-boot.log' });
  expect(logSourcesFor('cell').sort()).toEqual(['boot', 'celld']);
});

test('without ?source= a cell answers with celld — the file that carries the Worker', () => {
  const r = resolveLogSource('cell', undefined);
  expect(r).toMatchObject({ ok: true, source: 'celld', path: '/var/log/celld-0.log' });
});

test('a microVM keeps the App log the apps route already reads', () => {
  expect(resolveLogSource('microvm', 'app')).toMatchObject({ ok: true, path: '/var/log/pt-app.log' });
  expect(resolveLogSource('microvm', undefined)).toMatchObject({ ok: true, source: 'app' });
});

test('a source another runtime has is not silently borrowed', () => {
  // `app` is a microVM source; a cell has no pt-app. `celld` is a cell source;
  // a microVM runs no celld. Each refusal names what IS available.
  expect(resolveLogSource('cell', 'app')).toEqual({ ok: false, runtime: 'cell', reason: 'unknown_source', sources: ['celld', 'boot'] });
  expect(resolveLogSource('microvm', 'celld')).toEqual({ ok: false, runtime: 'microvm', reason: 'unknown_source', sources: ['app'] });
});

test('a row with no runtime is a microVM, as runtimeGate reads it', () => {
  expect(resolveLogSource(null, undefined)).toMatchObject({ ok: true, runtime: 'microvm', source: 'app' });
  expect(resolveLogSource(undefined, 'boot')).toMatchObject({ ok: false, runtime: 'microvm', reason: 'unknown_source' });
});

test('a runtime with no log table is unsupported, not a 404 on a file', () => {
  expect(resolveLogSource('wasm', undefined)).toEqual({ ok: false, runtime: 'wasm', reason: 'unsupported_runtime', sources: [] });
});

test('/:id/logs is not gated on exec — that is the reason the route exists', () => {
  expect(requiredCapability('/sbx_A/logs')).toBeNull();
  expect(RUNTIMES.cell.capabilities.exec).toBe(false);
});

test('?tail= is an integer in [1, MAX_TAIL]; absent means DEFAULT_TAIL', () => {
  expect(parseTailQuery(undefined)).toBe(DEFAULT_TAIL);
  expect(parseTailQuery('1')).toBe(1);
  expect(parseTailQuery(String(MAX_TAIL))).toBe(MAX_TAIL);
  for (const bad of ['0', '-1', '1.5', 'abc', '', String(MAX_TAIL + 1), '1e3']) {
    expect(parseTailQuery(bad), bad).toBeNull();
  }
});

test('the guest command carries path and count as positional parameters, asks for n+1 lines, and exits 44 on a missing file', () => {
  const argv = tailArgv('/var/log/celld-0.log', 200);
  expect(argv[0]).toBe('sh');
  expect(argv[1]).toBe('-c');
  // The script itself never contains the path: it reads "$1" and "$2".
  expect(argv[2]).not.toContain('/var/log');
  expect(argv[2]).toContain(`exit ${LOG_MISSING_EXIT}`);
  expect(argv[2]).toContain('tail -n "$2" -- "$1"');
  expect(argv.slice(3)).toEqual(['pt-logs', '/var/log/celld-0.log', '201']);
});

test('the guest command actually runs: tail of a real file, and 44 for a missing one', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'pt-logs-'));
  try {
    const file = join(dir, 'celld-0.log');
    writeFileSync(file, ['l1', 'l2', 'l3', 'l4', 'l5', ''].join('\n'));
    const ok = Bun.spawnSync(tailArgv(file, 2));
    expect(ok.exitCode).toBe(0);
    // 2 wanted, 3 delivered — the extra line is the truncation signal.
    expect(parseLogTail(ok.stdout.toString(), 2)).toEqual({ lines: ['l4', 'l5'], truncated: true });
    const missing = Bun.spawnSync(tailArgv(join(dir, 'nope.log'), 2));
    expect(missing.exitCode).toBe(LOG_MISSING_EXIT);
    expect(missing.stdout.toString()).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseLogTail: keeps the LAST n lines, drops the trailing newline and CRs, reports truncation only past n', () => {
  expect(parseLogTail('', 5)).toEqual({ lines: [], truncated: false });
  expect(parseLogTail('a\nb\n', 5)).toEqual({ lines: ['a', 'b'], truncated: false });
  // exactly n lines: nothing was cut
  expect(parseLogTail('a\nb\nc\n', 3)).toEqual({ lines: ['a', 'b', 'c'], truncated: false });
  // n+1 lines (what tailArgv asks for): the oldest goes, truncated flips
  expect(parseLogTail('a\nb\nc\nd\n', 3)).toEqual({ lines: ['b', 'c', 'd'], truncated: true });
  // no trailing newline (a line still being written) is still a line
  expect(parseLogTail('a\nb', 5)).toEqual({ lines: ['a', 'b'], truncated: false });
  expect(parseLogTail('a\r\nb\r\n', 5)).toEqual({ lines: ['a', 'b'], truncated: false });
  // a blank line INSIDE the log is content
  expect(parseLogTail('a\n\nb\n', 5)).toEqual({ lines: ['a', '', 'b'], truncated: false });
});

// ── an app's log ────────────────────────────────────────────────────────────
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const withDir = (fn: (dir: string) => void) => { const dir = mkdtempSync(join(tmpdir(), 'pt-applog-')); try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
const run = (file: string, n: number, env?: Record<string, string>) => {
  const p = Bun.spawnSync(appTailArgv(file, n), env ? { env } : undefined);
  return { exit_code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};
const read = (file: string, n: number) => appLogEnd(run(file, n), n);

test('an app log without a hole is read whole, NULs the app printed included', () => withDir((dir) => {
  const file = join(dir, 'log');
  writeFileSync(file, 'one\r\nt\0wo\nthr');
  expect(read(file, 5)).toEqual({ text: 'one\r\nt\0wo\nthr', truncated: false });
  expect(read(file, 2)).toEqual({ text: 't\0wo\nthr', truncated: true });
  // Longer than the window, and still whole: nothing but a hole sends a read there.
  const long = `${'x'.repeat(LOG_WINDOW_BYTES + 10)}\nend\n`;
  writeFileSync(file, long);
  expect(read(file, 5)).toEqual({ text: long, truncated: false });
  expect(read(join(dir, 'none'), 5)).toBeNull();
}));

// The guest is Linux; `stat -c` is not on a Mac.
test.skipIf(process.platform !== 'linux')('an app log with a hole is read from its last bytes only, and says that it was cut', () => withDir((dir) => {
  const file = join(dir, 'log');
  const holed = (tail: string) => { writeFileSync(file, ''); truncateSync(file, 64 << 20); appendFileSync(file, tail); };
  const line = (i: number) => `line ${i} ${'x'.repeat(1000)}`;
  const lines = Array.from({ length: 5000 }, (_, i) => line(i));
  holed(`${lines.join('\n')}\n`);
  expect(read(file, 3)).toEqual({ text: `${lines.slice(-3).join('\n')}\n`, truncated: true });
  // More lines than the window holds: whole ones only, and never the hole.
  const all = read(file, 4900)!;
  const got = all.text.split('\n').slice(0, -1);
  expect(all.truncated).toBe(true);
  expect(got.length).toBeGreaterThan(4000);
  expect(got).toEqual(lines.slice(-got.length));
  // A NUL the app printed stays.
  holed(`a\n${lines.join('\n')}\nz\0z\n`);
  expect(read(file, 1)!.text).toBe('z\0z\n');
  // One line longer than the window: its end, marked, from a whole word on.
  holed('s3cret '.repeat(LOG_WINDOW_BYTES / 4));
  expect(read(file, 5)!.text).toMatch(/^…(s3cret )+$/);
  holed('y'.repeat(LOG_WINDOW_BYTES + 5));
  expect(read(file, 5)).toEqual({ text: `…${'y'.repeat(LOG_WINDOW_BYTES)}`, truncated: true });
}));

test('an app log that cannot be read is an error, never an empty log', () => withDir((dir) => {
  mkdirSync(join(dir, 'd')); writeFileSync(join(dir, 'd', 'other'), 'not the log\n'); symlinkSync('d', join(dir, 'link'));
  for (const path of ['d', 'link']) expect(() => read(join(dir, path), 5), path).toThrow('not a regular file');
  expect(() => appLogEnd({ exit_code: -1, error: 'killed: timeout' }, 5)).toThrow('killed: timeout');
}));

// Each `tail` of the holed read, broken in turn.
test.skipIf(process.platform !== 'linux').each(['-c', '-n'])('a holed read whose `tail %s` fails is an error', (broken) => withDir((dir) => {
  const file = join(dir, 'log'), bin = join(dir, 'bin');
  writeFileSync(file, ''); truncateSync(file, 64 << 20); appendFileSync(file, 'last\n');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tail'), `#!/bin/sh\n[ "$1" = "${broken}" ] && { echo "tail: I/O error" >&2; exit 1; }\nPATH=/usr/bin:/bin exec tail "$@"\n`, { mode: 0o755 });
  const r = run(file, 5, { PATH: `${bin}:/usr/bin:/bin` });
  expect(() => appLogEnd(r, 5)).toThrow('I/O error');
}));
