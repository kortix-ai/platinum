package main

import (
	"bytes"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// recordLiveMove is recordNetconf plus the live move's own calls. The link
// holds the EUI-64 link-local address of mac (unless lls says otherwise).
func recordLiveMove(t *testing.T, mac string, have []netip.Prefix, liveErr error, lls ...netip.Addr) *[]string {
	t.Helper()
	calls := recordNetconf(t, mac, have)
	hw, _ := net.ParseMAC(mac)
	cur := hw // what the kernel holds: the read-back sees each set
	nlInterfaceByName = func(n string) (*net.Interface, error) {
		return &net.Interface{Index: 2, Name: n, HardwareAddr: cur}, nil
	}
	nlSetMAC = func(n string, m net.HardwareAddr) error {
		*calls = append(*calls, "mac "+m.String())
		cur = m
		return nil
	}
	if lls == nil {
		lls = []netip.Addr{eui64LinkLocal(hw)}
	}
	saved := []any{nlSetMACLive, nlLinkLocalAddrs, nlAddLinkLocal, nlDelAddrRaw, nlSendGARP, nlIP6Watch, nlAllAddrs6, moveSleep}
	moveSleep = func(time.Duration) { *calls = append(*calls, "waited the window") }
	t.Cleanup(func() {
		moveSleep = saved[7].(func(time.Duration))
		nlSetMACLive = saved[0].(func(string, net.HardwareAddr) error)
		nlLinkLocalAddrs = saved[1].(func(int) ([][]byte, []netip.Addr, error))
		nlAddLinkLocal = saved[2].(func(int, netip.Addr) error)
		nlDelAddrRaw = saved[3].(func([]byte) error)
		nlSendGARP = saved[4].(func(int, net.IP, net.HardwareAddr) error)
		nlIP6Watch = saved[5].(func() (ip6Watch, error))
		nlAllAddrs6 = saved[6].(func(int) ([][]byte, []netip.Addr, error))
	})
	// The IPv6 addresses the link holds: the link-local ones, as the swap leaves them.
	nlAllAddrs6 = func(int) ([][]byte, []netip.Addr, error) { return nil, lls, nil }
	nlIP6Watch = func() (ip6Watch, error) { return fakeIP6Watch{calls: calls, ok: true}, nil }
	nlSetMACLive = func(_ string, m net.HardwareAddr) error {
		if liveErr != nil {
			return liveErr
		}
		*calls = append(*calls, "live-mac "+m.String())
		cur = m
		return nil
	}
	nlLinkLocalAddrs = func(int) ([][]byte, []netip.Addr, error) {
		raws := make([][]byte, len(lls))
		for i, a := range lls {
			raws[i] = []byte(a.String())
		}
		return raws, lls, nil
	}
	nlAddLinkLocal = func(_ int, a netip.Addr) error {
		*calls = append(*calls, "ll+ "+a.String())
		lls = append(lls, a)
		return nil
	}
	nlDelAddrRaw = func(raw []byte) error {
		*calls = append(*calls, "ll- "+string(raw))
		for i, a := range lls {
			if a.String() == string(raw) {
				lls = append(lls[:i:i], lls[i+1:]...)
				break
			}
		}
		return nil
	}
	nlSendGARP = func(_ int, ip net.IP, m net.HardwareAddr) error {
		*calls = append(*calls, "garp "+ip.String()+" "+m.String())
		return nil
	}
	return calls
}

// fakeIP6Watch records what the move waited to see announced.
type fakeIP6Watch struct {
	calls *[]string
	ok    bool
}

func (f fakeIP6Watch) waitAnnounced(_ int, addrs []netip.Addr, _ time.Duration) bool {
	var s []string
	for _, a := range addrs {
		s = append(s, a.String())
	}
	*f.calls = append(*f.calls, "announced "+strings.Join(s, ","))
	return f.ok
}

func (fakeIP6Watch) close() {}

// The move without a bounce: the MAC on the running link, the new MAC's link-local
// address in place of the old one, IPv6, then IPv4 and the route last, then the
// announcement. No link down, no settle wait. On main there is no live move: the
// MAC change took the link down and waited for its link-local address to come back.
func TestNetconfApplyLiveMovesWithoutABounce(t *testing.T) {
	calls := recordLiveMove(t, "02:42:00:00:d7:0f", []netip.Prefix{netip.MustParsePrefix("10.42.215.15/16")}, nil)
	rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "10.42.0.1", "02:42:0a:2a:01:05", func() { *calls = append(*calls, "ipv6") })
	if err != nil {
		t.Fatal(err)
	}
	want := "live-mac 02:42:0a:2a:01:05|ll+ fe80::42:aff:fe2a:105|ll- fe80::42:ff:fe00:d70f|flush|up lo|up eth0|ipv6|announced fe80::42:aff:fe2a:105|v4 10.42.1.5|route 10.42.0.1|garp 10.42.1.5 02:42:0a:2a:01:05"
	if got := strings.Join(*calls, "|"); got != want {
		t.Fatalf("calls:\n%s\nwant:\n%s", got, want)
	}
	if !rep.Live || rep.Bounced || !rep.Settled || !rep.IP6Notified || rep.LinkLocal != "swapped" || !rep.GARP || rep.MAC != "02:42:0a:2a:01:05" {
		t.Fatalf("report %+v", rep)
	}
	for _, k := range []string{"mac", "ll", "v4flush", "ip6", "v4", "route", "garp"} {
		if _, ok := rep.StepsUs[k]; !ok {
			t.Fatalf("no %s step in %v", k, rep.StepsUs)
		}
	}
	if _, ok := rep.StepsUs["settle"]; ok {
		t.Fatal("a live move waited for a settle")
	}
}

