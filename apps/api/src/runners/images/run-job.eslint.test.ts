// Runners: the ESLint result cache's wiring (run-job.eslint.sh) under a
// temporary root, and its preload (eslint-cache.cjs) under node: which cache
// URLs it accepts, and that a process that never loads ESLint is untouched.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, 'run-job.eslint.sh');
const PRELOAD = join(import.meta.dir, 'eslint-cache.cjs');
const NODE = Bun.which('node');
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function vmRoot(o: { preload?: boolean; env?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-eslint-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'home/runner/actions-runner'), { recursive: true });
  mkdirSync(join(root, 'opt/ci'), { recursive: true });
  writeFileSync(join(root, 'home/runner/actions-runner/.env'), o.env ?? 'KEEP=1\n');
  if (o.preload !== false) writeFileSync(join(root, 'opt/ci/eslint-cache.cjs'), '// preload\n');
  return root;
}

function source(root: string, env: Record<string, string>) {
  const r = Bun.spawnSync(['bash', '-c', `. "${SCRIPT}"; echo "mode=\${CI_ESLINT_CACHE:-unset}"`], { env: { ...process.env, RUN_JOB_ROOT: root, ...env } });
  return { out: r.stdout.toString(), err: r.stderr.toString(), env: readFileSync(join(root, 'home/runner/actions-runner/.env'), 'utf8') };
}

describe('run-job.eslint.sh', () => {
  test('listed: NODE_OPTIONS requires the preload, with the mode and the cache URL; the image\'s NODE_OPTIONS kept', () => {
    const root = vmRoot({ env: 'KEEP=1\nNODE_OPTIONS=--max-old-space-size=4096\n' });
    const r = source(root, { CI_ESLINT_CACHE: 'safe', CI_CACHE_URL: 'http://10.42.0.1:7470/' });
    expect(r.out).toContain('mode=unset');
    expect(r.env).toBe('KEEP=1\nNODE_OPTIONS=--max-old-space-size=4096 --require /opt/ci/eslint-cache.cjs\n'
      + 'CI_ESLINT_CACHE=safe\nCI_ESLINT_CACHE_URL=http://10.42.0.1:7470/eslint/v1\n');
    // Twice: the preload is required once.
    const again = source(root, { CI_ESLINT_CACHE: 'local', CI_CACHE_URL: 'http://10.42.0.1:7470/' });
    expect(again.env).toBe('KEEP=1\nNODE_OPTIONS=--max-old-space-size=4096 --require /opt/ci/eslint-cache.cjs\n'
      + 'CI_ESLINT_CACHE=local\nCI_ESLINT_CACHE_URL=http://10.42.0.1:7470/eslint/v1\n');
  });

  test('not listed, an unknown mode, no preload in the template, or no runner cache: the job\'s environment untouched', () => {
    const cases: Array<[Record<string, string>, boolean]> = [
      [{ CI_CACHE_URL: 'http://10.42.0.1:7470/' }, true],
      [{ CI_ESLINT_CACHE: 'everything', CI_CACHE_URL: 'http://10.42.0.1:7470/' }, true],
      [{ CI_ESLINT_CACHE: 'safe', CI_CACHE_URL: 'http://10.42.0.1:7470/' }, false],
      [{ CI_ESLINT_CACHE: 'safe' }, true],
    ];
    for (const [env, preload] of cases) expect(source(vmRoot({ preload }), env).env).toBe('KEEP=1\n');
  });
});

describe.skipIf(!NODE)('eslint-cache.cjs, under node', () => {
  /** Whether the preload installed its module hook, for a given URL. */
  const hooked = (url: string, mode = 'safe') => {
    const js = `const M = require('module'); const before = M._load; require(${JSON.stringify(PRELOAD)}); process.stdout.write(String(M._load !== before));`;
    const r = Bun.spawnSync([NODE!, '-e', js], {
      env: { PATH: process.env.PATH ?? '', CI_ESLINT_CACHE: mode, CI_ESLINT_CACHE_URL: url },
    });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString() === 'true';
  };

  test('the host\'s cache on loopback or a private address: on; anything else, or no mode: off', () => {
    for (const url of ['http://127.0.0.1:7470/eslint/v1', 'http://10.42.0.1:7470/eslint/v1', 'http://172.20.0.1:7470/eslint/v1', 'http://192.168.1.1/eslint/v1']) {
      expect(hooked(url)).toBe(true);
    }
    for (const url of ['https://10.42.0.1:7470/eslint/v1', 'http://8.8.8.8/eslint/v1', 'http://172.32.0.1/eslint/v1', 'http://example.com/eslint/v1', 'http://10.42.0.1.example.com/eslint/v1']) {
      expect(hooked(url)).toBe(false);
    }
    expect(hooked('http://10.42.0.1:7470/eslint/v1', '0')).toBe(false);
  });

  test('a Node process that never loads ESLint runs as without it', () => {
    const r = Bun.spawnSync([NODE!, '--require', PRELOAD, '-e', "console.log(require('path').join('a', 'b'))"], {
      env: { PATH: process.env.PATH ?? '', CI_ESLINT_CACHE: 'safe', CI_ESLINT_CACHE_URL: 'http://10.42.0.1:7470/eslint/v1' },
    });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe('a/b\n');
    expect(r.stderr.toString()).toBe('');
  });
});
