// Runs the served installer's check for a control plane's files in bash, over real directories.
import { test, expect } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTROL_PLANE_FILES_EXIT, controlPlaneFilesBlock } from './installControlPlaneFiles';

const REPO = join(import.meta.dir, '..', '..', '..');

function run(files: string[], prepare: (dir: string) => void = () => {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'pt-install-')), 'platinum');
  mkdirSync(join(dir, 'infra', 'compose'), { recursive: true });
  prepare(dir);
  for (const f of files) writeFileSync(join(dir, f), 'SECRET=kept');
  const p = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nINSTALL_DIR="$1"\n${controlPlaneFilesBlock}\necho goes on`, 'install.sh', dir]);
  return { dir, code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
}

test('each file a control plane or its documented backup leaves there stops the install, by name', () => {
  for (const f of ['.env', 'admin.env', '.env.old', 'env-2026-12-27.backup', 'platinum-2026-12-27.dump', 'docker-compose.override.yml']) {
    const r = run([`infra/compose/${f}`]);
    expect([f, r.code, r.out]).toEqual([f, CONTROL_PLANE_FILES_EXIT, '']);
    expect(r.err).toContain(`[install]   ${r.dir}/infra/compose/${f}\n`);
    expect(r.err).toContain('nothing was changed');
    expect(r.err).toContain(`sudo mv -T ${r.dir} ${r.dir}-control-plane`);
    expect(r.err).not.toContain('SECRET');
    expect(readdirSync(join(r.dir, 'infra', 'compose'))).toEqual([f]);
  }
});

test('a host installs again, also one whose directory is a checkout or was synced from one', () => {
  expect(run([]).out).toBe('goes on');
  const synced = run([], (dir) => {
    mkdirSync(join(dir, '.git'));
    cpSync(join(REPO, 'infra', 'vendors'), join(dir, 'infra', 'vendors'), { recursive: true });
    for (const f of Bun.spawnSync(['git', 'ls-files', 'infra/compose'], { cwd: REPO }).stdout.toString().trim().split('\n')) cpSync(join(REPO, f), join(dir, f));
  });
  expect(readdirSync(join(synced.dir, 'infra', 'compose'))).toContain('setup.sh');
  expect([synced.code, synced.out]).toEqual([0, 'goes on']);
  // No directory at all: a new host.
  const p = Bun.spawnSync(['bash', '-c', `set -euo pipefail\nINSTALL_DIR=/nonexistent/platinum\n${controlPlaneFilesBlock}\necho goes on`]);
  expect(p.stdout.toString().trim()).toBe('goes on');
});

test('/install.sh looks before it announces the host, installs a package or deletes a file', () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const at = src.indexOf('${controlPlaneFilesBlock}');
  expect(at).toBeGreaterThan(src.indexOf('INSTALL_DIR="\\${PT_INSTALL_DIR:-/opt/platinum}"'));
  for (const later of ['mkdir -p /etc/platinum\nHOST_ID_FILE', 'announce "0/10 announcing"', 'apt-get install -y -q curl tar gzip', 'rm -rf "$INSTALL_DIR/bin" "$INSTALL_DIR/infra"']) {
    expect([later, src.indexOf(later) > at]).toEqual([later, true]);
  }
});
