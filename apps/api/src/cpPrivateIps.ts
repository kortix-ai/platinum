// The control plane's own private IPv4 addresses, for the :18048 allow rule of
// hosts on a private network. The CP probes a host with an internal_ip on that
// address (probeHostProxy), so the probe leaves from the CP's address on the
// private network, not from its public IP. setup-vsock-rpc.sh allows only the
// ones on-link on the host's private interface. node-7, 2026-11-04: without it
// the host stayed proxy_reachable=false until a rule was added by hand.
import { networkInterfaces } from 'node:os';

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function isPrivateIpv4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** PT_CP_PRIVATE_IPS (space/comma separated) wins; else every non-internal private IPv4 of this process's host. */
export function cpPrivateIpv4s(
  override: string | undefined = process.env.PT_CP_PRIVATE_IPS,
  ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const listed = (override ?? '').split(/[\s,]+/).filter(Boolean);
  const candidates = listed.length
    ? listed
    : Object.values(ifaces).flatMap((list) => (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address));
  return [...new Set(candidates.filter((ip) => IPV4.test(ip) && isPrivateIpv4(ip)))];
}
