package main

import (
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// recordNetconf swaps netconfApply's kernel calls for recorders. The interface
// starts on `mac` holding `have`.
func recordNetconf(t *testing.T, mac string, have []netip.Prefix) *[]string {
	t.Helper()
	var calls []string
	hw, _ := net.ParseMAC(mac)
	saved := []any{nlInterfaceByName, nlSetMAC, nlIPv4Prefixes, nlAddrFlush, nlIfUp, nlLinkSettle, nlAddrAdd, nlRouteDefault}
	t.Cleanup(func() {
		nlInterfaceByName = saved[0].(func(string) (*net.Interface, error))
		nlSetMAC = saved[1].(func(string, net.HardwareAddr) error)
		nlIPv4Prefixes = saved[2].(func(*net.Interface) ([]netip.Prefix, error))
		nlAddrFlush = saved[3].(func(int) error)
		nlIfUp = saved[4].(func(string) error)
		nlLinkSettle = saved[5].(func(string) bool)
		nlAddrAdd = saved[6].(func(int, net.IP, int) error)
		nlRouteDefault = saved[7].(func(int, net.IP) error)
	})
	nlInterfaceByName = func(n string) (*net.Interface, error) {
		return &net.Interface{Index: 2, Name: n, HardwareAddr: hw}, nil
	}
	nlSetMAC = func(n string, m net.HardwareAddr) error { calls = append(calls, "mac "+m.String()); return nil }
	nlIPv4Prefixes = func(*net.Interface) ([]netip.Prefix, error) { return have, nil }
	nlAddrFlush = func(int) error { calls = append(calls, "flush"); return nil }
	nlIfUp = func(n string) error { calls = append(calls, "up "+n); return nil }
	nlLinkSettle = func(n string) bool { calls = append(calls, "settle "+n); return true }
	nlAddrAdd = func(_ int, ip net.IP, p int) error { calls = append(calls, "v4 "+ip.String()); return nil }
	nlRouteDefault = func(_ int, gw net.IP) error { calls = append(calls, "route "+gw.String()); return nil }
	ipv6ConfDir = t.TempDir() // dadOff writes here
	t.Cleanup(func() { ipv6ConfDir = "/proc/sys/net/ipv6/conf" })
	return &calls
}

// The address the host's verify reads goes on last: after the link is up, after a
// bounced link has settled (its IPv6 link-local address exists) and after the IPv6
// half. On main IPv4 went on before the link came up and IPv6 after it, so the
// verify could pass while the guest's addresses were still changing, and a restored
// Chromium failed navigations with net::ERR_NETWORK_CHANGED (prod 2026-12-09).
func TestNetconfApplyPutsIPv4OnLast(t *testing.T) {
	calls := recordNetconf(t, "02:42:00:00:00:07", []netip.Prefix{netip.MustParsePrefix("10.42.0.7/16")})
	err := netconfApply("eth0", "10.42.1.5", 16, "10.42.0.1", "02:42:00:00:01:05", func() { *calls = append(*calls, "ipv6") })
	if err != nil {
		t.Fatal(err)
	}
	want := "mac 02:42:00:00:01:05|flush|up lo|up eth0|settle eth0|ipv6|v4 10.42.1.5|route 10.42.0.1"
	if got := strings.Join(*calls, "|"); got != want {
		t.Fatalf("calls:\n%s\nwant:\n%s", got, want)
	}
}

// The host re-sends reconfigure_net until it sees the guest. A copy that finds the
// MAC stamped and the address in place changes nothing: no bounce, no wait, no
// flush and re-add of the address (that is an address change of its own).
func TestNetconfApplyRepeatedChangesNothing(t *testing.T) {
	calls := recordNetconf(t, "02:42:00:00:01:05", []netip.Prefix{netip.MustParsePrefix("10.42.1.5/16")})
	if err := netconfApply("eth0", "10.42.1.5", 16, "10.42.0.1", "02:42:00:00:01:05", nil); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(*calls, "|"); got != "up lo|up eth0|route 10.42.0.1" {
		t.Fatalf("calls: %s", got)
	}
}

// A cold boot (no MAC) bounces nothing and so waits for nothing.
func TestNetconfApplyColdBootDoesNotWait(t *testing.T) {
	calls := recordNetconf(t, "02:42:00:00:01:05", nil)
	if err := netconfApply("eth0", "10.42.1.5", 16, "10.42.0.1", "", nil); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(*calls, "|"); got != "flush|up lo|up eth0|v4 10.42.1.5|route 10.42.0.1" {
		t.Fatalf("calls: %s", got)
	}
}

func TestLinkSettled(t *testing.T) {
	var running, ll bool
	savedIf, savedLL := nlInterfaceByName, nlHasLinkLocal6
	ipv6ConfDir = t.TempDir()
	t.Cleanup(func() { nlInterfaceByName, nlHasLinkLocal6, ipv6ConfDir = savedIf, savedLL, "/proc/sys/net/ipv6/conf" })
	nlInterfaceByName = func(n string) (*net.Interface, error) {
		f := net.FlagUp
		if running {
			f |= net.FlagRunning
		}
		return &net.Interface{Index: 2, Name: n, Flags: f}, nil
	}
	nlHasLinkLocal6 = func(int) bool { return ll }
	dis := filepath.Join(ipv6ConfDir, "eth0", "disable_ipv6")
	if err := os.MkdirAll(filepath.Dir(dis), 0o755); err != nil {
		t.Fatal(err)
	}
	put := func(s string) {
		if err := os.WriteFile(dis, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put("0\n")
	for _, c := range []struct {
		running, ll bool
		want        bool
		why         string
	}{
		{false, true, false, "a link without carrier is not settled"},
		{true, false, false, "up but without its link-local address yet is not settled"},
		{true, true, true, "up with its link-local address is settled"},
	} {
		running, ll = c.running, c.ll
		if got := linkSettled("eth0"); got != c.want {
			t.Errorf("%s: got %v", c.why, got)
		}
	}
	running, ll = true, false
	put("1\n")
	if !linkSettled("eth0") {
		t.Error("IPv6 disabled on the link: no link-local address will come, so up is settled")
	}
	put("0\n")
	linkSettleTimeout, linkSettleStep = 100*time.Millisecond, 10*time.Millisecond
	t.Cleanup(func() { linkSettleTimeout, linkSettleStep = 1500*time.Millisecond, 25*time.Millisecond })
	t0 := time.Now()
	if waitLinkSettled("eth0") || time.Since(t0) > time.Second {
		t.Errorf("a link that never settles: waited %v and reported settled", time.Since(t0))
	}
}

// The race for real: a veth whose peer comes up 300 ms after the MAC restamp, so
// the carrier, and with it the kernel's link-local address, comes late, as on a
// restored virtio-net guest. The IPv4 address must not be visible before the
// link-local one. Needs root and iproute2: run on a dev host with sudo; skipped
// elsewhere.
func TestNetconfApplyAgainstTheKernelWaitsForCarrier(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a private netns and a veth pair)")
	}
	ipBin, err := exec.LookPath("ip")
	if err != nil {
		t.Skip("needs iproute2 to build the fixture")
	}
	runtime.LockOSThread()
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
	ip("link", "add", "eth9", "type", "veth", "peer", "name", "peer9")
	ip("link", "set", "eth9", "address", "02:42:00:00:00:07")
	ip("link", "set", "eth9", "up")
	ip("addr", "add", "10.42.0.7/16", "dev", "eth9") // the template's address, as a clone restores holding it
	// Children started from this (locked, private-netns) thread inherit the netns;
	// another goroutine could land on a thread in the host's. A watcher logs eth9's
	// addresses with a timestamp; the peer comes up 300 ms from now.
	log := filepath.Join(t.TempDir(), "addrs")
	watch := exec.Command("sh", "-c", `end=$(( $(date +%s%N) + 3000000000 )); while [ $(date +%s%N) -lt $end ]; do echo "$(date +%s%N) $(`+ipBin+` -o addr show dev eth9 | tr '\n' ' ')" >>"$1"; sleep 0.005; done`, "sh", log)
	peer := exec.Command("sh", "-c", "sleep 0.3; "+ipBin+" link set peer9 up")
	if err := watch.Start(); err != nil {
		t.Fatal(err)
	}
	if err := peer.Start(); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	if err := netconfApply("eth9", "10.42.1.5", 16, "", "02:42:00:00:01:05", nil); err != nil {
		t.Fatalf("netconfApply: %v", err)
	}
	if took := time.Since(t0); took >= linkSettleTimeout {
		t.Fatalf("netconfApply took %v: the wait ran out instead of seeing the link settle at the carrier (300 ms)", took)
	}
	_ = peer.Wait()
	_ = watch.Wait()
	b, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	var v4At, llAt string
	for _, l := range strings.Split(string(b), "\n") {
		ts, rest, _ := strings.Cut(l, " ")
		if v4At == "" && strings.Contains(rest, "10.42.1.5/16") {
			v4At = ts
		}
		if llAt == "" && strings.Contains(rest, "inet6 fe80::") {
			llAt = ts
		}
	}
	if v4At == "" || llAt == "" {
		t.Fatalf("never saw both: IPv4 at %q, link-local at %q", v4At, llAt)
	}
	if len(v4At) == len(llAt) && v4At < llAt {
		t.Fatalf("IPv4 (what the host verifies) was visible at %s ns, before the link-local address at %s ns", v4At, llAt)
	}
}

// A link that the kernel's link-watch has deferred settles at the first look: the
// wait asks for the link state the way ethtool does (linkSync), which makes the
// kernel process the pending event at once. Here the interface reports RUNNING
// and holds its link-local address only once linkSync has run, as on a restamped
// guest whose deferred event is still up to 1 s away (the fleet's guest kernel,
// Dev 2026-12-10). On main the wait never asked and ran out its bound.
func TestWaitLinkSettledSyncsTheDeferredLinkEvent(t *testing.T) {
	savedByName, savedSync, savedLL, savedTimeout := nlInterfaceByName, nlLinkSync, nlHasLinkLocal6, linkSettleTimeout
	t.Cleanup(func() {
		nlInterfaceByName, nlLinkSync, nlHasLinkLocal6, linkSettleTimeout = savedByName, savedSync, savedLL, savedTimeout
		ipv6ConfDir = "/proc/sys/net/ipv6/conf"
	})
	synced := 0
	nlInterfaceByName = func(n string) (*net.Interface, error) {
		f := net.FlagUp | net.FlagBroadcast
		if synced > 0 {
			f |= net.FlagRunning
		}
		return &net.Interface{Index: 2, Name: n, Flags: f}, nil
	}
	nlLinkSync = func(string) error { synced++; return nil }
	nlHasLinkLocal6 = func(int) bool { return synced > 0 }
	ipv6ConfDir = t.TempDir()
	if err := os.MkdirAll(filepath.Join(ipv6ConfDir, "eth0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ipv6ConfDir, "eth0", "disable_ipv6"), []byte("0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkSettleTimeout = 400 * time.Millisecond
	t0 := time.Now()
	ok := waitLinkSettled("eth0")
	if took := time.Since(t0); !ok || took > 100*time.Millisecond {
		t.Errorf("settled=%v after %v (%d link syncs) for a link one sync settles at once", ok, took, synced)
	}
}

// linkSync's ETHTOOL_GLINK request reaches the kernel as one: the loopback
// device answers it (get_link), so a malformed request (EFAULT, EINVAL) fails here.
func TestLinkSyncIsAWellFormedEthtoolRequest(t *testing.T) {
	if _, err := net.InterfaceByName("lo"); err != nil {
		t.Skipf("no lo: %v", err)
	}
	if err := linkSync("lo"); err != nil {
		if err == syscall.ENOTTY || err == syscall.EOPNOTSUPP || err == syscall.ENOSYS {
			t.Skipf("this kernel answers no ethtool requests: %v", err)
		}
		t.Fatalf("ETHTOOL_GLINK on lo: %v", err)
	}
	if err := linkSync("pt-no-such0"); err == nil {
		t.Fatal("ETHTOOL_GLINK on a missing interface answered no error")
	}
}
