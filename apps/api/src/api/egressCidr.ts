import { z } from 'zod';

// Strict IPv4-CIDR validator + canonicalizer for POST /:id/egress-policy.
//
// Every entry ends up in `nft ... ip daddr <cidr> ...` on the host-agent (root),
// so unvalidated input is dangerous on three axes:
//   1. Injection — nft joins its argv into one buffer and re-parses it, so a
//      value with a space/`;` (e.g. "1.1.1.1/32 accept ; flush ruleset") would
//      execute extra nft statements as root. A charset of only [0-9./] closes it.
//   2. Integrity — a malformed entry fails mid-apply, AFTER `flush chain` and
//      before the default verdict, leaving a sandbox's egress chain half-built
//      and its restrictive policy silently dropped. Reject at the CP so nothing
//      is enqueued.
//   3. Isolation hygiene — entries that target the sandbox /16 (10.42.0.0/16)
//      are neighbors; reject them (host-side isolation is the real boundary, but
//      the tenant chain should never even contain an accept-neighbor rule).
//
// Broad supersets (0.0.0.0/0, 10.0.0.0/8) are ALLOWED — {allow, ['0.0.0.0/0']}
// is the documented kill-all-egress form and can't be distinguished from a
// legitimate broad list. IPv6 is rejected (the host rule is `ip daddr`, v4-only).

const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'; // 0-255, no leading zeros
const CIDR_RE = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}(\\/(3[0-2]|[12]\\d|\\d))?$`);

/** Bridge subnet the host allocator hands out; keep in sync with
 *  hosts/host-agent/.../network.go `bridgeSubnet` and infra/03-network.sh. */
const BRIDGE_SUBNET = { a: 10, b: 42, prefix: 16 };

/** A single egress CIDR: validates, rejects host-bits / bridge-subnet targets,
 *  and canonicalizes bare IPs to `/32`. Fails (ZodError → 400) on anything else. */
export const egressCidr = z.string().transform((raw, ctx) => {
  if (!CIDR_RE.test(raw)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `invalid IPv4 CIDR: ${JSON.stringify(raw)}` });
    return z.NEVER;
  }
  const [ipPart, pfx] = raw.split('/');
  const o = ipPart.split('.').map(Number);
  const prefix = pfx === undefined ? 32 : Number(pfx);
  const ipInt = ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
  // JS shifts are mod 32, so `>>> 32` would wrap to `>>> 0`; handle /32 explicitly.
  const hostMask = prefix === 32 ? 0 : (0xffffffff >>> prefix);
  if ((ipInt & hostMask) !== 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `CIDR has host bits set; use the network address: ${raw}` });
    return z.NEVER;
  }
  if (o[0] === BRIDGE_SUBNET.a && o[1] === BRIDGE_SUBNET.b && prefix >= BRIDGE_SUBNET.prefix) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${raw} targets the sandbox subnet 10.42.0.0/16; neighbors are isolated` });
    return z.NEVER;
  }
  return `${o.join('.')}/${prefix}`;
});

/** Array form used by the route: at most 64 entries, canonicalized + deduped. */
export const egressCidrList = z.array(egressCidr).max(64).default([]);

/** Parse + dedupe a raw cidr list; throws ZodError on any invalid entry. */
export function normalizeEgressCidrs(input: unknown): string[] {
  return Array.from(new Set(egressCidrList.parse(input)));
}
