// The package npm gets (`bun run build`, release-sdks.yml) carries no PTXP: PTXP
// is an internal beta, shipped only by the private ptxp release. Builds the
// public bundle into a temporary directory and fails on any PTXP module, command
// or text. The internal build (`bun run build:internal`) is checked to still
// carry it, so this test cannot pass by building nothing.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pkg = join(import.meta.dir, '..');
const TRACES = /ptxp|platinum experience|pt box|pt local|SKILL_MD|PT_EXPERIENCE|PT_PROGRAM|internal beta|\/internal\/admin|commands\/box|platinum-experience/i;
let pub = '', internal = '';

async function build(out: string, env: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, 'x', 'tsup', '--out-dir', out], { cwd: pkg, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`tsup failed (${code}): ${o}\n${e}`);
}

beforeAll(async () => {
  pub = mkdtempSync(join(tmpdir(), 'pt-public-build-'));
  internal = mkdtempSync(join(tmpdir(), 'pt-internal-build-'));
  await build(pub, { PT_CLI_BUILD: '' });
  await build(internal, { PT_CLI_BUILD: 'internal' });
}, 120_000);
afterAll(() => { for (const d of [pub, internal]) if (d) rmSync(d, { recursive: true, force: true }); });

test('the public build is dist/pt.js alone, and nothing in it names PTXP', () => {
  expect(readdirSync(pub).sort()).toEqual(['pt.js']);
  const js = readFileSync(join(pub, 'pt.js'), 'utf8');
  const lines = js.split('\n').filter((l) => TRACES.test(l));
  expect(lines).toEqual([]);
});

test('the internal build still carries PTXP (pt box, pt local, pt admin ptxp, the ptxp entry)', () => {
  expect(readdirSync(internal).sort()).toEqual(['pt-standalone.js', 'pt.js', 'ptxp-standalone.js', 'ptxp.js']);
  const js = readFileSync(join(internal, 'pt.js'), 'utf8');
  expect(js).toContain('src/commands/box/index.ts');
  expect(js).toContain('src/commands/box/admin.ts');
  expect(js).toContain('SKILL_MD');
});

test('the published package points at the public bundle only', () => {
  const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
  expect(manifest.bin).toEqual({ pt: './dist/pt.js' });
  expect(manifest.scripts.build).toBe('tsup');
  expect(JSON.stringify(manifest)).not.toMatch(/ptxp/i);
});

test('no file outside the internal surface imports PTXP code', () => {
  const src = join(pkg, 'src');
  const offenders: string[] = [];
  for (const f of readdirSync(src, { recursive: true }).map(String)) {
    if (!f.endsWith('.ts') || f.startsWith('commands/box') || f === 'internal.ts' || f === 'ptxp.ts') continue;
    const text = readFileSync(join(src, f), 'utf8');
    if (/from\s+['"][^'"]*commands\/box|import\(['"][^'"]*\/box\//.test(text)) offenders.push(f);
  }
  expect(offenders).toEqual([]);
});
