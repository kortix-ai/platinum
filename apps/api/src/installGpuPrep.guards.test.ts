// Source-level guards for `/install.sh --gpu` (same style and reason as
// installAddressAndBoot.guards.test.ts: server.ts boots the whole control plane
// on import, so the handler cannot be mounted in isolation).
import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

test('--gpu builds the scrub image, once the guest kernel it must match is there, and only then puts the agent that runs it in place', () => {
  const at = INSTALL.lastIndexOf('if [', INSTALL.indexOf('bash infra/gpu-scrub/build-image.sh'));
  expect(at).toBeGreaterThan(INSTALL.indexOf('stage "4b/10 guest kernel'));
  expect(at).toBeLessThan(INSTALL.indexOf('stage "6/10'));
  // A host that is installed again keeps its agent when there is no image: the unit restarts what is there.
  const agent = 'install -m 0755 "$INSTALL_DIR/bin/host-agent" /usr/local/bin/host-agent\n';
  expect(INSTALL.split('/usr/local/bin/host-agent\n').length - 1).toBe(1); // nowhere else
  const block = INSTALL.slice(at, INSTALL.indexOf(agent, at) + agent.length).replaceAll('\\$', '$');
  const run = (gpu: string, rc: number) => {
    const r = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nstage() { :; }; bash() { echo "bash $*"; return ${rc}; }; install() { echo "new agent"; }\n${block}echo went on`], { env: { PT_GPU_PREP: gpu, INSTALL_DIR: '/i' } });
    return [r.exitCode, r.stdout.toString()];
  };
  expect(run('1', 0)).toEqual([0, 'bash infra/gpu-scrub/build-image.sh\nnew agent\nwent on\n']);
  expect(run('1', 1)).toEqual([1, 'bash infra/gpu-scrub/build-image.sh\n']); // no image, no GPU host
  expect(run('0', 1)).toEqual([0, 'new agent\nwent on\n']);
});

test('--gpu refused on a uid range that is not ours alone changes nothing; the check runs again before the GPU prep', () => {
  const cut = (from: number, to: string) => INSTALL.slice(from, INSTALL.indexOf(to, from) + to.length).replaceAll('\\$', '$').replaceAll('\\\\', '\\');
  const earlyAt = INSTALL.indexOf('if [ "\\$PT_GPU_PREP" = 1 ]; then'), bootstrap = INSTALL.indexOf('bash infra/01-bootstrap.sh');
  const lateAt = INSTALL.indexOf('if [ "\\$PT_GPU_PREP" = 1 ]; then', bootstrap);
  expect(earlyAt).toBeGreaterThan(INSTALL.indexOf('if [ "$BUNDLE_READY" != 1 ]'));
  expect(lateAt).toBeLessThan(INSTALL.indexOf('cat > /etc/platinum/host.env <<EOF'));
  // The check, then the replacement of $INSTALL_DIR, as served.
  const early = cut(earlyAt, 'rm -f "$BUNDLE_FILE"\necho "[install] extracted');
  const script = early.slice(0, early.lastIndexOf('\n')) + '\necho bootstrap\n' + cut(lateAt, '\nfi\n');

  const install = (gpu: string, passwd: string) => {
    const w = mkdtempSync(join(tmpdir(), 'pt-gpu-install-'));
    const put = (p: string, body: string) => { mkdirSync(join(w, p, '..'), { recursive: true }); writeFileSync(join(w, p), body); };
    put('new/VERSION', 'new'); put('new/apps/edge/src/index.ts', 'new');
    put('new/infra/scripts/ensure-ch-uid-range.sh', readFileSync(join(import.meta.dir, '../../../infra/scripts/ensure-ch-uid-range.sh'), 'utf8'));
    put('host/opt/VERSION', 'old'); put('host/opt/apps/edge/src/index.ts', 'old'); put('host/opt/infra/scripts/old.sh', 'old');
    put('host/etc/host.env', 'PT_CH_UID=platinum-vmm\n'); put('host/etc/subuid', 'ubuntu:100000:65536'); put('host/etc/subgid', 'ubuntu:100000:65536\n');
    put('host/etc/passwd', `root:x:0:0::/root:/bin/sh\n${passwd}`); put('host/etc/group', 'root:x:0:\n');
    put('proc/1/status', 'State:\tS (sleeping)\nPid:\t1\nUid:\t0\t0\t0\t0\n'); mkdirSync(join(w, 'tmp'));
    Bun.spawnSync(['tar', 'czf', join(w, 'tmp/bundle'), '-C', join(w, 'new'), '.']);
    const host = () => Bun.spawnSync(['sh', '-c', 'find . -type f | sort | while read -r f; do echo "== $f"; cat "$f"; done'], { cwd: join(w, 'host') }).stdout.toString();
    const before = host();
    const r = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nstage() { :; }; bash() { echo "bash $*"; }\n${script}echo went on`], {
      env: { PATH: process.env.PATH!, TMPDIR: join(w, 'tmp'), INSTALL_DIR: join(w, 'host/opt'), BUNDLE_FILE: join(w, 'tmp/bundle'), PT_GPU_PREP: gpu,
        PT_SUBID_DIR: join(w, 'host/etc'), PT_PROC_DIR: join(w, 'proc') } });
    const out = { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), before, after: host(), left: readdirSync(join(w, 'tmp')),
      subuid: readFileSync(join(w, 'host/etc/subuid'), 'utf8') };
    rmSync(w, { recursive: true });
    return out;
  };
  const clash = 'other:x:1610612800:100::/:/bin/sh\n';

  const refused = install('1', clash);
  expect([refused.code, refused.out.includes('bootstrap'), refused.left]).toEqual([1, false, []]);
  expect(refused.err).toContain('--gpu needs the uid range above to itself');
  expect(refused.after).toBe(refused.before); // $INSTALL_DIR, host.env, subuid and subgid

  const ok = install('1', '');
  expect([ok.code, ok.left, ok.subuid]).toEqual([0, [], 'ubuntu:100000:65536\nroot:1610612736:65536\n']);
  expect(ok.out.split('used by nobody else').length - 1).toBe(2);
  expect(ok.out).toEndWith('bash infra/scripts/prep-gpu-vfio.sh\nwent on\n');
  expect(ok.after).toContain('== ./opt/VERSION\nnew');

  const plain = install('0', clash); // no --gpu: no check, no reservation
  expect([plain.code, plain.out, plain.left, plain.subuid]).toEqual([0, 'bootstrap\nwent on\n', [], 'ubuntu:100000:65536']);

  // Taken while bootstrap ran: stopped before the GPU prep.
  const late = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nstage() { :; }; bash() { echo "bash $*"; }; gpu_uid_range() { echo "check $1"; return 1; }\n${cut(lateAt, '\nfi\n')}`],
    { env: { PT_GPU_PREP: '1', INSTALL_DIR: '/i' } });
  expect([late.exitCode, late.stdout.toString()]).toEqual([1, 'check /i\n']);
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
