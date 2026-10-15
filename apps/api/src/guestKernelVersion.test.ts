// dist/vmlinux's version decides which module bundle the control plane ships
// (review of #1557: it used to ship every dist/modules-*.tar.zst).
import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleetModulesBundle, guestKernelVersion } from './guestKernelVersion';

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
