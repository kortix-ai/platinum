// Source-level guard for the guest-kernel stage of the generated host installer
// (same approach as installGate.guards.test.ts: the installer lives inline in
// server.ts, whose import boots the whole control plane).
//
// Rig 2026-10-14: three hosts installed from one control plane staged three
// different guest kernels, and one kept a stale vmlinux from an earlier install
// and never passed self-test. The control plane's dist/vmlinux is the fleet's
// one guest kernel; the installer must install it with its module set, pin it
// for get-vmlinux.sh, and never silently overwrite what was there.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

/** The generated script's guest-kernel stage, as bash (template escapes undone). */
function guestKernelStage(): string {
  const start = SRC.indexOf('stage "4b/10 guest kernel (vmlinux)"');
  const end = SRC.indexOf('# Phase 4: hardening verify', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return SRC.slice(start, end).replace(/\\\$/g, '$').replace(/\\`/g, '`');
}

test('the bundle ships the fleet kernel module set beside dist/vmlinux', () => {
  const start = SRC.indexOf('const INSTALL_BUNDLE_SNAPSHOT');
  const body = SRC.slice(start, SRC.indexOf("'tar', '-czf'", start));
  const vmlinux = body.indexOf("p.join(distDir, 'vmlinux')");
  const modules = body.indexOf('modules-[0-9]');
  expect(vmlinux).toBeGreaterThan(-1);
  expect(modules).toBeGreaterThan(vmlinux);
});

test('the installer pins the bundled kernel when it stages modules', () => {
  const stage = guestKernelStage();
  expect(stage).toContain('FLEET_KVER=$(pt_guest_kver "$INSTALL_DIR/bin/vmlinux"');
  expect(stage).toContain('PT_GUEST_KVER="$FLEET_KVER" bash infra/scripts/get-vmlinux.sh');
  // An unreadable version must not reach get-vmlinux.sh unpinned: unpinned, a
  // stale-looking kernel is replaced with the HOST's own, undoing the fleet pin.
  expect(stage).toMatch(/if \[ -n "\$FLEET_KVER" \]; then\s+PT_GUEST_KVER=/);
  expect(stage).toContain('"$INSTALL_DIR"/bin/modules-*.tar.zst');
});

test('the installer keeps a replaced vmlinux instead of overwriting it', () => {
  const stage = guestKernelStage();
  const keep = stage.indexOf('mv "$K/vmlinux" "$K/vmlinux.stale-');
  const install = stage.indexOf('install -m 0644 "$INSTALL_DIR/bin/vmlinux" "$K/vmlinux"');
  expect(keep).toBeGreaterThan(-1);
  expect(install).toBeGreaterThan(keep);
});

test('the guest-kernel stage is valid bash', () => {
  const stage = `stage() { :; }\n${guestKernelStage()}`;
  const r = Bun.spawnSync(['bash', '-n'], { stdin: new TextEncoder().encode(stage) });
  expect(r.stderr.toString()).toBe('');
  expect(r.exitCode).toBe(0);
});
