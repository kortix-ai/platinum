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
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

/** The generated script's guest-kernel stage, as bash (template escapes undone). */
function guestKernelStage(): string {
  const start = SRC.indexOf('stage "4b/10 guest kernel (vmlinux)"');
  const end = SRC.indexOf('# Phase 4: hardening verify', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return SRC.slice(start, end).replace(/\\([\\$`])/g, '$1');
}

test('the bundle ships only the module set of dist/vmlinux\'s own kernel', () => {
  const start = SRC.indexOf('const INSTALL_BUNDLE_SNAPSHOT');
  const body = SRC.slice(start, SRC.indexOf("'tar', '-czf'", start));
  const vmlinux = body.indexOf("p.join(distDir, 'vmlinux')");
  const modules = body.indexOf('fleetModulesBundle(distDir)');
  expect(vmlinux).toBeGreaterThan(-1);
  expect(modules).toBeGreaterThan(vmlinux);
  // No blanket copy of every modules-*.tar.zst in dist/.
  expect(body).not.toContain('modules-[0-9]');
});

test('the installer pins the bundled kernel and lets get-vmlinux.sh do the swap', () => {
  const stage = guestKernelStage();
  expect(stage).toContain('FLEET_KVER=$(pt_guest_kver "$INSTALL_DIR/bin/vmlinux"');
  expect(stage).toMatch(/PT_GUEST_KVER="\$FLEET_KVER" PT_GUEST_KERNEL_FILE="\$INSTALL_DIR\/bin\/vmlinux" \\\n\s+bash infra\/scripts\/get-vmlinux.sh "\$K\/vmlinux"/);
  // An unreadable version must not reach get-vmlinux.sh unpinned: unpinned, a
  // stale-looking kernel is replaced with the HOST's own, undoing the fleet pin.
  expect(stage).toMatch(/if \[ -n "\$FLEET_KVER" \]; then/);
  // Review of #1557: the installer moved the staged vmlinux aside and installed
  // the CP's over it itself, so get-vmlinux.sh then saw a match and its
  // running-VM guard never ran. Nothing in the stage may write $K/vmlinux.
  expect(stage).not.toMatch(/(install|cp|mv)\b[^\n]*"\$K\/vmlinux"/);
  expect(stage).toContain('"$INSTALL_DIR/bin/modules-$FLEET_KVER.tar.zst"');
  expect(stage).not.toContain('bin/modules-*.tar.zst');
});

test('host.env carries the fleet guest kernel for the host-agent remediation', () => {
  expect(SRC).toContain('PT_GUEST_KVER=\\${FLEET_KVER:-}');
});

/**
 * Runs the stage for real against a temp _kernel dir: kernel-lib.sh is the real
 * one, get-vmlinux.sh is a stub that records how it was called.
 */
function runStage(
  setup: (d: { inst: string; k: string }) => void,
  opts: { prelude?: string; getVmlinux?: string; grubDefault?: string; bootKver?: string } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'pt-4b-'));
  const inst = join(root, 'inst');
  const k = join(root, '_kernel');
  mkdirSync(join(inst, 'bin'), { recursive: true });
  mkdirSync(join(inst, 'infra', 'scripts'), { recursive: true });
  mkdirSync(k, { recursive: true });
  cpSync(join(import.meta.dir, '..', '..', '..', 'infra', 'scripts', 'kernel-lib.sh'), join(inst, 'infra', 'scripts', 'kernel-lib.sh'));
  writeFileSync(join(inst, 'infra', 'scripts', 'get-vmlinux.sh'),
    'echo "GETVMLINUX kver=${PT_GUEST_KVER:-} file=${PT_GUEST_KERNEL_FILE:-} dest=$1"\n' + (opts.getVmlinux ?? ''));
  // Its own GRUB file and /boot: the stage must never read the test machine's.
  writeFileSync(join(root, 'grub'), opts.grubDefault ? `GRUB_DEFAULT="${opts.grubDefault}"\n` : '');
  mkdirSync(join(root, 'boot'));
  if (opts.bootKver) writeFileSync(join(root, 'boot', `vmlinuz-${opts.bootKver}`), '');
  setup({ inst, k });
  const script = `set -euo pipefail\nstage() { :; }\nINSTALL_DIR=${JSON.stringify(inst)}\n${opts.prelude ?? ''}\n` +
    guestKernelStage().replaceAll('/var/platinum/data/templates/_kernel', k)
      .replaceAll('/etc/default/grub', join(root, 'grub')).replaceAll('"/boot/', `"${root}/boot/`) +
    '\necho "FLEET_KVER=${FLEET_KVER:-}"\n';
  const r = Bun.spawnSync(['bash', '-c', script], { cwd: inst });
  const out = r.stdout.toString() + r.stderr.toString();
  const files = readdirSync(k).sort();
  return { out, code: r.exitCode, k, files, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const fakeKernel = (kver: string) =>
  Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.alloc(2_000), Buffer.from(`Linux version ${kver} (b@t) #1\0`, 'latin1')]);
function fakeModTar(dir: string, name: string, marker: string) {
  const src = mkdtempSync(join(tmpdir(), 'pt-mods-'));
  writeFileSync(join(src, 'modules.dep'), `kernel/net/vsock.ko: # ${marker}\n`);
  const r = Bun.spawnSync(['tar', '-cf', join(dir, name), '-C', src, '.']);
  rmSync(src, { recursive: true, force: true });
  expect(r.exitCode).toBe(0);
}

test('install.sh path: the CP kernel goes through get-vmlinux.sh, pinned, and the staged vmlinux is untouched', () => {
  const r = runStage(({ inst, k }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), fakeKernel('6.8.0-88-generic'));
    writeFileSync(join(k, 'vmlinux'), fakeKernel('7.0.0-15-generic'));
  });
  try {
    expect(r.code).toBe(0);
    expect(r.out).toContain(`GETVMLINUX kver=6.8.0-88-generic file=${r.k.replace('_kernel', 'inst')}/bin/vmlinux dest=${r.k}/vmlinux`);
    // The installer itself did not move or replace it: that is get-vmlinux.sh's
    // (guarded) job.
    expect(readFileSync(join(r.k, 'vmlinux')).toString('latin1')).toContain('7.0.0-15-generic');
    expect(r.files).toEqual(['vmlinux']);
  } finally { r.cleanup(); }
});

test('install.sh path: only the fleet kernel\'s bundle is installed; a differing local one is kept aside', () => {
  const r = runStage(({ inst, k }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), fakeKernel('6.8.0-88-generic'));
    fakeModTar(join(inst, 'bin'), 'modules-6.8.0-88-generic.tar.zst', 'shipped');
    fakeModTar(join(inst, 'bin'), 'modules-6.8.0-50-generic.tar.zst', 'other');
    fakeModTar(k, 'modules-6.8.0-88-generic.tar.zst', 'local');
    fakeModTar(k, 'modules-6.8.0-50-generic.tar.zst', 'local-50');
  });
  try {
    expect(r.code).toBe(0);
    const prev = r.files.filter((f) => f.startsWith('modules-6.8.0-88-generic.tar.zst.prev-'));
    expect(prev.length).toBe(1);
    expect(readFileSync(join(r.k, prev[0]!)).toString('latin1')).toContain('# local');
    expect(readFileSync(join(r.k, 'modules-6.8.0-88-generic.tar.zst')).toString('latin1')).toContain('# shipped');
    // A bundle for another kernel is neither installed nor allowed to clobber.
    expect(readFileSync(join(r.k, 'modules-6.8.0-50-generic.tar.zst')).toString('latin1')).toContain('# local-50');
  } finally { r.cleanup(); }
});

