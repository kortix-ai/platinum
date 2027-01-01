package egresspolicy

import (
	"fmt"
	"net/netip"
)

// The egress proxy's destination guard.
//
// ── Why this exists ─────────────────────────────────────────────────────────
// Every other egress control on this host is a FORWARD-hook rule: the guard
// chain (internal/netguard), the cross-tenant drops (internal/l2iso), and the
// per-sandbox chain in policy.go. The proxy is different in kind. Its upstream
// connections are HOST-ORIGINATED, so they traverse OUTPUT, never FORWARD, and
// not one of those rules is evaluated for them.
//
// That makes the proxy a confused deputy by construction. Without this file, a
// tenant who allow-lists a hostname that resolves to 169.254.169.254 gets the
// host-agent to fetch cloud-instance credentials on their behalf, and one that
// resolves to 127.0.0.1 gets it to dial the host's own services. Both are
// reachable from the host and from nowhere inside a sandbox.
//
// So: the proxy refuses to connect anywhere a sandbox could not already reach
// on its own. The check runs on the resolved address immediately before dialing
// AND again inside the dialer's Control hook on the real sockaddr, which is
// what closes the DNS-rebinding window between the two.
//
// ── What is deliberately NOT blocked ────────────────────────────────────────
// Ordinary RFC 1918 space (10/8 outside the bridge, 172.16/12, 192.168/16) is
// allowed to pass. A sandbox already reaches those directly today — the forward
// chain accepts them and postrouting masquerades them onto the host's LAN — so
// blocking them here would not close an exposure, it would only make an
// allow-listed internal hostname behave differently from the same address
// written as a CIDR. Parity with the non-proxy path is the safer property.

// blockedPrefixes are refused as a proxy destination no matter what the policy
// says. The first group mirrors netguard.AlwaysOn (kept in sync deliberately
// rather than imported, so a change there cannot silently widen the proxy);
// the rest are addresses that are meaningless or dangerous as a destination.
var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("169.254.0.0/16"), // link-local: AWS/GCP/Azure/DO + Scaleway metadata
	netip.MustParsePrefix("192.0.0.192/32"), // Oracle metadata
	netip.MustParsePrefix("127.0.0.0/8"),    // the HOST's own loopback — unreachable from a sandbox
	netip.MustParsePrefix("10.42.0.0/16"),   // the sandbox bridge: neighbours + the host's bridge IP
	netip.MustParsePrefix("0.0.0.0/8"),      // "this network"
	netip.MustParsePrefix("224.0.0.0/4"),    // multicast
	netip.MustParsePrefix("240.0.0.0/4"),    // reserved, incl. 255.255.255.255 broadcast
	netip.MustParsePrefix("::1/128"),        // IPv6 loopback
	netip.MustParsePrefix("fe80::/10"),      // IPv6 link-local
	netip.MustParsePrefix("64:ff9b::/96"),   // NAT64 embedding of 169.254.169.254
	netip.MustParsePrefix("2002:a9fe::/32"), // 6to4 embedding of 169.254.0.0/16
	netip.MustParsePrefix("fd00:ec2::/64"),  // AWS IMDSv6
	netip.MustParsePrefix("::/128"),         // unspecified
	netip.MustParsePrefix("ff00::/8"),       // IPv6 multicast
	// CGNAT, and Tailscale's IPv6 range inside ULA. A host on a tailnet (or a
	// provider VPC on 100.64/10) reaches these with its OWN identity, and a
	// sandbox cannot reach them at all: its masquerade is eth0's only, so its
	// packets leave tailscale0 with a 10.42 source nobody accepts. Through the
	// proxy they would arrive as the host: a tenant points an allow-listed
	// name's DNS at a tailnet peer and gets its :80/:443 as the host.
	//
	// The host's own public and VPC addresses are deliberately NOT here: the
	// proxy dials only :80/:443, which on a host is the edge, and a sandbox
	// reaches the edge on its own (SECURITY.md §2); refusing them would break a
	// sandbox fetching a preview its own host serves.
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("fd7a:115c:a1e0::/48"),
}

// CheckDialable reports why an address may not be used as a proxy destination,
// or nil if it may.
//
// v4-in-v6 forms are unmapped first: "::ffff:169.254.169.254" and
// "169.254.169.254" are the same destination and must not have different
// answers.
func CheckDialable(a netip.Addr) error {
	if !a.IsValid() {
		return fmt.Errorf("invalid address")
	}
	a = canonical(a)
	for _, p := range blockedPrefixes {
		// Compare within one address family; Prefix.Contains is false across
		// families, which is exactly what we want.
		if p.Contains(a) {
			return fmt.Errorf("destination %s is not reachable from a sandbox (%s)", a, p)
		}
	}
	// Belt and braces for anything the table above misses in either family.
	if a.IsLoopback() || a.IsLinkLocalUnicast() || a.IsLinkLocalMulticast() ||
		a.IsMulticast() || a.IsUnspecified() || a.IsInterfaceLocalMulticast() {
		return fmt.Errorf("destination %s is not reachable from a sandbox (special-use)", a)
	}
	return nil
}

// FilterDialable keeps only the addresses a proxy may dial, preserving order.
func FilterDialable(in []netip.Addr) []netip.Addr {
	out := in[:0:0]
	for _, a := range in {
		if CheckDialable(a) == nil {
			out = append(out, a)
		}
	}
	return out
}
