// The vsock relay: the same cache, reached by a runner VM over its vsock
// device instead of its NIC.
//
// Every guest NIC carries the host's per-VM speed cap (PT_VM_NET_MBPS, e.g.
// 500 Mb/s, host-agent vm_ratelimit.go), which is meant for the uplink but
// also throttles bytes that never leave the host: an actions/cache restore
// from this cache ran at the cap, ~63 MB/s. The vsock device has no limiter.
// So the host agent listens on each VM's vsock port 18060 (CH forwards the
// guest's connections to "<vsock socket>_18060") and passes each HTTP request
// to this cache's unix socket, with the VM's guest address in
// GUEST_IP_HEADER. run-job.sh points the job at http://<VM address>:7470/,
// where socat carries it to that vsock port.
//
// The header is believed on the relay socket only: that socket is this
// service's own file, which the host agent (root) opens and guests cannot
// reach. On the bridge listener the address is the TCP peer, as before, and
// the header means nothing. The host agent sets the header itself and drops
// any the guest sent.
import type { Server } from 'bun';

export const GUEST_IP_HEADER = 'x-platinum-guest-ip';

const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const V6 = /^[0-9a-f:]{2,39}$/i;

/** The guest address the relay put on the request, or null when it is missing or not an address. */
export function relayGuestIp(req: Request): string | null {
  const v = req.headers.get(GUEST_IP_HEADER)?.trim();
  if (!v) return null;
  return V4.test(v) || (v.includes(':') && V6.test(v)) ? v : null;
}

/**
 * The cache's clientAddress: the relay header on the relay socket, the TCP
 * peer anywhere else. `relay()` is the relay server, once it is listening.
 */
export function clientAddressFor(relay: () => Server<unknown> | undefined) {
  return (req: Request, server: Server<unknown>): string | null => {
    const r = relay();
    return r !== undefined && server === r ? relayGuestIp(req) : server.requestIP(req)?.address ?? null;
  };
}