// An announcement that never comes within the wait is reported, not hidden; and
// when the move cannot tell (no subscription, a listing that failed) it waits the
// whole window and reports the same, so the host settles the old way.
func TestNetconfApplyLiveReportsAnUnannouncedIPv6Address(t *testing.T) {
	calls := recordLiveMove(t, "02:42:00:00:d7:0f", nil, nil)
	nlIP6Watch = func() (ip6Watch, error) { return fakeIP6Watch{calls: calls, ok: false}, nil }
	rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "", "02:42:0a:2a:01:05", nil)
	if err != nil || rep.IP6Notified {
		t.Fatalf("report %+v err %v", rep, err)
	}
	for name, setup := range map[string]func(){
		"no subscription": func() { nlIP6Watch = func() (ip6Watch, error) { return nil, syscall.ENOBUFS } },
		"listing failed":  func() { nlAllAddrs6 = func(int) ([][]byte, []netip.Addr, error) { return nil, nil, syscall.EIO } },
	} {
		calls := recordLiveMove(t, "02:42:00:00:d7:0f", nil, nil)
		setup()
		rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "", "02:42:0a:2a:01:05", nil)
		got := strings.Join(*calls, "|")
		if err != nil || rep.IP6Notified || !strings.Contains(got, "waited the window|v4 10.42.1.5") {
			t.Fatalf("%s: report %+v err %v calls %s", name, rep, err, got)
		}
	}
}