test('install.sh path: a large real module tree is accepted under pipefail (no SIGPIPE false negative)', () => {
  // modules.dep first, then enough entries that tar is still writing when a
  // first-match grep -q exits: `tar | grep -q` dies of SIGPIPE and pipefail
  // would reject a valid tree.
  const r = runStage(({ inst }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), fakeKernel('6.8.0-88-generic'));
    const src = mkdtempSync(join(tmpdir(), 'pt-mods-big-'));
    writeFileSync(join(src, 'modules.dep'), 'kernel/net/vsock.ko: # big\n');
    mkdirSync(join(src, 'kernel'));
    for (let i = 0; i < 4000; i++) writeFileSync(join(src, 'kernel', `m${i}-${'x'.repeat(60)}.ko`), '');
    const t = Bun.spawnSync(['tar', '-cf', join(inst, 'bin', 'modules-6.8.0-88-generic.tar.zst'), '-C', src, './modules.dep', './kernel']);
    rmSync(src, { recursive: true, force: true });
    expect(t.exitCode).toBe(0);
  });
  try {
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('not a module tree');
    expect(r.files).toContain('modules-6.8.0-88-generic.tar.zst');
  } finally { r.cleanup(); }
});

test('install.sh path: an identical local bundle is left alone, a non-module-tree shipped bundle is ignored', () => {
  const same = runStage(({ inst, k }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), fakeKernel('6.8.0-88-generic'));
    fakeModTar(join(inst, 'bin'), 'modules-6.8.0-88-generic.tar.zst', 'same');
    cpSync(join(inst, 'bin', 'modules-6.8.0-88-generic.tar.zst'), join(k, 'modules-6.8.0-88-generic.tar.zst'));
  });
  try {
    expect(same.code).toBe(0);
    expect(same.files).toEqual(['modules-6.8.0-88-generic.tar.zst']);
  } finally { same.cleanup(); }
  const junk = runStage(({ inst, k }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), fakeKernel('6.8.0-88-generic'));
    writeFileSync(join(inst, 'bin', 'modules-6.8.0-88-generic.tar.zst'), 'not a tar');
    fakeModTar(k, 'modules-6.8.0-88-generic.tar.zst', 'local');
  });
  try {
    expect(junk.code).toBe(0);
    expect(junk.out).toContain('not a module tree');
    expect(junk.files).toEqual(['modules-6.8.0-88-generic.tar.zst']);
    expect(readFileSync(join(junk.k, 'modules-6.8.0-88-generic.tar.zst')).toString('latin1')).toContain('# local');
  } finally { junk.cleanup(); }
});

