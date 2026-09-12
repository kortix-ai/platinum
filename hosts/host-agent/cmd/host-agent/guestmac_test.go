package main

import "testing"

// The MAC is the only piece of a guest's addressing that travels inside the
// snapshot, so it is the only one a restored VM still carries. network.go mints
// it as 02:42:00:00:HI:LO and says why: "that mac↔ip is recoverable on snapshot
// restore". guestMACToIP is that recovery, and these are the two addresses it
// had to produce.
func TestGuestMACToIPDecodesTheAddressesProdLeftUnresolved(t *testing.T) {
	// Read off prod node-4 on 2026-08-17 from the snap/config.json of the two
	// live warm forks the scan could not resolve. The expected IPs are the
	// control plane's internal_ip for those same two sandboxes, so this pins the
	// decode against an independent source of truth rather than against itself.
	for _, c := range []struct{ mac, ip, sandbox string }{
		{"02:42:00:00:01:d2", "10.42.1.210", "sbx_01KZJGZ3WH8ETBBW2AS625E4JS"},
		{"02:42:00:00:01:d3", "10.42.1.211", "sbx_01KZJGZ7SQWNWT7C357TRNW2YQ"},
	} {
		if got := guestMACToIP(c.mac); got != c.ip {
			t.Errorf("%s (%s): got %q, want %q", c.mac, c.sandbox, got, c.ip)
		}
	}
}

// allocIP is the only minter of these MACs, so round-tripping its output is the
// real contract: anything it can hand out, this must decode.
func TestGuestMACToIPRoundTripsEveryAllocation(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)
	for i := 0; i < 600; i++ {
		_, ip, mac, err := allocIP()
		if err != nil {
			t.Fatalf("allocIP: %v", err)
		}
		if got := guestMACToIP(mac); got != ip {
			t.Fatalf("allocIP minted mac=%s for ip=%s but it decoded to %q", mac, ip, got)
		}
	}
}

// A wrong answer here reserves an address no VM holds, which silently shrinks
// the pool — strictly worse than returning nothing, because the caller already
// has fallbacks for nothing.
func TestGuestMACToIPRefusesAnythingItDidNotMint(t *testing.T) {
	for _, mac := range []string{
		"",                     // absent
		"not-a-mac",            // malformed
		"52:54:00:12:34:56",    // a foreign NIC (QEMU's OUI), not ours
		"02:42:00:01:01:d2",    // right prefix start, wrong 4th octet
		"02:42:00:00:01:00",    // .0 — network address, allocIP skips it
		"02:42:00:00:01:ff",    // .255 — broadcast, allocIP skips it
		"02:42:00:00:00:01",    // 10.42.0.1 — the host gateway, not a pool address
		"02:42:00:00:01",       // too short
		"02:42:00:00:01:d2:99", // too long
	} {
		if got := guestMACToIP(mac); got != "" {
			t.Errorf("guestMACToIP(%q) = %q, want \"\" — it must never guess", mac, got)
		}
	}
}

// The restore source dir is read off the hypervisor's own argv, which is the
// only reason this works for a VM whose kernel command line is gone. All three
// restore sites build the value the same way; these are their exact shapes.
func TestChRestoreSourceDirHandlesEveryRestoreSite(t *testing.T) {
	for _, c := range []struct{ name, arg, want string }{
		{
			// snapshot.go — restore, no options
			"bare", "source_url=file:///var/platinum/data/vms/sbx_a/snap",
			"/var/platinum/data/vms/sbx_a/snap",
		},
		{
			// snapshot.go — warm-fork clone. This is the prod node-4 argv verbatim.
			"clone", "source_url=file:///var/platinum/data/vms/sbx_01KZJGZ3WH8ETBBW2AS625E4JS/snap,memory_restore_mode=ondemand",
			"/var/platinum/data/vms/sbx_01KZJGZ3WH8ETBBW2AS625E4JS/snap",
		},
		{
			// pause.go — stop-snap resume
			"resume", "source_url=file:///var/platinum/data/vms/sbx_b/stop-snap,resume=true,memory_restore_mode=ondemand",
			"/var/platinum/data/vms/sbx_b/stop-snap",
		},
	} {
		got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--api-socket", "/x/api.sock", "--restore", c.arg, "--seccomp", "true"})
		if got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	// A cold boot has no --restore at all, and a dangling --restore must not
	// index past the end of argv.
	if got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--cmdline", "pt_ip=10.42.1.7"}); got != "" {
		t.Errorf("cold boot: got %q, want \"\"", got)
	}
	if got := chRestoreSourceDir([]string{"/usr/local/bin/cloud-hypervisor", "--restore"}); got != "" {
		t.Errorf("truncated argv: got %q, want \"\"", got)
	}
}
