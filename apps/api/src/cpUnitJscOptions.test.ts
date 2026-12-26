// The control plane's systemd unit sets JavaScriptCore options for Bun (Environment=BUN_JSC_*,
// infra/systemd/platinum-control-plane@.service). Bun refuses to start when one names an option its JSC does not
// know ("invalid JSC environment variable"), so a Bun bump that drops or renames one would leave every new colour
// unable to start: the deploy's gate (infra/cp-swap.sh) keeps the old colour serving and fails the deploy, and any
// later restart of that node fails. This runs the Bun the deploy installs (infra/deploy-bundle.sh
// PT_CP_BUN_VERSION) with exactly the unit's options: it must start, apply each one, and serve HTTP.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..', '..');
const unit = readFileSync(join(ROOT, 'infra', 'systemd', 'platinum-control-plane@.service'), 'utf8');
const jscOptions = [...unit.matchAll(/^Environment=(BUN_JSC_\w+)=(\S+)\s*$/gm)].map((m) => ({ name: m[1]!, value: m[2]! }));
const cpBun = readFileSync(join(ROOT, 'infra', 'deploy-bundle.sh'), 'utf8').match(/^PT_CP_BUN_VERSION="\$\{PT_CP_BUN_VERSION:-([0-9.]+)\}"$/m)?.[1];

test('the unit keeps optimized code across idle (quiet window, no execution-count aging), and every BUN_JSC_ it sets is checked below', () => {
  expect(jscOptions.map((o) => o.name)).toContain('BUN_JSC_optimizedCodeAgingQuietSeconds');
  expect(jscOptions.map((o) => o.name)).toContain('BUN_JSC_useExecutionCountForCodeBlockAging');
  // Each one on its own line, `Environment=BUN_JSC_<name>=<value>`: a form the parse above skips (two in one line,
  // quoted, indented) would otherwise ship unchecked.
  const named = unit.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').match(/BUN_JSC_\w+/g) ?? [];
  expect(named.length).toBe(jscOptions.length);
});

test('this job runs the Bun the deploy installs, so the next test proves what the control plane will run', () => {
  expect(cpBun).toBeTruthy();
  expect([Bun.version, 'the Bun deploy-bundle.sh installs (PT_CP_BUN_VERSION)']).toEqual([cpBun!, 'the Bun deploy-bundle.sh installs (PT_CP_BUN_VERSION)']);
});

test('that Bun starts with the unit\'s JSC options, applies each one, and serves HTTP', () => {
  const env = { ...process.env, BUN_JSC_dumpOptions: '2' } as Record<string, string>;
  for (const o of jscOptions) env[o.name] = o.value;
  const script = `const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') });
const r = await fetch('http://127.0.0.1:' + s.port + '/health');
console.log('served ' + (await r.text()));
s.stop(true);`;
  const run = Bun.spawnSync([process.execPath, '-e', script], { env, stdout: 'pipe', stderr: 'pipe', timeout: 30_000 });
  const out = run.stdout.toString() + run.stderr.toString();
  expect([run.exitCode, out.includes('invalid JSC environment variable')]).toEqual([0, false]);
  expect(out).toContain('served ok');
  for (const o of jscOptions) {
    // JSC prints each option it applied as `<name>=<value> (default: ...)`.
    expect(out).toMatch(new RegExp(`\\b${o.name.replace(/^BUN_JSC_/, '')}=${o.value}(\\.0+)? \\(default:`));
  }
});
