package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func TestParseCmdlineNetReadsIPv6(t *testing.T) {
	c := parseCmdlineNet("console=ttyS0 pt_ip=10.42.1.5 pt_gw=10.42.0.1 pt_mask=16 pt_ip6=fd11:17ec:184c::a2a:105/64 pt_gw6=fd11:17ec:184c::1 quiet")
	if c.ip != "10.42.1.5" || c.gw != "10.42.0.1" || c.mask != 16 {
		t.Fatalf("IPv4 half = %+v", c)
	}
	if c.ip6 != "fd11:17ec:184c::a2a:105/64" || c.gw6 != "fd11:17ec:184c::1" {
		t.Fatalf("IPv6 half = %+v", c)
	}
	// A host agent from before guest IPv6, and the prefixes not colliding.
	c = parseCmdlineNet("pt_ip=10.42.1.5 pt_gw=10.42.0.1")
	if c.ip6 != "" || c.gw6 != "" || c.ip != "10.42.1.5" || c.mask != 16 {
		t.Fatalf("no IPv6 tokens = %+v", c)
	}
}

func TestParseIP6ConfigRejectsAnythingOdd(t *testing.T) {
	if _, _, ok := parseIP6Config("fd11:17ec:184c::a2a:105/64", "fd11:17ec:184c::1"); !ok {
		t.Fatal("the host's real config must parse")
	}
	for _, c := range [][2]string{
		{"", ""},
		{"10.42.1.5/16", "10.42.0.1"}, // IPv4
		{"::ffff:10.42.1.5/96", "::ffff:10.42.0.1"},               // 4in6
		{"fd11:17ec:184c::a2a:105", "fd11:17ec:184c::1"},          // no prefix length
		{"fd11:17ec:184c::a2a:105/64", "fd99::1"},                 // gateway off-link
		{"fd11:17ec:184c::a2a:105/64", "fd11:17ec:184c::a2a:105"}, // gateway is us
		{"fd11:17ec:184c::a2a:105/64", "-h"},
		{"fd11:17ec:184c::a2a:105/0", "fd11:17ec:184c::1"},
	} {
		if _, _, ok := parseIP6Config(c[0], c[1]); ok {
			t.Fatalf("parseIP6Config(%q, %q) must refuse", c[0], c[1])
		}
	}
}

// The request fields are additive: an old host's reconfigure_net still parses
// to no IPv6 at all, and a new one's carries it.
func TestReconfigureNetIPv6Fields(t *testing.T) {
	var old req
	if err := json.Unmarshal([]byte(`{"op":"reconfigure_net","ip":"10.42.1.5","mask":16,"gateway":"10.42.0.1"}`), &old); err != nil {
		t.Fatal(err)
	}
	if old.IP6 != "" || old.Gateway6 != "" || old.ClearIP6 {
		t.Fatalf("an old request must leave IPv6 alone: %+v", old)
	}
	var cur req
	if err := json.Unmarshal([]byte(`{"op":"reconfigure_net","ip":"10.42.1.5","ip6":"fd11:17ec:184c::a2a:105/64","gateway6":"fd11:17ec:184c::1"}`), &cur); err != nil {
		t.Fatal(err)
	}
	if cur.IP6 != "fd11:17ec:184c::a2a:105/64" || cur.Gateway6 != "fd11:17ec:184c::1" {
		t.Fatalf("new request = %+v", cur)
	}
	var clr req
	if err := json.Unmarshal([]byte(`{"op":"reconfigure_net","ip":"10.42.1.5","clear_ip6":true}`), &clr); err != nil || !clr.ClearIP6 {
		t.Fatalf("clear request = %+v err=%v", clr, err)
	}
}

