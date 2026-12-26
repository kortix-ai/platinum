package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// arpGuest models the host's neighbour entry for a clone's new address and the
// guest behind it: the guest holds newIP from landAt on; a dial's SYN leaves only
// once the entry is resolved, and the entry resolves at the first ARP request
// the guest can answer: the kernel's own (at the first dial, then every
// kernelEvery) or a probe. A dial unanswered for dialTimeout times out.
type arpGuest struct {
	mu          sync.Mutex
	start       time.Time
	landAt      time.Duration // the guest takes newIP; never when 0
	kernelEvery time.Duration
	dialTimeout time.Duration
	firstDial   time.Time
	resolvedAt  time.Time
	probes      []time.Duration
}

func (g *arpGuest) answered(now time.Time) bool {
	if !g.resolvedAt.IsZero() {
		return true
	}
	if g.landAt == 0 || now.Sub(g.start) < g.landAt {
		return false
	}
	landed := g.start.Add(g.landAt)
	for _, p := range g.probes {
		if !g.start.Add(p).Before(landed) {
			g.resolvedAt = now
			return true
		}
	}
	// The kernel's requests: at the first dial, then every kernelEvery.
	for k := time.Duration(0); g.firstDial.Add(k).Before(now) || g.firstDial.Add(k).Equal(now); k += g.kernelEvery {
		if !g.firstDial.Add(k).Before(landed) {
			g.resolvedAt = now
			return true
		}
	}
	return false
}

func (g *arpGuest) dial(string) (net.Conn, error) {
	t0 := time.Now()
	g.mu.Lock()
	if g.firstDial.IsZero() {
		g.firstDial = t0
	}
	g.mu.Unlock()
	for {
		now := time.Now()
		g.mu.Lock()
		ok := g.answered(now)
		g.mu.Unlock()
		if ok {
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
		}
		if now.Sub(t0) >= g.dialTimeout {
			return nil, &net.OpError{Op: "dial", Net: "tcp", Err: os.ErrDeadlineExceeded}
		}
		time.Sleep(200 * time.Microsecond)
	}
}

func (g *arpGuest) probe() error {
	g.mu.Lock()
	g.probes = append(g.probes, time.Since(g.start))
	g.mu.Unlock()
	return nil
}

// stubFastVerify points both verifies' probes at g, counts re-sends, and puts
// everything back after the test.
func stubFastVerify(t *testing.T, g *arpGuest, neigh string) (resends *int) {
	t.Helper()
	prevDial, prevNeigh, prevProbe, prevResend := verifyDial, verifyNeigh, verifyARPProbe, verifyResend
	n := 0
	verifyDial = g.dial
	verifyNeigh = func(string) string { return neigh }
	verifyARPProbe = func(string, string) (func() error, func(), error) { return g.probe, func() {}, nil }
	verifyResend = func(string, string, string, bool) { n++ }
	t.Cleanup(func() {
		verifyDial, verifyNeigh, verifyARPProbe, verifyResend = prevDial, prevNeigh, prevProbe, prevResend
	})
	return &n
}

// The fast verify asks for the new address itself while its dial waits, so it
// passes within one probe of the guest taking it. The classic verify, on the same
// model, waits for the kernel's next ARP request: on the hosts every 100 ms
// (bridge_neigh.go), here every 600 ms so the bound below leaves room for a slow
// runner. On main (no fast verify, or one that never probes) this fails: the
// address is seen only at the kernel's 600 ms request.
func TestFastVerifyPassesWithinAProbeOfTheGuestTakingItsAddress(t *testing.T) {
	g := &arpGuest{start: time.Now(), landAt: 30 * time.Millisecond, kernelEvery: 600 * time.Millisecond, dialTimeout: 800 * time.Millisecond}
	stubFastVerify(t, g, "10.42.1.2 dev pt-br0 INCOMPLETE")
	vr, err := verifyGuestOnIPFast("sbx_fast", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second)
	took := time.Since(g.start)
	if err != nil {
		t.Fatalf("fast verify failed: %v", err)
	}
	if vr.how != "dial" || vr.probes == 0 {
		t.Fatalf("passed by %q with %d probes, want an answered dial after probes", vr.how, vr.probes)
	}
	if took >= 400*time.Millisecond {
		t.Fatalf("passed %v after the start for a guest that took its address at 30 ms: it waited for the kernel's ARP, not its own probe", took)
	}
	// The same guest on the classic verify: seen at the kernel's next request.
	g2 := &arpGuest{start: time.Now(), landAt: 30 * time.Millisecond, kernelEvery: 600 * time.Millisecond, dialTimeout: 800 * time.Millisecond}
	stubFastVerify(t, g2, "10.42.1.2 dev pt-br0 INCOMPLETE")
	if err := verifyGuestOnIP("sbx_classic", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second); err != nil {
		t.Fatalf("classic verify failed: %v", err)
	}
	if c := time.Since(g2.start); c < 600*time.Millisecond {
		t.Fatalf("the model is off: the classic verify passed at %v, before the kernel's second request", c)
	}
}

