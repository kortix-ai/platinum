// Source-level guards for `/install.sh --gpu` (same style and reason as
// installAddressAndBoot.guards.test.ts: server.ts boots the whole control plane
// on import, so the handler cannot be mounted in isolation).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const start = SRC.indexOf(`app.get('/install.sh'`);
const INSTALL = SRC.slice(start, start + 1 + SRC.slice(start + 1).search(/\napp\.(get|post|put|delete|all|use)\(/));

// The arg block, as the served script has it (template escapes undone).
const ARGS_AT = INSTALL.indexOf('PT_GPU_PREP="');
const ARGS_BLOCK = INSTALL.slice(ARGS_AT, INSTALL.indexOf('\nTOKEN="', ARGS_AT)).replaceAll('\\$', '$');

function parse(...args: string[]): string {
  expect(ARGS_BLOCK).toContain('--gpu');
  const script = `set -euo pipefail\n${ARGS_BLOCK}\necho "$PT_GPU_PREP|$#|$*"`;
  const r = Bun.spawnSync(['bash', '-c', script, 'install.sh', ...args], { env: {} });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return r.stdout.toString().trim();
}

test('--gpu turns GPU prep on wherever it sits, and the positional args keep their places', () => {
  expect(parse('htok_x', 'https://api', 'eu', 'eu-1', '--gpu')).toBe('1|4|htok_x https://api eu eu-1');
  expect(parse('htok_x', 'https://api', '--gpu')).toBe('1|2|htok_x https://api');
  expect(parse('htok_x', 'https://api', 'eu')).toBe('0|3|htok_x https://api eu');
});

test('GPU prep runs after 01-bootstrap.sh, before the reboot, from the shipped infra/ tree', () => {
  const boot = INSTALL.indexOf('bash infra/01-bootstrap.sh');
  const prep = INSTALL.indexOf('bash infra/scripts/prep-gpu-vfio.sh');
  expect(prep).toBeGreaterThan(boot);
  expect(prep).toBeLessThan(INSTALL.indexOf('awaiting reboot'));
  // The bundle ships all of infra/, so infra/scripts/prep-gpu-vfio.sh rides along.
  expect(SRC).toContain(`'-C', repoRoot, './infra',`);
});

test('--gpu puts PT_CH_UID_PER_VM=1 in host.env; without it host.env is what it was', () => {
  const at = INSTALL.indexOf('[ -z "\\$FLEET_ENV" ]');
  const block = INSTALL.slice(at, INSTALL.indexOf('chmod 0600 /etc/platinum/host.env', at))
    .replaceAll('\\$', '$').replaceAll('\\\\n', '\\n').replaceAll('/etc/platinum/host.env', '"$OUT"');
  const written = (gpu: string) => {
    const r = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nOUT=$(mktemp)\n${block}cat "$OUT"; rm "$OUT"`], { env: { FLEET_ENV: 'PT_CH_UID=platinum-vmm', PT_GPU_PREP: gpu } });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString();
  };
  expect(written('1')).toBe('PT_CH_UID=platinum-vmm\nPT_CH_UID_PER_VM=1\n');
  expect(written('0')).toBe('PT_CH_UID=platinum-vmm\n');
  // Once, for a host that reaches it: nothing else in the installer writes the key.
  expect(INSTALL.split('PT_CH_UID_PER_VM=1').length - 1).toBe(1);
});
