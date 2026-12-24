package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/rcrelay"
	"github.com/mdlayher/netlink"
	"golang.org/x/sys/unix"
)

func withAttachFast(t *testing.T, on bool) {
	t.Helper()
	old := restoreAttachFast.Load()
	restoreAttachFast.Store(on)
	t.Cleanup(func() { restoreAttachFast.Store(old) })
}

func TestNoteRestoreAttachFastFollowsTheHeartbeat(t *testing.T) {
	withAttachFast(t, false)
	on, off := true, false
	noteRestoreAttachFast(&on)
	if !restoreAttachFast.Load() {
		t.Fatal("true did not turn it on")
	}
	noteRestoreAttachFast(nil) // a CP that predates the field: unchanged
	if !restoreAttachFast.Load() {
		t.Fatal("an absent field turned it off")
	}
	noteRestoreAttachFast(&off)
	if restoreAttachFast.Load() {
		t.Fatal("false did not turn it off")
	}
}

func TestJoinBridgeFollowsTheFlagAndFallsBackToIP(t *testing.T) {
	var calls []string
	nativeErr := error(nil)
	oldIP, oldNative := bridgeJoinIP, bridgeJoinNative
	bridgeJoinIP = func(tap, br string) error { calls = append(calls, "ip "+tap+" "+br); return nil }
	bridgeJoinNative = func(tap, br string) error { calls = append(calls, "native "+tap+" "+br); return nativeErr }
	t.Cleanup(func() { bridgeJoinIP, bridgeJoinNative = oldIP, oldNative })

	withAttachFast(t, false)
	if how, err := joinBridge("pt-clo-1"); how != "ip" || err != nil {
		t.Fatalf("off: %s %v", how, err)
	}
	restoreAttachFast.Store(true)
	if how, err := joinBridge("pt-clo-2"); how != "native" || err != nil {
		t.Fatalf("on: %s %v", how, err)
	}
	nativeErr = errors.New("EOPNOTSUPP")
	if how, err := joinBridge("pt-clo-3"); how != "ip" || err != nil {
		t.Fatalf("on, native failing: %s %v", how, err)
	}
	want := []string{"ip pt-clo-1 pt-br0", "native pt-clo-2 pt-br0", "native pt-clo-3 pt-br0", "ip pt-clo-3 pt-br0"}
	if fmt.Sprint(calls) != fmt.Sprint(want) {
		t.Fatalf("calls %v, want %v", calls, want)
	}
}

// The request is what `ip link set dev <tap> master <bridge>` asks the kernel: RTM_NEWLINK for the link named
// by IFLA_IFNAME (ifi_index 0), IFLA_MASTER the bridge's index, acknowledged.
func TestBridgeJoinRequestIsIpLinkSetMaster(t *testing.T) {
	msg, err := bridgeJoinRequest("pt-clo-77", 42)
	if err != nil {
		t.Fatal(err)
	}
	if msg.Header.Type != unix.RTM_NEWLINK || msg.Header.Flags != netlink.Request|netlink.Acknowledge {
		t.Fatalf("header %+v", msg.Header)
	}
	if len(msg.Data) < unix.SizeofIfInfomsg {
		t.Fatalf("data %d bytes", len(msg.Data))
	}
	for i, b := range msg.Data[:unix.SizeofIfInfomsg] {
		if b != 0 {
			t.Fatalf("ifinfomsg byte %d = %d: family, index and flags must be 0", i, b)
		}
	}
	ad, err := netlink.NewAttributeDecoder(msg.Data[unix.SizeofIfInfomsg:])
	if err != nil {
		t.Fatal(err)
	}
	got := map[uint16]string{}
	for ad.Next() {
		switch ad.Type() {
		case unix.IFLA_IFNAME:
			got[ad.Type()] = ad.String()
		case unix.IFLA_MASTER:
			got[ad.Type()] = fmt.Sprint(ad.Uint32())
		default:
			t.Fatalf("unexpected attribute %d", ad.Type())
		}
	}
	if err := ad.Err(); err != nil {
		t.Fatal(err)
	}
	if got[unix.IFLA_IFNAME] != "pt-clo-77" || got[unix.IFLA_MASTER] != "42" {
		t.Fatalf("attributes %v", got)
	}
}