// The probes start after fastVerifyFirstPause and back off to fastVerifyMaxPause,
// never faster, never slower.
func TestFastVerifyProbeCadenceBacksOffToItsCap(t *testing.T) {
	g := &arpGuest{start: time.Now(), landAt: 120 * time.Millisecond, kernelEvery: time.Hour, dialTimeout: time.Second}
	stubFastVerify(t, g, "")
	if _, err := verifyGuestOnIPFast("sbx_fast", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 2*time.Second); err != nil {
		t.Fatal(err)
	}
	g.mu.Lock()
	p := append([]time.Duration(nil), g.probes...)
	g.mu.Unlock()
	if len(p) < 5 {
		t.Fatalf("%d probes in 120 ms, want the 2-4-8-10 ms cadence", len(p))
	}
	if p[0] < fastVerifyFirstPause {
		t.Fatalf("first probe at %v, before fastVerifyFirstPause", p[0])
	}
	var gaps []time.Duration
	for i := 1; i < len(p); i++ {
		if gap := p[i] - p[i-1]; gap < fastVerifyFirstPause/2 {
			t.Fatalf("probe gap %v at %d, under the first pause (%v)", gap, i, p)
		} else {
			gaps = append(gaps, gap)
		}
	}
	sort.Slice(gaps, func(i, j int) bool { return gaps[i] < gaps[j] })
	if med := gaps[len(gaps)/2]; med > 3*fastVerifyMaxPause {
		t.Fatalf("median probe gap %v, want about fastVerifyMaxPause (%v)", med, p)
	}
}

// What the verify protects is kept: a guest that never takes the new address
// fails the restore at the deadline, and reconfigure_net is re-sent no more often
// than every fastVerifyResendGap.
func TestFastVerifyStillFailsAGuestThatNeverTakesItsAddress(t *testing.T) {
	prevGap := fastVerifyResendGap
	fastVerifyResendGap = 40 * time.Millisecond
	t.Cleanup(func() { fastVerifyResendGap = prevGap })
	g := &arpGuest{start: time.Now(), kernelEvery: 100 * time.Millisecond, dialTimeout: 15 * time.Millisecond}
	resends := stubFastVerify(t, g, "10.42.1.2 dev pt-br0 FAILED")
	vr, err := verifyGuestOnIPFast("sbx_fast", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, 300*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "guest never reachable") {
		t.Fatalf("a guest that never took its address passed: %+v %v", vr, err)
	}
	if took := time.Since(g.start); took < 300*time.Millisecond || took > 2*time.Second {
		t.Fatalf("failed after %v, want the 300 ms deadline", took)
	}
	if *resends < 2 || *resends > 300/40+1 {
		t.Fatalf("%d re-sends in 300 ms at a 40 ms gap", *resends)
	}
}

// A timed-out dial with a resolved neighbour still passes (a guest that answers
// ARP on its new address but drops the SYN), as in verifyGuestOnIP.
func TestFastVerifyKeepsTheNeighbourFallback(t *testing.T) {
	g := &arpGuest{start: time.Now(), kernelEvery: time.Hour, dialTimeout: 10 * time.Millisecond}
	stubFastVerify(t, g, "10.42.1.2 dev pt-br0 lladdr 02:42:00:00:01:02 REACHABLE")
	vr, err := verifyGuestOnIPFast("sbx_fast", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, time.Second)
	if err != nil || vr.how != "neigh" {
		t.Fatalf("want a pass by the neighbour entry, got %+v %v", vr, err)
	}
}

// A host whose probe cannot be opened verifies with the kernel's ARP alone.
func TestFastVerifyWithoutAProbeUsesTheKernelsARP(t *testing.T) {
	g := &arpGuest{start: time.Now(), landAt: 10 * time.Millisecond, kernelEvery: 60 * time.Millisecond, dialTimeout: time.Second}
	stubFastVerify(t, g, "")
	verifyARPProbe = func(string, string) (func() error, func(), error) { return nil, nil, errors.New("no CAP_NET_RAW") }
	vr, err := verifyGuestOnIPFast("sbx_fast", "pt-clo-1", "10.42.1.2", "02:42:00:00:01:02", false, time.Second)
	if err != nil || vr.how != "dial" || vr.probes != 0 {
		t.Fatalf("want a pass on the kernel's request with no probes, got %+v %v", vr, err)
	}
	// A missing TAP is an error, not a panic.
	if _, _, err := openARPProbe("pt-no-such-tap", "10.42.1.2"); err == nil {
		t.Fatal("a probe opened on a missing TAP")
	}
}

