// Guest-kernel compatibility between templates and hosts.
//
// A template's rootfs carries the kernel modules (vsock, its virtio transports,
// virtiofs) of exactly ONE guest kernel: the one its build host staged at
// _kernel/vmlinux (template-from-docker.sh embeds _kernel/modules/<kver>). pt-init
// loads them from /lib/modules/$(uname -r). On a host whose guest kernel is any
// other version that directory does not exist, vsock never comes up, and the
// host-agent relaunches the VM until it gives up.
//
// Rig 2026-10-14: three hosts installed from one control plane staged three
// different guest kernels (6.8.0-100, 6.8.0-88, 7.0.0-29 — the installer falls
// back to each host's own kernel). Templates are chunked to S3 and shared, so a
// template built on the 6.8.0-100 host was placed on the 6.8.0-88 host and never
// reached vsock-ready (4 relaunches).
//
// So hosts report their guest kernel (hosts.guest_kernel, every register and
// beat), a build records its builder's (templates.guest_kernel, at ratify), and
// placement requires them to match. Unknown on either side is compatible: a
// template from before this was recorded, or a host whose agent predates the
// report, keeps exactly the placement it had.

import { sql, type SQL } from 'drizzle-orm';
import { hosts } from './db/schema';

// "6.8.0-100-generic", "7.0.0-29-generic", "6.8.0-1012-aws", "6.8.12+deb13-amd64".
// A version starts with a digit and has a dot — ELF's "version 1" (what `file`
// prints for a decompressed vmlinux) does not, and a misread version here would
// fence a host off from every template it can actually boot.
const KVER_RE = /^[0-9]+\.[0-9][0-9A-Za-z._+~-]{0,127}$/;

/** A host-reported guest kernel version, or null when absent or implausible. */
export function normalizeGuestKernel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return KVER_RE.test(s) ? s : null;
}

/**
 * Placement predicate: the host may boot a template built for `guestKernel`.
 * Inert (TRUE) when the template's kernel is unknown; a host that has not
 * reported one stays eligible (fail-open for the rollout, like every other
 * capability an older agent does not send).
 */
export function guestKernelGate(guestKernel: string | null | undefined): SQL {
  const k = normalizeGuestKernel(guestKernel);
  if (!k) return sql`TRUE`;
  return sql`(${hosts.guestKernel} IS NULL OR ${hosts.guestKernel} = ${k})`;
}

/**
 * The same rule as guestKernelGate(), for a host already in hand: placement
 * code that picks a target from a list it fetched itself (drain, rebalance,
 * /migrate, peer replicas) instead of through schedule().
 */
export function guestKernelCompatible(templateKernel: string | null | undefined, hostKernel: string | null | undefined): boolean {
  const k = normalizeGuestKernel(templateKernel);
  const h = normalizeGuestKernel(hostKernel);
  return !k || !h || h === k;
}

/**
 * The same rule as guestKernelGate(), as a join predicate between aliased host
 * and template kernel columns, for raw-SQL target choice (template prewarm).
 */
export function guestKernelMatchSql(hostKernel: SQL, templateKernel: SQL): SQL {
  return sql`(${templateKernel} IS NULL OR ${hostKernel} IS NULL OR ${hostKernel} = ${templateKernel})`;
}
