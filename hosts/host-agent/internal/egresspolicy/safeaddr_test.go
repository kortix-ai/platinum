package egresspolicy

import (
	"net/netip"
	"testing"
)

// The proxy's upstream connections are host-originated: they traverse OUTPUT,
// never FORWARD, so the guard chain, the cross-tenant drops and the per-sandbox
// chain are ALL bypassed for them. CheckDialable is the only thing standing
// between "a tenant allow-listed a hostname" and "the host-agent fetched cloud
// credentials on their behalf". These tests are the specification of that.

func TestCheckDialableRefusesTheConfusedDeputyTargets(t *testing.T) {
	for _, s := range []string{
		// Cloud metadata — the whole reason this file exists.
		"169.254.169.254", // AWS / GCP / Azure / DigitalOcean
		"169.254.42.42",   // Scaleway
		"169.254.0.1",
		"192.0.0.192", // Oracle
		// The HOST's own loopback: host-agent :18048, CH API sockets, anything
		// bound to localhost. Unreachable from inside a sandbox, reachable from
		// the proxy — so it must be refused here or nowhere.
		"127.0.0.1", "127.0.0.53", "127.255.255.255",
		// The sandbox bridge: neighbours, plus the host's own bridge address.
		// The redirect rule already excludes this range; this is the second lock.
		"10.42.0.1", "10.42.1.5", "10.42.255.254",
		// Meaningless or dangerous as a destination.
		"0.0.0.0", "0.1.2.3", "224.0.0.1", "239.255.255.250", "255.255.255.255",
		"240.0.0.1",
		// IPv6 equivalents.
		"::1", "fe80::1", "ff02::1", "::",
		"64:ff9b::a9fe:a9fe", // NAT64-embedded 169.254.169.254
		"2002:a9fe:a9fe::1",  // 6to4-embedded link-local
		"fd00:ec2::254",      // AWS IMDSv6
	} {
		a := netip.MustParseAddr(s)
		if err := CheckDialable(a); err == nil {
			t.Fatalf("%s must NOT be dialable by the proxy", s)
		}
	}
}

func TestCheckDialableUnmapsV4In6(t *testing.T) {
	// "::ffff:169.254.169.254" and "169.254.169.254" are the same destination.
	// A guard that answered differently for the two spellings would be no guard.
	for _, s := range []string{
		"::ffff:169.254.169.254",
		"::ffff:127.0.0.1",
		"::ffff:10.42.0.1",
	} {
		if err := CheckDialable(netip.MustParseAddr(s)); err == nil {
			t.Fatalf("%s must NOT be dialable (v4-in-v6 form of a blocked address)", s)
		}
	}
}

func TestCheckDialableAllowsOrdinaryDestinations(t *testing.T) {
	for _, s := range []string{
		"1.1.1.1", "8.8.8.8", "93.184.216.34", "140.82.121.4",
		"2606:4700:4700::1111",
		// RFC 1918 outside the bridge is deliberately allowed: a sandbox already
		// reaches these directly today (forward accepts, postrouting
		// masquerades), so refusing them here would not close an exposure — it
		// would only make an allow-listed internal hostname behave differently
		// from the same address written as a CIDR.
		"10.0.0.5", "172.16.0.1", "192.168.1.1",
	} {
		if err := CheckDialable(netip.MustParseAddr(s)); err != nil {
			t.Fatalf("%s should be dialable: %v", s, err)
		}
	}
}

func TestCheckDialableRejectsInvalid(t *testing.T) {
	if err := CheckDialable(netip.Addr{}); err == nil {
		t.Fatal("the zero Addr must not be dialable")
	}
}

func TestFilterDialableKeepsOrderAndDropsBlocked(t *testing.T) {
	// The real shape of the DNS-rebinding defence: a hostname resolving to a mix
	// of public and blocked addresses must yield only the public ones, and a
	// hostname resolving ONLY to blocked addresses must yield nothing at all
	// (the proxy then refuses the connection rather than dialing something).
	in := []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("1.1.1.1"),
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("8.8.8.8"),
	}
	got := FilterDialable(in)
	if len(got) != 2 || got[0].String() != "1.1.1.1" || got[1].String() != "8.8.8.8" {
		t.Fatalf("FilterDialable = %v, want [1.1.1.1 8.8.8.8]", got)
	}

	onlyBlocked := []netip.Addr{
		netip.MustParseAddr("169.254.169.254"),
		netip.MustParseAddr("127.0.0.1"),
	}
	if got := FilterDialable(onlyBlocked); len(got) != 0 {
		t.Fatalf("a name resolving only to blocked addresses must yield none, got %v", got)
	}

	// Must not mutate the caller's slice — the proxy logs the original list.
	if in[0].String() != "169.254.169.254" {
		t.Fatalf("FilterDialable mutated its input: %v", in)
	}
}

// TestBlockedRangesCoverNetguardAlwaysOn keeps the proxy's blocklist from
// drifting below the FORWARD-hook guard's. netguard.AlwaysOn is duplicated here
// deliberately rather than imported (so a change there cannot silently widen
// the proxy) — which is exactly why it needs a test that notices divergence.
func TestBlockedRangesCoverNetguardAlwaysOn(t *testing.T) {
	// One representative address inside each netguard.AlwaysOn prefix.
	for _, s := range []string{
		"169.254.169.254",    // 169.254.0.0/16
		"fe80::1",            // fe80::/10
		"64:ff9b::a9fe:a9fe", // 64:ff9b::/96
		"2002:a9fe::1",       // 2002:a9fe::/32
		"fd00:ec2::254",      // fd00:ec2::/64
		"192.0.0.192",        // 192.0.0.192/32
		"127.0.0.1",          // 127.0.0.0/8
	} {
		if err := CheckDialable(netip.MustParseAddr(s)); err == nil {
			t.Fatalf("%s is in netguard.AlwaysOn but the proxy would dial it — the two lists have drifted", s)
		}
	}
}

// The proxy dials as the host: a tailnet/CGNAT address would arrive with the
// host's tailnet identity, which no sandbox has. Refused whatever DNS the
// tenant points an allow-listed name at.
func TestCheckDialableRefusesTheTailnet(t *testing.T) {
	for _, s := range []string{
		"100.64.0.1", "100.101.102.103", "100.127.255.254", "::ffff:100.100.100.100",
		"fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12::42",
		"0.0.0.1",
	} {
		if err := CheckDialable(netip.MustParseAddr(s)); err == nil {
			t.Errorf("%s should be refused", s)
		}
	}
	for _, s := range []string{"100.63.255.255", "100.128.0.1", "fd00::1", "fd7a:115c:a1e1::1"} {
		if err := CheckDialable(netip.MustParseAddr(s)); err != nil {
			t.Errorf("%s should be dialable: %v", s, err)
		}
	}
}
