// `bun install` in CI (bun-install.sh), run here with a stand-in for bun.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('../..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'bun-install-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BROKEN = 'error: Fail extracting tarball for "next"', CUT = 'error: ConnectionClosed downloading tarball next@16.4.6';
const FROZEN = 'error: lockfile had changes, but lockfile is frozen';

/** Installs with a bun whose installs end like this, one after the other. Nothing waits: `sleep` is a stand-in too. */
function run(...ends: [code: number, says: string][]) {
  const d = mkdtempSync(join(dir, 'run-')), calls = join(d, 'calls');
  writeFileSync(join(d, 'bun'), `#!/bin/bash
echo "$*\${BUN_FEATURE_FLAG_DISABLE_STREAMING_INSTALL:+, whole packages}" >> '${calls}'
[ "$1" = install ] || exit 0
case $(grep -c '^install' '${calls}') in
${ends.map(([code, says], i) => `${i + 1}) echo '${says}' >&2; exit ${code} ;;`).join('\n')}
esac
`);
  writeFileSync(join(d, 'sleep'), `#!/bin/bash\necho "sleep $*" >> '${calls}'\n`);
  for (const f of ['bun', 'sleep']) chmodSync(join(d, f), 0o755);
  const p = Bun.spawnSync([join(REPO, 'infra/ci/bun-install.sh'), '--frozen-lockfile'], { env: { PATH: `${d}:${process.env.PATH}` } });
  return { code: p.exitCode, out: p.stdout.toString(), calls: readFileSync(calls, 'utf8').trim().split('\n') };
}
const INSTALL = 'install --frozen-lockfile', AGAIN = [INSTALL, 'sleep 5', 'pm cache rm', `${INSTALL}, whole packages`];

test('packages that did not arrive whole are fetched once more, and the log names them', () => {
  for (const says of [BROKEN, CUT]) {
    const r = run([1, says], [0, '']);
    expect([r.code, r.calls]).toEqual([0, AGAIN]);
    expect(r.out).toContain(`\n::warning::bun install: ${says.slice('error: '.length)}. Once more`);
  }
  expect(run([1, `${CUT}\n${BROKEN}\n${CUT}`], [0, '']).out)
    .toContain('::warning::bun install: ConnectionClosed downloading tarball next@16.4.6;Fail extracting tarball for "next". Once more');
  // Twice is a failure, with the code of the last one.
  expect(run([1, BROKEN], [3, BROKEN], [0, ''])).toMatchObject({ code: 3, calls: AGAIN });
});

test('an install that works, or fails for any other reason, runs once', () => {
  for (const [code, says] of [[0, ''], [0, BROKEN], [1, FROZEN], [7, 'error: package "nope" not found']] as const) {
    const r = run([code, says], [0, '']);
    expect([r.code, r.calls]).toEqual([code, [INSTALL]]);
    expect(r.out).toBe(`${says}\n`);
  }
});

test('every install of the two workflows that judge a pull request goes through it', () => {
  for (const f of ['tests.yml', 'quality.yml']) {
    const { jobs } = Bun.YAML.parse(readFileSync(join(REPO, '.github/workflows', f), 'utf8')) as any;
    const runs = Object.values<any>(jobs).flatMap(j => j.steps.map((s: any) => s.run ?? '')).join('\n');
    expect(runs).toContain('bash "$GITHUB_WORKSPACE/infra/ci/bun-install.sh"');
    expect(runs).not.toMatch(/\bbun (install|i|ci)\b/);
  }
});