test('install.sh path: an unreadable bundled kernel version stages nothing unpinned', () => {
  const r = runStage(({ inst }) => {
    writeFileSync(join(inst, 'bin', 'vmlinux'), Buffer.alloc(4096));
  });
  try {
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('GETVMLINUX');
    expect(r.out).toContain('cannot read the bundled vmlinux');
  } finally { r.cleanup(); }
});

test('the guest-kernel stage is valid bash', () => {
  const stage = `stage() { :; }\n${guestKernelStage()}`;
  const r = Bun.spawnSync(['bash', '-n'], { stdin: new TextEncoder().encode(stage) });
  expect(r.stderr.toString()).toBe('');
  expect(r.exitCode).toBe(0);
});

// No dist/vmlinux on the control plane: the bundle carries none, and the installer used
// to stage this host's own PINNED kernel. Prod 2026-12-09: two hosts pinned to
// 6.8.0-151 staged it as their guest kernel on a fleet that runs 6.8.0-88, and the
// guest-kernel gate would have refused them every template. The control plane now
// names the fleet's kernel (FLEET_GUEST_KVER) and how many ready hosts it has.
// A version no test machine runs, so a host-kernel fallback can never pass by luck.
const FLEET = '6.8.0-77-fleettest';

test('the installer carries the fleet guest kernel and host count from the control plane, before stage 4b', () => {
  const at = SRC.indexOf('stage "4b/10 guest kernel (vmlinux)"');
  const kver = SRC.indexOf("FLEET_GUEST_KVER='${fleetKernel.kver ?? ''}'");
  const ready = SRC.indexOf('FLEET_HOSTS=${fleetKernel.knownHosts}');
  expect(kver).toBeGreaterThan(-1);
  expect(ready).toBeGreaterThan(-1);
  expect(kver).toBeLessThan(at);
  expect(ready).toBeLessThan(at);
  expect(SRC).toContain('const fleetKernel = await fleetGuestKernelForInstall();');
});