// The probe is the kernel's own request, byte for byte: broadcast, from the
// bridge's MAC and the host's gateway address, asking for the guest's.
func TestARPRequestFrame(t *testing.T) {
	mac, _ := net.ParseMAC("4a:67:18:3c:08:4c")
	f := arpRequestFrame(mac, net.ParseIP("10.42.0.1"), net.ParseIP("10.42.31.136"))
	want := []byte{
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x4a, 0x67, 0x18, 0x3c, 0x08, 0x4c, 0x08, 0x06, // Ethernet
		0x00, 0x01, 0x08, 0x00, 6, 4, 0x00, 0x01, // Ethernet/IPv4, request
		0x4a, 0x67, 0x18, 0x3c, 0x08, 0x4c, 10, 42, 0, 1, // sender
		0, 0, 0, 0, 0, 0, 10, 42, 31, 136, // target
	}
	if !bytes.Equal(f, want) {
		t.Fatalf("frame\n got %x\nwant %x", f, want)
	}
}

// fakeFIB writes a guest root whose eth0 is up with its link-local address, whose
// FIB (proc/net/fib_trie) holds only the baked address, and with no default route
// on eth0 (proc/net/route): the state between a move's link bounce and its end.
func fakeFIB(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	put := func(rel, s string) {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put("sys/class/net/eth0/operstate", "up\n")
	put("sys/class/net/eth0/carrier", "1\n")
	put("proc/sys/net/ipv6/conf/eth0/disable_ipv6", "0\n")
	put("proc/net/if_inet6", "fe8000000000000000420afffe001f88 02 40 20 80     eth0\n")
	put("proc/net/fib_trie", fibTrie("10.42.214.38"))
	put("proc/net/route", routes(false))
	return root
}

// routes is a /proc/net/route with eth0's connected route and, when def, the
// default route via 10.42.0.1 that a move adds last.
func routes(def bool) string {
	s := "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	if def {
		s += "eth0\t00000000\t01002A0A\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
	}
	return s + "eth0\t00002A0A\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"
}

// swap replaces a fake guest file whole (a rename), so a reader never sees half.
func swap(t *testing.T, root, rel, v string) {
	p := filepath.Join(root, rel)
	if err := os.WriteFile(p+".new", []byte(v), 0o644); err == nil {
		_ = os.Rename(p+".new", p)
	}
}

func fibTrie(local string) string {
	return "Main:\n  +-- 0.0.0.0/0 3 0 5\n     |-- 0.0.0.0\n        /0 universe UNICAST\n" +
		"     +-- 10.42.0.0/16 2 0 2\n        |-- 10.42.0.0\n           /16 link UNICAST\n" +
		"        |-- " + local + "\n           /32 host LOCAL\n" +
		"     |-- 10.42.255.255\n        /32 link BROADCAST\n"
}

func runSettleScript(t *testing.T, root, ip string, path string) (string, time.Duration) {
	t.Helper()
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, sh, "-c", "R="+root+"; "+guestNewIPSettleScript(ip))
	cmd.Env = []string{"PATH=" + path}
	t0 := time.Now()
	b, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("script: %v\n%s", err, b)
	}
	return strings.TrimSpace(string(b)), time.Since(t0)
}

// The early settle waits in the guest until the move is complete (the new address
// local, the default route back on eth0) and only then runs the settle loop, so
// it looks at the link as it is after the move: here the link reads down when the
// move completes and up 100 ms later, and the loop must wait for it. A script that
// settled first and waited for the address after would print 0 settle steps.
func TestGuestNewIPSettleScriptWaitsForTheMoveThenTheLink(t *testing.T) {
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("no sleep")
	}
	root := fakeFIB(t)
	go func() {
		time.Sleep(60 * time.Millisecond)
		swap(t, root, "sys/class/net/eth0/operstate", "down\n")
		swap(t, root, "proc/net/fib_trie", fibTrie("10.42.31.136"))
		time.Sleep(20 * time.Millisecond)
		swap(t, root, "proc/net/route", routes(true))
		time.Sleep(100 * time.Millisecond)
		swap(t, root, "sys/class/net/eth0/operstate", "up\n")
	}()
	out, took := runSettleScript(t, root, "10.42.31.136", filepath.Dir(sleep))
	f := strings.Fields(out)
	if len(f) != 3 || f[0] != "1" || f[1] == "0" || f[2] == "0" || f[2] == "-" {
		t.Fatalf("got %q, want the move seen after some 10 ms steps, then settle steps for the link", out)
	}
	if took < 180*time.Millisecond || took > 5*time.Second {
		t.Fatalf("returned after %v for a link up at 180 ms", took)
	}
}