// A driver that cannot change its MAC on a running link (EBUSY) is bounced and
// settled before anything is added, as netconfApply does: IPv4 still goes on last.
func TestNetconfApplyLiveBouncesADriverThatNeedsTheLinkDown(t *testing.T) {
	calls := recordLiveMove(t, "02:42:00:00:d7:0f", []netip.Prefix{netip.MustParsePrefix("10.42.215.15/16")}, syscall.EBUSY)
	rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "10.42.0.1", "02:42:0a:2a:01:05", func() { *calls = append(*calls, "ipv6") })
	if err != nil {
		t.Fatal(err)
	}
	want := "mac 02:42:0a:2a:01:05|flush|up lo|up eth0|settle eth0|ipv6|v4 10.42.1.5|route 10.42.0.1|garp 10.42.1.5 02:42:0a:2a:01:05"
	if got := strings.Join(*calls, "|"); got != want {
		t.Fatalf("calls:\n%s\nwant:\n%s", got, want)
	}
	if rep.Live || !rep.Bounced || !rep.Settled || rep.MAC != "02:42:0a:2a:01:05" {
		t.Fatalf("report %+v", rep)
	}
	// A bounced link that does not settle in time is reported so, and the host
	// settles it the old way.
	recordLiveMove(t, "02:42:00:00:d7:0f", nil, syscall.EBUSY)
	nlLinkSettle = func(string) bool { return false }
	if rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "", "02:42:0a:2a:01:05", nil); err != nil || rep.Settled {
		t.Fatalf("unsettled bounce reported %+v %v", rep, err)
	}
	// Any other refusal is the move's failure, not a bounce.
	recordLiveMove(t, "02:42:00:00:d7:0f", nil, syscall.EADDRNOTAVAIL)
	if _, err := netconfApplyLive("eth0", "10.42.1.5", 16, "", "02:42:0a:2a:01:05", nil); err == nil {
		t.Fatal("EADDRNOTAVAIL was not an error")
	}
}

// A repeated request (the host's re-send) changes nothing it already did.
func TestNetconfApplyLiveRepeatedChangesNothing(t *testing.T) {
	calls := recordLiveMove(t, "02:42:0a:2a:01:05", []netip.Prefix{netip.MustParsePrefix("10.42.1.5/16")}, nil)
	rep, err := netconfApplyLive("eth0", "10.42.1.5", 16, "10.42.0.1", "02:42:0a:2a:01:05", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(*calls, "|"); got != "up lo|up eth0|route 10.42.0.1|garp 10.42.1.5 02:42:0a:2a:01:05" {
		t.Fatalf("calls: %s", got)
	}
	if rep.LinkLocal != "kept" {
		t.Fatalf("report %+v", rep)
	}
}

// Only the kernel's EUI-64 form of the old MAC is swapped; another form is left as
// it is (a bounce would not derive it from the MAC), and no address is added where
// there was none.
func TestLinkLocalSwapOnlyTheOldMACsEUI64(t *testing.T) {
	oldMAC, _ := net.ParseMAC("02:42:00:00:d7:0f")
	newMAC, _ := net.ParseMAC("02:42:0a:2a:01:05")
	other := netip.MustParseAddr("fe80::1234:5678:9abc:def0")
	for _, c := range []struct {
		lls   []netip.Addr
		want  string
		calls string
	}{
		{[]netip.Addr{eui64LinkLocal(oldMAC)}, "swapped", "ll+ fe80::42:aff:fe2a:105|ll- fe80::42:ff:fe00:d70f"},
		{[]netip.Addr{other}, "other", ""},
		{[]netip.Addr{}, "absent", ""},
		{[]netip.Addr{eui64LinkLocal(newMAC)}, "swapped", ""},
	} {
		calls := recordLiveMove(t, "02:42:00:00:d7:0f", nil, nil, c.lls...)
		got, err := linkLocalSwap(2, oldMAC, newMAC)
		if err != nil || got != c.want || strings.Join(*calls, "|") != c.calls {
			t.Fatalf("%v: %q %v calls %q, want %q calls %q", c.lls, got, err, strings.Join(*calls, "|"), c.want, c.calls)
		}
	}
}

// The kernel's own derivation, as a Dev guest showed it: 02:42:00:00:d7:0f has
// fe80::42:ff:fe00:d70f.
func TestEUI64LinkLocal(t *testing.T) {
	m, _ := net.ParseMAC("02:42:00:00:d7:0f")
	if got := eui64LinkLocal(m).String(); got != "fe80::42:ff:fe00:d70f" {
		t.Fatalf("got %s", got)
	}
}

func TestGARPFrame(t *testing.T) {
	m, _ := net.ParseMAC("02:42:0a:2a:01:05")
	f := garpFrame(net.ParseIP("10.42.1.5"), m)
	want := []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02, 0x42, 0x0a, 0x2a, 0x01, 0x05, 0x08, 0x06,
		0, 1, 8, 0, 6, 4, 0, 1, 0x02, 0x42, 0x0a, 0x2a, 0x01, 0x05, 10, 42, 1, 5, 0, 0, 0, 0, 0, 0, 10, 42, 1, 5}
	if !bytes.Equal(f, want) {
		t.Fatalf("frame\n% x\nwant\n% x", f, want)
	}
}