// In a network namespace of its own (as root, or re-run under `unshare -rn` in a user namespace): the native join
// makes a link a port of the bridge, as `ip` does; a join of a missing link fails and forgets the cached index; and
// after the bridge is deleted and recreated (a new index, which the stale one answers with EINVAL), the first join
// fails and forgets it, and the next one looks it up again and succeeds. Dummy links, so no /dev/net/tun is needed.
func TestBridgeJoinNetlinkJoinsInANetns(t *testing.T) {
	if _, err := exec.LookPath("ip"); err != nil {
		t.Skip("no ip binary")
	}
	if os.Geteuid() != 0 {
		if os.Getenv("PT_TEST_IN_USERNS") == "1" {
			t.Skip("not root even in the user namespace")
		}
		cmd := exec.Command("unshare", "-rn", os.Args[0], "-test.run", "^TestBridgeJoinNetlinkJoinsInANetns$", "-test.v")
		cmd.Env = append(os.Environ(), "PT_TEST_IN_USERNS=1")
		out, err := cmd.CombinedOutput()
		if err != nil && !strings.Contains(string(out), "--- FAIL") {
			t.Skipf("no user namespace here (%v): %s", err, strings.TrimSpace(string(out)))
		}
		if err != nil || !strings.Contains(string(out), "--- PASS: TestBridgeJoinNetlinkJoinsInANetns") {
			t.Fatalf("in a user namespace: %v\n%s", err, out)
		}
		return
	}
	done := make(chan error, 1)
	go func() {
		// This thread moves to a new network namespace and is never unlocked: it is discarded on return.
		runtime.LockOSThread()
		if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
			done <- fmt.Errorf("unshare: %w", err)
			return
		}
		forgetBridgeIfindex()
		defer forgetBridgeIfindex()
		run := func(args ...string) error {
			if out, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
				return fmt.Errorf("ip %v: %v %s", args, err, out)
			}
			return nil
		}
		master := func(link string) string {
			out, _ := exec.Command("ip", "-o", "link", "show", "dev", link).CombinedOutput()
			return string(out)
		}
		cached := func() int {
			bridgeIndex.Lock()
			defer bridgeIndex.Unlock()
			return bridgeIndex.idx
		}
		indexOf := func(name string) int {
			ifc, err := net.InterfaceByName(name)
			if err != nil {
				return -1
			}
			return ifc.Index
		}
		for _, a := range [][]string{{"link", "add", "ptjt-br0", "type", "bridge"}, {"link", "add", "ptjt-t1", "type", "dummy"},
			{"link", "add", "ptjt-t2", "type", "dummy"}} {
			if err := run(a...); err != nil {
				done <- err
				return
			}
		}
		if err := bridgeJoinNetlink("ptjt-t1", "ptjt-br0"); err != nil {
			done <- fmt.Errorf("native join: %w", err)
			return
		}
		if !strings.Contains(master("ptjt-t1"), "master ptjt-br0") || cached() != indexOf("ptjt-br0") {
			done <- fmt.Errorf("after the native join: %q, cached index %d", master("ptjt-t1"), cached())
			return
		}
		if err := bridgeJoinNetlink("ptjt-missing", "ptjt-br0"); err == nil || cached() != 0 {
			done <- fmt.Errorf("a join of a missing link: err %v, cached index %d (want an error and 0)", err, cached())
			return
		}
		// The cache holds the bridge's index again; then the bridge is recreated under a new index.
		if err := bridgeJoinNetlink("ptjt-t1", "ptjt-br0"); err != nil || cached() == 0 {
			done <- fmt.Errorf("rejoin: %v, cached %d", err, cached())
			return
		}
		old := cached()
		if err := run("link", "del", "ptjt-br0"); err != nil {
			done <- err
			return
		}
		if err := run("link", "add", "ptjt-br0", "type", "bridge"); err != nil {
			done <- err
			return
		}
		if indexOf("ptjt-br0") == old {
			done <- fmt.Errorf("the recreated bridge kept index %d", old)
			return
		}
		if err := bridgeJoinNetlink("ptjt-t2", "ptjt-br0"); err == nil || cached() != 0 {
			done <- fmt.Errorf("a join with the stale index %d: err %v, cached %d (want an error and 0)", old, err, cached())
			return
		}
		if err := bridgeJoinNetlink("ptjt-t2", "ptjt-br0"); err != nil {
			done <- fmt.Errorf("the join after the stale one: %w", err)
			return
		}
		if !strings.Contains(master("ptjt-t2"), "master ptjt-br0") || cached() != indexOf("ptjt-br0") {
			done <- fmt.Errorf("after the bridge was recreated: %q, cached %d, bridge %d", master("ptjt-t2"), cached(), indexOf("ptjt-br0"))
			return
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("timed out")
	}
}