// The netlink half, for real, in a private network namespace on a dummy link.
// Needs root and iproute2 (to create the link and to read the result back):
// run on a dev host with sudo; skipped elsewhere.
func TestNetconf6AgainstTheKernel(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a private netns and a dummy link)")
	}
	ipBin, err := exec.LookPath("ip")
	if err != nil {
		t.Skip("needs iproute2 to build the fixture")
	}
	runtime.LockOSThread() // the thread is left in the private netns; never unlocked, so Go retires it
	if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
		t.Skipf("unshare(CLONE_NEWNET): %v", err)
	}
	ip := func(args ...string) string {
		out, err := exec.Command(ipBin, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("ip %v: %v: %s", args, err, out)
		}
		return string(out)
	}
	ip("link", "add", "eth9", "type", "dummy")
	ip("link", "set", "eth9", "up")
	// A clone restores holding its template's address and route.
	ip("-6", "addr", "add", "fd11:17ec:184c::a2a:9/64", "dev", "eth9", "nodad")
	ip("-6", "route", "add", "default", "via", "fd11:17ec:184c::1", "dev", "eth9")

	if err := netconf6Apply("eth9", "fd11:17ec:184c::a2a:105/64", "fd11:17ec:184c::1"); err != nil {
		t.Fatalf("netconf6Apply: %v", err)
	}
	addrs := ip("-6", "-o", "addr", "show", "dev", "eth9", "scope", "global")
	if !strings.Contains(addrs, "fd11:17ec:184c::a2a:105/64") || strings.Contains(addrs, "::a2a:9/") {
		t.Fatalf("want exactly the new address, got:\n%s", addrs)
	}
	if strings.Contains(addrs, "tentative") {
		t.Fatalf("the address must be usable at once (nodad):\n%s", addrs)
	}
	if r := ip("-6", "route", "show", "default"); !strings.Contains(r, "via fd11:17ec:184c::1 dev eth9") {
		t.Fatalf("default route = %q", r)
	}
	// Idempotent: the host re-sends reconfigure_net until it sees the guest.
	if err := netconf6Apply("eth9", "fd11:17ec:184c::a2a:105/64", "fd11:17ec:184c::1"); err != nil {
		t.Fatalf("second netconf6Apply: %v", err)
	}
	if n := strings.Count(ip("-6", "-o", "addr", "show", "dev", "eth9", "scope", "global"), "inet6 "); n != 1 {
		t.Fatalf("want one global address after a re-apply, got %d", n)
	}
	if err := netconf6Clear("eth9"); err != nil {
		t.Fatalf("netconf6Clear: %v", err)
	}
	if a := ip("-6", "-o", "addr", "show", "dev", "eth9", "scope", "global"); strings.TrimSpace(a) != "" {
		t.Fatalf("clear must drop every global address, got:\n%s", a)
	}
	if r := ip("-6", "route", "show", "default"); strings.TrimSpace(r) != "" {
		t.Fatalf("clear must drop the default route, got %q", r)
	}
	if a := ip("-6", "-o", "addr", "show", "dev", "eth9", "scope", "link"); !strings.Contains(a, "fe80::") {
		t.Fatalf("link-local must survive a clear, got:\n%s", a)
	}
	// bootNetconf's clone guard: the command line's IPv6 belongs only to the
	// guest that holds the command line's IPv4.
	ip("addr", "add", "10.42.1.5/16", "dev", "eth9")
	if !hasIPv4("eth9", "10.42.1.5") || hasIPv4("eth9", "10.42.9.9") || hasIPv4("nope0", "10.42.1.5") {
		t.Fatal("hasIPv4 must match exactly the address the interface holds")
	}
}

// A MAC change bounces the link, which re-adds the IPv6 link-local address;
// dadOff makes it final at once instead of tentative for 1-2 s (netconf.go).
func TestDadOffWritesAcceptDadZero(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(root+"/eth0", 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root+"/eth0/accept_dad", []byte("1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := ipv6ConfDir
	ipv6ConfDir = root
	defer func() { ipv6ConfDir = old }()
	dadOff("eth0")
	b, _ := os.ReadFile(root + "/eth0/accept_dad")
	if string(b) != "0\n" {
		t.Fatalf("accept_dad = %q, want 0", b)
	}
	dadOff("eth9") // no such interface: nothing happens, nothing fails
}
