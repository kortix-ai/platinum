// dist/vmlinux's version decides which module bundle the control plane ships
// (review of #1557: it used to ship every dist/modules-*.tar.zst).
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleetModulesBundle, guestKernelVersion, resolveFleetGuestKernel } from './guestKernelVersion';

const elf = (kver: string) =>
  Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.alloc(5000), Buffer.from(`Linux version ${kver} (buildd@lcy02) #1 SMP\0`, 'latin1')]);

/** A bzImage-shaped header: "HdrS" at 0x202, kernel_version offset at 0x20E. */
function bzImage(kver: string): Buffer {
  const b = Buffer.alloc(0x2000);
  b.write('HdrS', 0x202, 'latin1');
  b.writeUInt16LE(0x1000, 0x20e);
  b.write(`${kver} (buildd@lcy02) #1 SMP\0`, 0x200 + 0x1000, 'latin1');
  return b;
}

test('reads the banner of an ELF vmlinux', () => {
  expect(guestKernelVersion(elf('6.8.0-88-generic'))).toBe('6.8.0-88-generic');
});

test('reads the setup-header version of a bzImage', () => {
  expect(guestKernelVersion(bzImage('7.0.0-29-generic'))).toBe('7.0.0-29-generic');
});

test('an implausible or missing version is null, never a guess', () => {
  expect(guestKernelVersion(Buffer.alloc(8192))).toBeNull();
  expect(guestKernelVersion(Buffer.from('Linux version 1 (x)', 'latin1'))).toBeNull();
  // A banner later in the image wins over an implausible earlier one.
  expect(guestKernelVersion(Buffer.from('Linux version %s\0 … Linux version 6.8.0-88-generic (b)', 'latin1'))).toBe('6.8.0-88-generic');
});

test('fleetModulesBundle picks only the bundle matching dist/vmlinux', () => {
  const d = mkdtempSync(join(tmpdir(), 'pt-dist-'));
  try {
    writeFileSync(join(d, 'vmlinux'), elf('6.8.0-88-generic'));
    writeFileSync(join(d, 'modules-6.8.0-50-generic.tar.zst'), 'old');
    expect(fleetModulesBundle(d)).toBeNull();
    writeFileSync(join(d, 'modules-6.8.0-88-generic.tar.zst'), 'fleet');
    writeFileSync(join(d, 'modules-7.0.0-29-generic.tar.zst'), 'other');
    expect(fleetModulesBundle(d)).toEqual({ kver: '6.8.0-88-generic', file: 'modules-6.8.0-88-generic.tar.zst' });
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('fleetModulesBundle without a readable vmlinux ships nothing', () => {
  const d = mkdtempSync(join(tmpdir(), 'pt-dist-'));
  try {
    writeFileSync(join(d, 'modules-6.8.0-88-generic.tar.zst'), 'x');
    expect(fleetModulesBundle(d)).toBeNull();
    writeFileSync(join(d, 'vmlinux'), Buffer.alloc(4096));
    expect(fleetModulesBundle(d)).toBeNull();
  } finally { rmSync(d, { recursive: true, force: true }); }
});

// resolveFleetGuestKernel: the kernel a host installed without a bundled vmlinux stages.
const rows = (...r: Array<[unknown, number]>) => r.map(([guest_kernel, n]) => ({ guest_kernel, n }));
const resolve = (hosts: unknown, templates: unknown = [], unreported: unknown = '') =>
  resolveFleetGuestKernel({
    hosts: async () => { if (hosts instanceof Error) throw hosts; return hosts; },
    templates: async () => { if (templates instanceof Error) throw templates; return templates; },
    unreported: () => { if (unreported instanceof Error) throw unreported; return unreported; },
  });

test('with no template to go by, the fleet guest kernel is the one most ready hosts run', async () => {
  expect(await resolve(rows(['6.8.0-88-generic', 7], ['6.8.0-151-generic', 1], [null, 2])))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 10 });
});

test('the templates decide over the hosts: reinstalling a host that staged the wrong kernel', async () => {
  // Prod 2026-12-09: 6.8.0-151 staged on a 6.8.0-88 fleet. In a small region its own row ties or wins
  // (and "6.8.0-151" sorts before "6.8.0-88"), but every template it must run was built on 6.8.0-88.
  expect(await resolve(rows(['6.8.0-151-generic', 1]), rows(['6.8.0-88-generic', 40])))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 1 });
  expect(await resolve(rows(['6.8.0-151-generic', 1], ['6.8.0-88-generic', 1]), rows(['6.8.0-88-generic', 40], ['6.8.0-151-generic', 2])))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 2 });
});

test('an unstamped template or an unreporting host counts as placement.unreported_guest_kernel, as the gate does', async () => {
  // Four silent hosts the gate treats as 6.8.0-88 outvote one 6.8.0-100 (prod 2026-10-15).
  expect(await resolve(rows([null, 4], ['6.8.0-100-generic', 1]), [], '6.8.0-88-generic'))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 5 });
  expect(await resolve(rows(['6.8.0-100-generic', 1]), rows([null, 30], ['6.8.0-100-generic', 2]), '6.8.0-88-generic'))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 1 });
});

test('a tie goes to the version that sorts first, so every install gets one answer', async () => {
  expect((await resolve(rows(['6.8.0-90-generic', 2], ['6.8.0-88-generic', 2]))).kver).toBe('6.8.0-88-generic');
  expect((await resolve(rows(['6.8.0-88-generic', 2], ['6.8.0-90-generic', 2]))).kver).toBe('6.8.0-88-generic');
});

test('a new region\'s first host follows the templates; with neither, the setting; with nothing at all, none', async () => {
  expect(await resolve([], rows(['6.8.0-88-generic', 40], ['6.8.0-100-generic', 3])))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 0 });
  expect(await resolve(rows([null, 2]), rows([null, 5]), '6.8.0-88-generic'))
    .toEqual({ kver: '6.8.0-88-generic', knownHosts: 2 });
  expect(await resolve(rows([null, 3]), [], '')).toEqual({ kver: null, knownHosts: 3 });
  expect(await resolve([], [], '')).toEqual({ kver: null, knownHosts: 0 });
});

test('a failed read is -1, never a guess', async () => {
  expect(await resolve(new Error('db down'))).toEqual({ kver: null, knownHosts: -1 });
  expect(await resolve({ rows: [] })).toEqual({ kver: null, knownHosts: -1 });
  expect(await resolve([], new Error('global db down'))).toEqual({ kver: null, knownHosts: -1 });
  expect(await resolve(rows(['6.8.0-88-generic', 1]), new Error('global db down'))).toEqual({ kver: null, knownHosts: -1 });
  // The setting is read defensively: a throw is "unset".
  expect(await resolve(rows(['6.8.0-88-generic', 1]), [], new Error('config'))).toEqual({ kver: '6.8.0-88-generic', knownHosts: 1 });
});

test('anything that is not a plain kernel version is never written into the installer', async () => {
  for (const bad of ["6.8.0-88'; rm -rf /", '$(id)', 'version 1', '6.8.0 88', '`x`', '6.8.0-88\nexit 0']) {
    expect((await resolve(rows([bad, 5]), rows([bad, 5]), bad)).kver).toBeNull();
  }
  expect((await resolve(rows([' 6.8.0-88-generic ', 1]))).kver).toBe('6.8.0-88-generic');
});