// The wait ends at its bound with no settle run (the host then settles after the
// verify) for a move that never completes: no address, the address but no default
// route (a fallback still to come), or the address only as a route key, not a
// local /32. A guest without a readable FIB or route table stops at once.
func TestGuestNewIPSettleScriptBoundsAndFallsBack(t *testing.T) {
	root := fakeFIB(t)
	// No sleep on PATH: the bound is 200 steps, not 2 s.
	if out, _ := runSettleScript(t, root, "10.42.31.136", t.TempDir()); out != "0 200 -" {
		t.Fatalf("never added: got %q, want %q", out, "0 200 -")
	}
	swap(t, root, "proc/net/fib_trie", fibTrie("10.42.31.136"))
	if out, _ := runSettleScript(t, root, "10.42.31.136", t.TempDir()); out != "0 200 -" {
		t.Fatalf("address without the default route: got %q, want %q", out, "0 200 -")
	}
	swap(t, root, "proc/net/route", routes(true))
	if out, _ := runSettleScript(t, root, "10.42.0.0", t.TempDir()); out != "0 200 -" {
		t.Fatalf("a route key, not a local address: got %q, want %q", out, "0 200 -")
	}
	if out, _ := runSettleScript(t, root, "10.42.31.136", t.TempDir()); out != "1 0 0" {
		t.Fatalf("the move complete on a settled link: got %q, want %q", out, "1 0 0")
	}
	if err := os.Remove(filepath.Join(root, "proc/net/route")); err != nil {
		t.Fatal(err)
	}
	if out, _ := runSettleScript(t, root, "10.42.31.136", t.TempDir()); out != "0 0 -" {
		t.Fatalf("no route table: got %q, want %q", out, "0 0 -")
	}
	if err := os.Remove(filepath.Join(root, "proc/net/fib_trie")); err != nil {
		t.Fatal(err)
	}
	if out, _ := runSettleScript(t, root, "10.42.31.136", t.TempDir()); out != "0 0 -" {
		t.Fatalf("no FIB: got %q, want %q", out, "0 0 -")
	}
	// Only a dotted quad reaches the script.
	if s := guestNewIPSettleScript("10.42.1.2; reboot"); s != `echo "0 0 -"` {
		t.Fatalf("a bad address reached the script: %s", s)
	}
}

// The restore settles after the verify, as before, unless the early settle saw
// the move complete and reconfigure_net went out once (no verify re-send, no retry
// of the first send).
func TestFinishGuestNetSettleFallsBackUnlessTheEarlySettleSawTheMove(t *testing.T) {
	prevExec, prevAfter := guestNetSettleEarlyExec, netSettleAfterVerify
	t.Cleanup(func() { guestNetSettleEarlyExec, netSettleAfterVerify = prevExec, prevAfter })
	for _, tc := range []struct {
		name     string
		out      string
		err      error
		resends  int
		attempts int
		after    bool
	}{
		{"saw it", "1 7 0\n", nil, 0, 1, false},
		{"saw it, waited for the link", "1 3 2\n", nil, 0, 1, false},
		{"never saw it", "0 200 -\n", nil, 0, 1, true},
		{"no FIB", "0 0 -\n", nil, 0, 1, true},
		{"exec failed", "", errors.New("dial: refused"), 0, 1, true},
		{"garbled", "x\n", nil, 0, 1, true},
		{"the verify re-sent the move", "1 7 0\n", nil, 1, 1, true},
		{"the first send was retried", "1 7 0\n", nil, 0, 2, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guestNetSettleEarlyExec = func(string, string) (string, error) { return tc.out, tc.err }
			after := 0
			netSettleAfterVerify = func(string) { after++ }
			label := finishGuestNetSettle("sbx_x", startGuestNetSettleEarly("sbx_x", "10.42.1.2", tc.attempts), fastVerifyResult{resends: tc.resends})
			if (after == 1) != tc.after || after > 1 {
				t.Fatalf("settles after the verify: %d (label %s), want %v", after, label, tc.after)
			}
			if tc.after != strings.HasPrefix(label, "after") {
				t.Fatalf("label %q", label)
			}
		})
	}
}