test('both reads select the row shape resolveFleetGuestKernel reads (guest_kernel, n)', () => {
  const fn = SRC.slice(SRC.indexOf('async function fleetGuestKernelForInstall'), SRC.indexOf("app.get('/install.sh'"));
  const selects = fn.match(/SELECT guest_kernel, count\(\*\)::int AS n FROM (hosts|templates)/g) ?? [];
  expect(selects).toEqual(['SELECT guest_kernel, count(*)::int AS n FROM hosts', 'SELECT guest_kernel, count(*)::int AS n FROM templates']);
  // Ready hosts only: the host running this installer is not one, nor are draining or lost ones.
  expect(fn).toContain("WHERE state = 'ready'");
});

test('no bundled vmlinux: the fleet guest kernel is staged, pinned, never the host\'s own', () => {
  const r = runStage(() => {}, { prelude: `FLEET_GUEST_KVER='${FLEET}'\nFLEET_HOSTS=6` });
  try {
    expect(r.code).toBe(0);
    expect(r.out).toContain(`GETVMLINUX kver=${FLEET} file= dest=${r.k}/vmlinux`);
    expect(r.out.match(/GETVMLINUX/g)?.length).toBe(1);
  } finally { r.cleanup(); }
});

test('no bundled vmlinux and the fleet kernel cannot be sourced: the install stops, with what to do', () => {
  const r = runStage(() => {}, { prelude: `FLEET_GUEST_KVER='${FLEET}'\nFLEET_HOSTS=6`, getVmlinux: 'exit 1\n' });
  try {
    expect(r.code).toBe(16);
    expect(r.out).toContain(`FATAL: could not stage the fleet guest kernel ${FLEET}`);
    expect(r.out).toContain(`modules-${FLEET}.tar.zst in the control plane's dist/`);
    expect(r.out).toContain('PT_GUEST_KERNEL_RESTAGE=1');
    expect(r.out.match(/GETVMLINUX/g)?.length).toBe(1);
  } finally { r.cleanup(); }
});

test('no bundled vmlinux, hosts but no known fleet kernel, or an unreadable fleet: the install stops before staging anything', () => {
  for (const ready of ['3', '-1']) {
    const r = runStage(() => {}, { prelude: `FLEET_GUEST_KVER=''\nFLEET_HOSTS=${ready}` });
    try {
      expect(r.code).toBe(16);
      expect(r.out).not.toContain('GETVMLINUX');
      expect(r.out).toContain('cannot name its fleet\'s guest kernel');
    } finally { r.cleanup(); }
  }
});

test('no bundled vmlinux and no host or template yet: the first host stages its pinned kernel and says so', () => {
  const pinned = '6.8.0-66-firsttest';
  const r = runStage(() => {}, {
    prelude: `FLEET_GUEST_KVER=''\nFLEET_HOSTS=0`,
    grubDefault: `Advanced options for Ubuntu>Ubuntu, with Linux ${pinned}`, bootKver: pinned,
  });
  try {
    expect(r.code).toBe(0);
    expect(r.out).toContain('the first host of this deployment');
    expect(r.out).toContain(`GETVMLINUX kver=${pinned} file= dest=${r.k}/vmlinux`);
    expect(r.out.match(/GETVMLINUX/g)?.length).toBe(1);
  } finally { r.cleanup(); }
});

test('the first host records the kernel it staged for host.env, on the unpinned path too', () => {
  const r = runStage(() => {}, {
    prelude: `FLEET_GUEST_KVER=''\nFLEET_HOSTS=0`,
    getVmlinux: `printf '\\177ELF%2000s Linux version 6.8.0-55-unpinned (b@t) #1\\0' '' > "$1"\n`,
  });
  try {
    expect(r.code).toBe(0);
    expect(r.out).toContain('GETVMLINUX kver= file=');
    expect(r.out).toContain('FLEET_KVER=6.8.0-55-unpinned');
  } finally { r.cleanup(); }
  const stage = guestKernelStage();
  const first = stage.slice(stage.indexOf('elif [ "${FLEET_HOSTS:-}" = 0 ]'), stage.indexOf('\n  else\n', stage.indexOf('elif [ "${FLEET_HOSTS:-}" = 0 ]')));
  expect(first).toContain('FLEET_KVER=$(pt_guest_kver "$K/vmlinux" || true)');
});
