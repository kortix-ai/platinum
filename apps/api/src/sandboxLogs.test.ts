// GET /v1/sandboxes/:id/logs — the pure half. Every claim here was checked to
// FAIL under a mutation of sandboxLogs.ts before the code was restored (see the
// commit message for the mutants).
import { test, expect } from 'bun:test';
import { RUNTIMES } from './runtimes';
import { requiredCapability } from './runtimeGate';
import {
  LOG_SOURCES, DEFAULT_TAIL, MAX_TAIL, LOG_MISSING_EXIT,
  appLogEnd, appTailArgv,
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
const W = 1 << 20;
const run = (file: string, n: number, env?: Record<string, string>) => {
  const p = Bun.spawnSync(appTailArgv(file, n, W), { stdout: 'pipe', ...(env && { env }) });
  return { exit_code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
};
const read = (file: string, n: number) => appLogEnd(run(file, n));

test('an app log is its last lines, NULs the app printed included, and whether there is more', () => withDir((dir) => {
  const file = join(dir, 'log');
  writeFileSync(file, 'one\r\nt\0wo\nthr');
  expect(read(file, 5)).toEqual({ text: 'one\r\nt\0wo\nthr', truncated: false });
  expect(read(file, 3)).toEqual({ text: 'one\r\nt\0wo\nthr', truncated: false });
  expect(read(file, 2)).toEqual({ text: 't\0wo\nthr', truncated: true });
  // The lines before those asked for are not sent.
  writeFileSync(file, `${'x'.repeat(W / 2)}\nready\n`);
  expect(run(file, 1).stdout).toBe('ready\n');
  expect(read(file, 1)).toEqual({ text: 'ready\n', truncated: true });
  writeFileSync(file, '');
  expect(read(file, 5)).toEqual({ text: '', truncated: false });
  expect(read(join(dir, 'none'), 5)).toBeNull();
}));

// The guest is Linux; `truncate` makes a hole of whole blocks there.
test('no more than the window is read, whatever is before it, and a line cut by it is not taken for whole', () => withDir((dir) => {
  const file = join(dir, 'log');
  const line = (i: number) => `line ${i} ${'x'.repeat(1000)}`;
  const lines = Array.from({ length: 3000 }, (_, i) => line(i));
  for (const holed of [true, false]) {
    const put = (tail: string) => { writeFileSync(file, holed ? '' : 'earlier\n'); if (holed) truncateSync(file, 64 << 20); appendFileSync(file, tail); };
    put(`${lines.join('\n')}\n`);
    expect(read(file, 3)).toEqual({ text: `${lines.slice(-3).join('\n')}\n`, truncated: true });
    const all = read(file, 2900)!, got = all.text.split('\n').slice(0, -1);
    expect(all.truncated).toBe(true);
    expect(got.length).toBeGreaterThan(1000);
    expect(got).toEqual(lines.slice(-got.length));
    // The window starts right where a line does: that line is whole. A byte later or earlier it is not.
    const whole = `${'a'.repeat(W - 5)}\nend\n`;
    put(`before\n${whole}`);
    expect(read(file, 5)).toEqual({ text: whole, truncated: true });
    put(`before\na${whole}`);
    expect(read(file, 5)).toEqual({ text: 'end\n', truncated: true });
    // One line longer than the window: its end, marked, from a whole word on, so that no half of a secret is left.
    put('y'.repeat(2 * W));
    expect(read(file, 5)).toEqual({ text: `…${'y'.repeat(W)}`, truncated: true });
    put('s3cret '.repeat(W));
    expect(read(file, 5)!.text).toMatch(/^…(s3cret )+$/);
    expect(read(file, 1)!.text).toMatch(/^…(s3cret )+$/);
  }
  // A file just as long as what is read.
  for (const more of [0, 1, 2]) {
    const text = `${'b'.repeat(W - 1 + more)}\n`;
    writeFileSync(file, text);
    expect(read(file, 5)!.truncated).toBe(more > 1);
    if (more < 2) expect(read(file, 5)!.text).toBe(text);
  }
}));

test('an app log that cannot be read is an error, never an empty log', () => withDir((dir) => {
  mkdirSync(join(dir, 'd')); writeFileSync(join(dir, 'd', 'other'), 'not the log\n'); symlinkSync('d', join(dir, 'link'));
  for (const path of ['d', 'link']) expect(() => read(join(dir, path), 5), path).toThrow('not a regular file');
  expect(() => appLogEnd({ exit_code: -1, error: 'killed: timeout' })).toThrow('killed: timeout');
}));

// Each step of the read, broken in turn.
test.each(['tail -c', 'tail -n', 'tee'])('a read whose `%s` fails is an error', (broken) => withDir((dir) => {
  const file = join(dir, 'log'), bin = join(dir, 'bin'), [tool, option] = broken.split(' ');
  writeFileSync(file, 'last\n');
  mkdirSync(bin);
  writeFileSync(join(bin, tool!), `#!/bin/sh\n[ "\${1#${option ?? ''}}" != "$1" ] || [ -z "${option ?? ''}" ] && { echo "I/O error" >&2; exit 1; }\nPATH=/usr/bin:/bin exec ${tool} "$@"\n`, { mode: 0o755 });
  const r = run(file, 5, { PATH: `${bin}:/usr/bin:/bin` });
  expect(() => appLogEnd(r)).toThrow('I/O error');
}));