// Behind the flag, restoreCloneFrom starts the settle as soon as reconfigure_net
// has replied (before the TAP joins the bridge) and joins it right after the fast
// verify; without it the verify and the settle run as before. On main neither
// call exists.
func TestRestoreCloneStartsTheSettleAtTheReconfigureBehindTheFlag(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	at := func(s string) int {
		i := strings.Index(fn, s)
		if i < 0 {
			t.Fatalf("restoreCloneFrom has no %q", s)
		}
		return i
	}
	reconf, flag := at("tReconf := time.Now()"), at("fastNetMove := restoreNetFastVerify.Load()")
	sends := at("if reconfSends, err = guestSendRetryN(sandboxID, cfg, reconfigureNetBudget); err != nil {")
	start, attach := at("earlySettle = startGuestNetSettleEarly(sandboxID, newIP, reconfSends)"), at("attachTAPBridge(tapName, binds...)")
	if !(sends < reconf && reconf < flag && flag < start && start < attach) {
		t.Fatal("the early settle must start after reconfigure_net replies and before the TAP joins the bridge")
	}
	fast := at("vr, err := verifyGuestOnIPFast(sandboxID, tapName, newIP, newMac, egressRefusesIP6(egress), 8*time.Second)")
	finish := at("finishGuestNetSettle(sandboxID, earlySettle, vr)")
	classic := at("if err := verifyGuestOnIP(sandboxID, newIP, newMac, egressRefusesIP6(egress), 8*time.Second); err != nil {")
	settled := at("tSettled := time.Now()")
	if !(attach < fast && fast < finish && finish < classic && classic < settled) {
		t.Fatal("the fast verify must be joined with its settle, and both paths must end before tSettled")
	}
	if !strings.Contains(fn[fast:finish], "stopVM(sandboxID)") {
		t.Fatal("a fast verify that fails must stop the clone, as the classic one does")
	}
}

// The heartbeat's field sets the flag; a CP that does not send it leaves it.
func TestNoteRestoreNetFastVerify(t *testing.T) {
	t.Cleanup(func() { restoreNetFastVerify.Store(false) })
	on, off := true, false
	noteRestoreNetFastVerify(&on)
	if !restoreNetFastVerify.Load() {
		t.Fatal("true did not turn it on")
	}
	noteRestoreNetFastVerify(nil)
	if !restoreNetFastVerify.Load() {
		t.Fatal("an absent field turned it off")
	}
	noteRestoreNetFastVerify(&off)
	if restoreNetFastVerify.Load() {
		t.Fatal("false did not turn it off")
	}
}

// The probe finds its TAP and the bridge's MAC in sysfs (no link dump), refuses
// what it cannot read, and shares one socket across restores (a closed packet
// socket costs an RCU grace period).
func TestOpenARPProbeReadsSysfsAndSharesOneSocket(t *testing.T) {
	root := t.TempDir()
	prev := sysClassNet
	sysClassNet = root
	t.Cleanup(func() { sysClassNet = prev })
	put := func(rel, v string) {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(v), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := openARPProbe("pt-clo-7", "10.42.1.2"); err == nil {
		t.Fatal("a probe opened for a TAP sysfs does not list")
	}
	put("pt-clo-7/ifindex", "4242\n")
	put(bridgeName+"/address", "not-a-mac\n")
	if _, _, err := openARPProbe("pt-clo-7", "10.42.1.2"); err == nil {
		t.Fatal("a probe opened with an unreadable bridge MAC")
	}
	put(bridgeName+"/address", "4a:67:18:3c:08:4c\n")
	if _, _, err := openARPProbe("pt-clo-7", "not-an-ip"); err == nil {
		t.Fatal("a probe opened for a non-IPv4 address")
	}
	fd1, err1 := arpProbeSocket()
	fd2, _ := arpProbeSocket()
	if err1 != nil {
		t.Skipf("no packet socket here (%v): the rest needs CAP_NET_RAW", err1)
	}
	if fd1 != fd2 {
		t.Fatalf("two probe sockets (%d, %d), want one for the agent's lifetime", fd1, fd2)
	}
	probe, closeFn, err := openARPProbe("pt-clo-7", "10.42.1.2")
	if err != nil {
		t.Fatal(err)
	}
	closeFn()
	if fd, _ := arpProbeSocket(); fd != fd1 {
		t.Fatal("closing a verify's probe replaced the shared socket")
	}
	_ = probe() // ifindex 4242 does not exist here: an error, never a panic
}
