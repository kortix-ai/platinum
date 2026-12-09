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

// The shape guestKernel.ts accepts from a host (KVER_RE there; not imported, it reads
// ./config). Strict on purpose: the answer is written into the installer as a shell word.
const KVER_STRICT = /^[0-9]+\.[0-9][0-9A-Za-z._+~-]{0,127}$/;
const kverOrNull = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return KVER_STRICT.test(s) ? s : null;
};

/** One row of `SELECT guest_kernel, count(*)::int AS n … GROUP BY guest_kernel`. */
export type KernelCountRow = { guest_kernel?: unknown; n?: unknown };

/** The most common kernel over rows, counting an unreported one as `assumed`, as the
 *  placement gate does (COALESCE in guestKernel.ts). A tie goes to the version that
 *  sorts first, so every install from one fleet gets one answer. */
function majorityKernel(rows: ReadonlyArray<KernelCountRow>, assumed: string | null): string | null {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const n = Math.max(0, Math.trunc(Number(r.n) || 0));
    const k = kverOrNull(r.guest_kernel) ?? assumed;
    if (n > 0 && k) counts.set(k, (counts.get(k) ?? 0) + n);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return ranked[0]?.[0] ?? null;
}

/**
 * The guest kernel a host must stage when the install bundle carries no vmlinux, and
 * how many hosts this control plane knows (not gone, not installing).
 *
 * The fleet's: the kernel most of its hosts run, an unreporting host counting as
 * placement.unreported_guest_kernel. With no host to go by (a new region's first host,
 * or a fleet replaced whole), the kernel most templates were built on: templates are
 * global and the gate matches them to hosts. Else the setting. knownHosts 0 with no
 * kernel is the first host of a new deployment, whose own kernel becomes the fleet's;
 * -1 means a read failed. Anything else that is not the fleet's kernel leaves the new
 * host ready and refused every template by the guest-kernel gate (guestKernel.ts).
 */
export async function resolveFleetGuestKernel(read: {
  hosts: () => Promise<unknown>;
  templates: () => Promise<unknown>;
  unreported: () => unknown;
}): Promise<{ kver: string | null; knownHosts: number }> {
  let assumed: string | null = null;
  try { assumed = kverOrNull(read.unreported()); } catch {}
  let hostRows: unknown;
  try { hostRows = await read.hosts(); } catch { return { kver: null, knownHosts: -1 }; }
  if (!Array.isArray(hostRows)) return { kver: null, knownHosts: -1 };
  const knownHosts = (hostRows as KernelCountRow[]).reduce((a, r) => a + Math.max(0, Math.trunc(Number(r.n) || 0)), 0);
  const fromHosts = majorityKernel(hostRows as KernelCountRow[], assumed);
  if (fromHosts) return { kver: fromHosts, knownHosts };
  let templateRows: unknown;
  try { templateRows = await read.templates(); } catch { return { kver: null, knownHosts: -1 }; }
  if (!Array.isArray(templateRows)) return { kver: null, knownHosts: -1 };
  return { kver: majorityKernel(templateRows as KernelCountRow[], assumed) ?? assumed, knownHosts };
}
