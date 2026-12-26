// GET /v1/sandboxes/:id/logs — the pure half. Every claim here was checked to
// FAIL under a mutation of sandboxLogs.ts before the code was restored (see the
// commit message for the mutants).
import { test, expect } from 'bun:test';
import { RUNTIMES } from './runtimes';
import { requiredCapability } from './runtimeGate';
import {
  LOG_SOURCES, DEFAULT_TAIL, MAX_TAIL, LOG_MISSING_EXIT,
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

test('the guest command carries path and count as positional parameters, and exits 44 on a missing file', () => {
  const argv = tailArgv('/var/log/celld-0.log', 201);
  expect(argv.slice(0, 2)).toEqual(['sh', '-c']);
  // The script itself never contains the path: it reads "$1" and "$2".
  expect(argv[2]).not.toContain('/var/log');
  expect(argv[2]).toContain(`exit ${LOG_MISSING_EXIT}`);
  expect(argv.slice(3)).toEqual(['pt-logs', '/var/log/celld-0.log', '201']);
});

test('a hole at the start of the file never reaches the reader, who is told the start is gone', async () => {
  const { mkdtempSync, openSync, writeSync, closeSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'pt-logs-'));
  const read = (file: string, n: number) => { const r = Bun.spawnSync(tailArgv(file, n + 1)); return { bytes: r.stdout.length, ...parseLogTail(r.stdout.toString(), n, r.stderr.toString()) }; };
  try {
    const file = join(dir, 'pt-app.log'), fd = openSync(file, 'w');
    // 3 GB of nothing, then two lines: `tail -n` alone answers with the zeros as well.
    writeSync(fd, 'l1\nl2 \u00e9\n', 3_000_000_000);
    closeSync(fd);
    expect(read(file, 200)).toEqual({ bytes: 9, lines: ['l1', 'l2 \u00e9'], truncated: true });
    writeFileSync(file, 'l1\nl2\n');
    expect(read(file, 200)).toMatchObject({ lines: ['l1', 'l2'], truncated: false });
    // 2000 lines of 2 KB are all still answered.
    writeFileSync(file, `${'x'.repeat(2047)}\n`.repeat(2001));
    expect(read(file, 2000)).toMatchObject({ truncated: true });
    expect(read(file, 2000).lines).toHaveLength(2000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the guest command actually runs: tail of a real file, and 44 for a missing one', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'pt-logs-'));
  try {
    const file = join(dir, 'celld-0.log');
    writeFileSync(file, ['l1', 'l2', 'l3', 'l4', 'l5', ''].join('\n'));
    const ok = Bun.spawnSync(tailArgv(file, 3));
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