// The relay's firewall check with the flag answers what it answers without it, for an open, a closed and an
// unreadable ruleset; a burst of 64 concurrent checks compiles the ruleset once, and a refresh compiles it again.
func TestRelayFirewallCompiledAnswersLikeTheOneCallCheck(t *testing.T) {
	t.Setenv("PT_RUNNER_CACHE_PORT", "")
	var compiles atomic.Int32
	oldList, oldCompile := rcRelayListRuleset, rcFwCompile
	ruleset, listErr := fwOpen, error(nil)
	rcRelayListRuleset = func() ([]byte, error) { return []byte(ruleset), listErr }
	rcFwCompile = func(raw []byte) (*rcrelay.Policy, error) { compiles.Add(1); return rcrelay.Compile(raw) }
	reset := func() {
		rcFwMu.Lock()
		rcFwRaw, rcFwErr, rcFwAt, rcFwLogged = nil, nil, time.Time{}, ""
		rcFwPol, rcFwPolErr, rcFwPolGen = nil, nil, 0
		rcFwMu.Unlock()
	}
	t.Cleanup(func() { rcRelayListRuleset, rcFwCompile = oldList, oldCompile; reset() })
	withAttachFast(t, false)

	for _, c := range []struct {
		name string
		rs   string
		err  error
		want bool
	}{{"open", fwOpen, nil, true}, {"closed", fwClosed, nil, false}, {"unreadable", "", errors.New("nft: permission denied"), false}, {"garbage", "{", nil, false}} {
		ruleset, listErr = c.rs, c.err
		reset()
		rcRelayRefreshFirewall()
		restoreAttachFast.Store(false)
		legacy := rcRelayFirewallAdmits("10.42.7.9")
		restoreAttachFast.Store(true)
		compiled := rcRelayFirewallAdmits("10.42.7.9")
		if legacy != c.want || compiled != c.want {
			t.Fatalf("%s: legacy %v, compiled %v, want %v", c.name, legacy, compiled, c.want)
		}
	}

	ruleset, listErr = fwOpen, nil
	reset()
	rcRelayRefreshFirewall()
	compiles.Store(0)
	var wg sync.WaitGroup
	var denied atomic.Int32
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if !rcRelayFirewallAdmits(fmt.Sprintf("10.42.%d.%d", 1+i/200, 2+i%200)) {
				denied.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if n := compiles.Load(); n != 1 || denied.Load() != 0 {
		t.Fatalf("64 concurrent checks: %d compiles (want 1), %d denied (want 0)", n, denied.Load())
	}
	// Two refreshes in a row (the same clock tick, as like as not): the second's ruleset is the one served.
	ruleset = fwOpen
	rcRelayRefreshFirewall()
	ruleset = fwClosed
	rcRelayRefreshFirewall()
	if rcRelayFirewallAdmits("10.42.7.9") || compiles.Load() != 2 {
		t.Fatalf("after two refreshes, the second to a closed ruleset: admitted, or %d compiles (want 2)", compiles.Load())
	}
}

// The attach-steps line the live check reads (verify/giga checks_restore_attach.py ATTACH_LINE).
var attachStepsLine = regexp.MustCompile(`\[perf\] (sbx_\S+) attach-steps egress=(\d+)ms meter=(\d+)ms relay=(\d+)ms l2=(\d+)ms join=(\d+)ms\((native|ip)\) fast=(true|false)`)

func TestAttachStepsLine(t *testing.T) {
	withAttachFast(t, true)
	a := attachSteps{egress: 0, meter: 3 * time.Millisecond, relay: 12 * time.Millisecond, l2: 1500 * time.Microsecond, join: 40 * time.Millisecond, how: "native"}
	line := a.line("sbx_01ABC")
	m := attachStepsLine.FindStringSubmatch(line)
	if m == nil {
		t.Fatalf("%q does not parse", line)
	}
	if strings.Join(m[1:], " ") != "sbx_01ABC 0 3 12 1 40 native true" {
		t.Fatalf("%q parsed as %v", line, m[1:])
	}
}