// No test runs on the main thread. One that leaves its thread in a namespace of
// its own counts on Go ending that thread, and Go cannot end the main one:
// /proc/self would show the namespaces of that test to every test after it.
func init() { runtime.LockOSThread() }

// The live move on a real kernel: a veth (which, like virtio-net, takes a new MAC
// on a running link) in a private network namespace. The carrier does not change,
// the new MAC's link-local address is there when the call returns (and the old
// one gone), and the IPv4 address is the last address change. netconfApply's
// bounce, on the same link, changes the carrier twice. Needs root.
func TestNetconfApplyLiveAgainstTheKernelKeepsTheCarrier(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a private netns and a veth pair)")
	}
	ipBin, err := exec.LookPath("ip")
	if err != nil {
		t.Skip("needs iproute2 to build the fixture")
	}
	runtime.LockOSThread()
	if err := syscall.Unshare(syscall.CLONE_NEWNET | syscall.CLONE_NEWNS); err != nil {
		t.Skipf("unshare: %v", err)
	}
	if err := syscall.Mount("", "/", "", syscall.MS_REC|syscall.MS_PRIVATE, ""); err != nil {
		t.Skipf("private mounts: %v", err)
	}
	sys := t.TempDir()
	if err := syscall.Mount("sysfs", sys, "sysfs", 0, ""); err != nil {
		t.Skipf("sysfs for this netns: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(sys, syscall.MNT_DETACH) }) // before TempDir's removal
	ip := func(args ...string) string {
		out, err := exec.Command(ipBin, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("ip %v: %v: %s", args, err, out)
		}
		return string(out)
	}
	ip("link", "add", "eth9", "type", "veth", "peer", "name", "peer9")
	ip("link", "set", "eth9", "address", "02:42:00:00:00:07")
	ip("link", "set", "peer9", "up")
	ip("link", "set", "eth9", "up")
	ip("addr", "add", "10.42.0.7/16", "dev", "eth9")
	ipv6ConfDir = "/proc/sys/net/ipv6/conf"
	_ = os.WriteFile(ipv6ConfDir+"/eth9/accept_dad", []byte("0\n"), 0o644)
	changes := func() int {
		b, _ := os.ReadFile(filepath.Join(sys, "class/net/eth9/carrier_changes"))
		n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return n
	}
	ifi, _ := net.InterfaceByName("eth9")
	lls := func() []string {
		_, a, _ := linkLocalAddrs6(ifi.Index)
		var s []string
		for _, x := range a {
			s = append(s, x.String())
		}
		return s
	}
	deadline := time.Now().Add(3 * time.Second)
	for len(lls()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := lls(); len(got) != 1 || got[0] != "fe80::42:ff:fe00:7" {
		t.Fatalf("fixture's link-local: %v", got)
	}
	c0 := changes()
	// The order of the kernel's address events, as they happen.
	mon := exec.Command(ipBin, "-o", "monitor", "address", "dev", "eth9")
	var events bytes.Buffer
	mon.Stdout = &events
	if err := mon.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond) // the monitor's subscription
	rep, err := netconfApplyLive("eth9", "10.42.1.5", 16, "", "02:42:0a:2a:01:05", nil)
	if err != nil {
		t.Fatalf("netconfApplyLive: %v", err)
	}
	time.Sleep(300 * time.Millisecond) // anything late would show here
	_ = mon.Process.Kill()
	_ = mon.Wait()
	ev := strings.Split(strings.TrimSpace(events.String()), "\n")
	at := func(sub string) int {
		for i, l := range ev {
			if strings.Contains(l, sub) {
				return i
			}
		}
		return -1
	}
	newLL, oldLL, v4 := at("inet6 fe80::42:aff:fe2a:105/64"), at("Deleted"), at("inet 10.42.1.5/16")
	if newLL < 0 || v4 < 0 || newLL > v4 || v4 != len(ev)-1 {
		t.Fatalf("address events (want the new link-local before IPv4, and IPv4 last):\n%s", events.String())
	}
	if oldLL < 0 || oldLL > v4 {
		t.Fatalf("the old link-local was not removed before IPv4:\n%s", events.String())
	}
	if c := changes(); c != c0 || !rep.Live || rep.Bounced {
		t.Fatalf("carrier changes %d -> %d, report %+v: the live move bounced the link", c0, c, rep)
	}
	if got := lls(); len(got) != 1 || got[0] != "fe80::42:aff:fe2a:105" {
		t.Fatalf("link-local after the move: %v, want only the new MAC's", got)
	}
	if !strings.Contains(ip("-o", "-4", "addr", "show", "dev", "eth9"), "10.42.1.5/16") {
		t.Fatal("the IPv4 address is not on")
	}
	// The bounce, for contrast.
	c1 := changes()
	if err := netconfApply("eth9", "10.42.1.6", 16, "", "02:42:0a:2a:01:06", nil); err != nil {
		t.Fatal(err)
	}
	if c := changes(); c-c1 != 2 {
		t.Fatalf("the bounce changed the carrier %d times, want 2 (down and up)", c-c1)
	}
	t.Logf("carrier changes: live move %d, bounce %d", 0, changes()-c1)
}

// sendGARP's frame goes out on the interface: a packet socket on the peer of a
// veth sees it. Needs root.
func TestSendGARPReachesThePeer(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (a private netns and a veth pair)")
	}
	ipBin, err := exec.LookPath("ip")
	if err != nil {
		t.Skip("needs iproute2")
	}
	runtime.LockOSThread()
	if err := syscall.Unshare(syscall.CLONE_NEWNET); err != nil {
		t.Skipf("unshare: %v", err)
	}
	for _, a := range [][]string{{"link", "add", "eth8", "type", "veth", "peer", "name", "peer8"}, {"link", "set", "eth8", "up"}, {"link", "set", "peer8", "up"}} {
		if out, err := exec.Command(ipBin, a...).CombinedOutput(); err != nil {
			t.Fatalf("ip %v: %v %s", a, err, out)
		}
	}
	peer, _ := net.InterfaceByName("peer8")
	eth, _ := net.InterfaceByName("eth8")
	fd, err := syscall.Socket(syscall.AF_PACKET, syscall.SOCK_RAW, int(htons(syscall.ETH_P_ARP)))
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	if err := syscall.Bind(fd, &syscall.SockaddrLinklayer{Protocol: htons(syscall.ETH_P_ARP), Ifindex: peer.Index}); err != nil {
		t.Fatal(err)
	}
	tv := syscall.Timeval{Sec: 2}
	_ = syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv)
	m, _ := net.ParseMAC("02:42:0a:2a:01:05")
	if err := sendGARP(eth.Index, net.ParseIP("10.42.1.5"), m); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 128)
	n, _, err := syscall.Recvfrom(fd, buf, 0)
	if err != nil {
		t.Fatalf("no frame on the peer: %v", err)
	}
	if !bytes.Equal(buf[:42], garpFrame(net.ParseIP("10.42.1.5"), m)) {
		t.Fatalf("frame % x", buf[:n])
	}
}
