// The kernel version a guest image reports, read the same way
// infra/scripts/kernel-lib.sh#pt_guest_kver reads it, so the control plane and
// the host agree on which kernel dist/vmlinux is:
//
//   * bzImage: the boot protocol header ("HdrS" at 0x202) points, via the u16 at
//     0x20E, to an uncompressed version string at 0x200 + that offset. That is
//     the "version <kver> (builder@…)" `file -b` prints.
//   * ELF vmlinux (what get-vmlinux.sh stages): the kernel's own banner,
//     "Linux version <kver> (builder@…)", is in the image as plain text.
//
// A version must start with a digit and contain a dot (pt__plausible_kver): a
// misread version is worse than none, it would ship the wrong module set.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const plausible = (v: string | undefined): v is string => !!v && /^[0-9].*\.[0-9]/.test(v);

export function guestKernelVersion(img: Buffer): string | null {
  if (img.length > 0x210 && img.toString('latin1', 0x202, 0x206) === 'HdrS') {
    const off = img.readUInt16LE(0x20e);
    if (off > 0 && 0x200 + off < img.length) {
      const end = img.indexOf(0, 0x200 + off);
      const s = img.toString('latin1', 0x200 + off, end < 0 ? Math.min(img.length, 0x200 + off + 256) : end);
      const v = s.split(/\s+/)[0];
      if (plausible(v)) return v;
    }
  }
  const banner = Buffer.from('Linux version ', 'latin1');
  let at = img.indexOf(banner);
  while (at >= 0) {
    const start = at + banner.length;
    let end = start;
    while (end < img.length && end - start < 128 && img[end] > 0x20 && img[end] < 0x7f) end++;
    const v = img.toString('latin1', start, end);
    if (plausible(v)) return v;
    at = img.indexOf(banner, at + 1);
  }
  return null;
}

/**
 * The module bundle in <distDir> that belongs to <distDir>/vmlinux, or null.
 * Only modules-<kver>.tar.zst for the vmlinux's own kver qualifies: a bundle
 * for any other kernel left in dist/ would be shipped to hosts that can never
 * boot it, and could overwrite a good local bundle of that name.
 */
export function fleetModulesBundle(distDir: string): { kver: string; file: string } | null {
  let kver: string | null;
  try {
    kver = guestKernelVersion(readFileSync(join(distDir, 'vmlinux')));
  } catch {
    return null;
  }
  if (!kver) return null;
  const file = `modules-${kver}.tar.zst`;
  return readdirSync(distDir).includes(file) ? { kver, file } : null;
}
