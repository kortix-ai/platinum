// WHERE THE EDGE MAY DIAL: a guest, and nothing else on the host.
//
// Every upstream the edge connects to is a route's internalIp, and a route
// comes from a CP-signed hint (EDGE_HINT_SECRET, shared by the CP and every
// host), the database (whose credential is in every host's edge-proxy.env) or
// the CP's wake answer. All trusted — but each is one secret away from a
// forged route, and an edge that dials whatever a route names would then reach
// the host itself: loopback services, the bridge gateway 10.42.0.1 (agent RPC,
// node exporter), the cloud metadata service at 169.254.169.254.
//
// Guests only ever live in 10.42.0.0/16: allocIP() in
// hosts/host-agent/cmd/host-agent/network.go (bridgeSubnet, a constant — "there
// is no second allocator", l2iso.go) hands them out, starting at 10.42.1.1.
// 10.42.0.1 is the host's own address on that bridge. Read-only on 2026-10-22,
// every sandbox row with an internal_ip on EU prod (77,953), US prod (442) and
// Dev (56) was inside 10.42/16 and none was the gateway, so this refuses
// nothing that is served today.
const GATEWAY = '10.42.0.1';

export function isGuestUpstream(ip: string | null | undefined): boolean {
  // Canonical dotted-quad only. A leading zero is refused because the resolver
  // fallback (inet_aton) reads it as OCTAL: '10.42.0.01' would dial the gateway.
  const m = /^10\.42\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(ip ?? '');
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a <= 255 && b <= 255 && ip !== GATEWAY;
}
