// IPv4 CIDR containment, for the runner network policy (apiRunner.ts
// withRunnerDeny): whether a caller's allow entry reaches one of the mining
// pools' addresses. Pure.

/** The 32-bit value of a dotted IPv4 address, or null. */
function ipv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return null;
  return ((o[0]! << 24) >>> 0) + (o[1]! << 16) + (o[2]! << 8) + o[3]!;
}

/** An IPv4 CIDR (or bare address, a /32) as its first address and prefix length, or null. */
function cidr(s: string): { base: number; bits: number } | null {
  const [addr, len, extra] = s.trim().split('/');
  if (extra !== undefined || addr === undefined) return null;
  const a = ipv4(addr);
  const bits = len === undefined ? 32 : /^\d{1,2}$/.test(len) ? Number(len) : NaN;
  if (a === null || !(bits >= 0 && bits <= 32)) return null;
  return { base: bits === 0 ? 0 : (a & (~0 << (32 - bits))) >>> 0, bits };
}

/** Whether `outer` contains every address of `inner` (both IPv4 CIDRs or addresses). False when either is not one. */
export function cidrCoversIpv4(outer: string, inner: string): boolean {
  const o = cidr(outer), i = cidr(inner);
  if (!o || !i || o.bits > i.bits) return false;
  const mask = o.bits === 0 ? 0 : (~0 << (32 - o.bits)) >>> 0;
  return ((i.base & mask) >>> 0) === o.base;
}
