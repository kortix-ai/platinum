package main

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

func setFairEnv(t *testing.T, link, pct, floor, tx, old string) {
	t.Helper()
	t.Setenv(envNetFairLinkMbps, link)
	t.Setenv(envNetFairGuestPct, pct)
	t.Setenv(envNetFairFloorMbps, floor)
	t.Setenv(envNetFairTxMbps, tx)
	t.Setenv(envVMNetMbps, old)
}

// fakeTC records tc batches instead of running them and resets fair state.
func fakeTC(t *testing.T, fail error) *[][]string {
	t.Helper()
	var calls [][]string
	oldRun, oldRunAll, oldActive, oldExists := tcRun, tcRunAll, fairActive.Load(), fairLinkExists
	oldShow, oldList, oldRemove, oldRemoveRx := tcShowErr, fairListLinks, fairRemoveHost, fairRemoveRxRoot
	fairLinkExists = func(string) bool { return true } // the fake TAPs are "live"
	tcRun = func(lines []string) ([]byte, error) {
		calls = append(calls, lines)
		if fail != nil {
			return []byte("tc said no"), fail
		}
		return nil, nil
	}
	tcRunAll = func(lines []string) ([]byte, error) { calls = append(calls, lines); return nil, nil }
	tcShowErr = func(...string) (string, error) { return "", errors.New("no tc in tests") }
	fairListLinks = func() ([]string, error) { return nil, errors.New("no links in tests") }
	fairRemoveHost = func() { t.Error("fairRemoveHost called without a fake") }
	fairRemoveRxRoot = func() {}
	fairMu.Lock()
	oldTaps, oldFloor, oldStartup := fairTaps, fairFloorSet, fairStartupGuests
	fairTaps, fairFloorSet, fairStartupGuests = map[string]uint16{}, 0, 0
	fairMu.Unlock()
	t.Cleanup(func() {
		tcRun, tcRunAll = oldRun, oldRunAll
		tcShowErr, fairListLinks, fairRemoveHost, fairRemoveRxRoot = oldShow, oldList, oldRemove, oldRemoveRx
		fairLinkExists = oldExists
		fairActive.Store(oldActive)
		fairMu.Lock()
		fairTaps, fairFloorSet, fairStartupGuests = oldTaps, oldFloor, oldStartup
		fairMu.Unlock()
	})
	return &calls
}

// Unset is OFF: no config, no tc, and CH's NIC bucket is PT_VM_NET_MBPS as before.
func TestFairShareOffByDefault(t *testing.T) {
	setFairEnv(t, "", "", "", "", "500")
	calls := fakeTC(t, nil)
	fairActive.Store(nil)
	if c := fairShareFromEnv(); c != nil {
		t.Fatalf("unset flag gave %+v, want off", c)
	}
	if got := vmRateLimitsFromEnv().NetMbps; got != 500 {
		t.Errorf("NIC bucket %d, want PT_VM_NET_MBPS 500", got)
	}
	if err := fairShareAttachTap("pt-tap-1", "02:42:00:00:01:02"); err != nil || len(*calls) != 0 {
		t.Errorf("attach while off: err=%v tc=%q, want a no-op", err, *calls)
	}
	fairShareDetachTap("pt-tap-1")
	if len(*calls) != 0 {
		t.Errorf("detach while off ran tc: %q", *calls)
	}
	for _, bad := range []string{"0", "x", "-5"} {
		t.Setenv(envNetFairLinkMbps, bad)
		if c := fairShareFromEnv(); c != nil {
			t.Errorf("%s=%q gave %+v, want off", envNetFairLinkMbps, bad, c)
		}
	}
}

// A guest's TX ceiling never rises above today's per-VM cap, and guests
// together never get more than the budget.
func TestFairShareTxNeverAboveTodaysCap(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		link, pct, floor, tx, old string
		guest, wantTx, wantFloor  uint64
	}{
		{"defaults", "1050", "", "", "", "500", 892, 500, 50},
		{"tx flag above old cap is clamped", "1050", "", "", "900", "500", 892, 500, 50},
		{"tx flag below old cap is kept", "1050", "", "", "300", "500", 892, 300, 50},
		{"no old cap: budget", "1050", "", "", "", "", 892, 892, 50},
		{"old cap above budget: budget", "1000", "50", "", "", "800", 500, 500, 50},
		{"floor above tx is clamped", "1050", "", "700", "", "500", 892, 500, 500},
		{"bad pct falls back to 85", "1000", "99", "", "", "500", 850, 500, 50},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setFairEnv(t, tc.link, tc.pct, tc.floor, tc.tx, tc.old)
			c := fairShareFromEnv()
			if c == nil {
				t.Fatal("off")
			}
			if c.GuestMbps != tc.guest || c.TxMbps != tc.wantTx || c.FloorMbps != tc.wantFloor {
				t.Errorf("got %+v, want guest %d tx %d floor %d", c, tc.guest, tc.wantTx, tc.wantFloor)
			}
		})
	}
}

// Active: CH's bucket is the guest budget (TX held by tc), boots and restores alike.
func TestFairShareRaisesCHBucketOnlyWhenActive(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	fakeTC(t, nil)
	fairActive.Store(nil)
	if got := vmRateLimitsFromEnv().NetMbps; got != 500 {
		t.Fatalf("configured but not installed: bucket %d, want 500", got)
	}
	fairActive.Store(fairShareFromEnv())
	l := vmRateLimitsFromEnv()
	if l.NetMbps != 892 {
		t.Errorf("active: bucket %d, want the 892 guest budget", l.NetMbps)
	}
	if got := chNetSpec("pt-tap-1", "02:42:00:00:01:02", l); !strings.HasSuffix(got, ",bw_size=111500000,bw_refill_time=1000") {
		t.Errorf("--net %q", got)
	}
	c := map[string]any{"net": []any{map[string]any{"tap": "x"}}}
	applyVMRateLimitsToSnapConfig(c, l)
	rl := c["net"].([]any)[0].(map[string]any)["rate_limiter_config"].(map[string]any)
	if rl["bandwidth"].(map[string]any)["size"] != uint64(111500000) {
		t.Errorf("restore limiter %v", rl)
	}
}

func TestFairClassID(t *testing.T) {
	for mac, want := range map[string]uint16{"02:42:00:00:01:01": 0x101, "02:42:00:00:FF:FE": 0xfffe, "02:42:00:00:0a:0b": 0xa0b} {
		if got, err := fairClassID(mac); err != nil || got != want {
			t.Errorf("%s: %x %v, want %x", mac, got, err, want)
		}
	}
	for _, bad := range []string{"", "nope", "02:00:00:00:00:01", "02:42:00:00:00:05", "02:42:01:00:01:01"} {
		if _, err := fairClassID(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestFairShareAttachDetach(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	if err := fairShareAttachTap("pt-tap-9", "02:42:00:00:0A:0B"); err != nil {
		t.Fatal(err)
	}
	got := strings.Join((*calls)[0], "\n")
	for _, want := range []string{
		"class replace dev pt-fair-tx parent 1:1 classid 1:a0b htb rate 50mbit ceil 500mbit",
		"class replace dev pt-br0 parent 2:1 classid 2:a0b htb rate 50mbit ceil 892mbit",
		"filter replace dev pt-br0 parent 2: protocol all pref 10 handle 0xa0b flower dst_mac 02:42:00:00:0a:0b classid 2:a0b",
		"qdisc replace dev pt-tap-9 clsact",
		"filter replace dev pt-tap-9 ingress pref 1 handle 1 matchall action skbedit priority 1:a0b pipe action mirred egress redirect dev pt-fair-tx",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("attach batch lacks %q:\n%s", want, got)
		}
	}
	// A second TAP on the same id (a reused address): the first one's teardown
	// must not take the classes away from it.
	if err := fairShareAttachTap("pt-tap-10", "02:42:00:00:0a:0b"); err != nil {
		t.Fatal(err)
	}
	n := len(*calls)
	fairShareDetachTap("pt-tap-9")
	if len(*calls) != n {
		t.Errorf("detach of a shared id ran %q", (*calls)[n:])
	}
	fairShareDetachTap("pt-tap-10")
	if len(*calls) != n+1 || !strings.Contains(strings.Join((*calls)[n], "\n"), "class del dev pt-fair-tx classid 1:a0b") {
		t.Errorf("last detach: %q", (*calls)[n:])
	}
	fairShareDetachTap("pt-tap-unknown")
	if len(*calls) != n+1 {
		t.Error("detach of an unknown TAP ran tc")
	}
}

// Fail closed: a tc failure or a foreign MAC fails the TAP.
func TestFairShareAttachFailureIsAnError(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	fakeTC(t, errors.New("exit 2"))
	fairActive.Store(fairShareFromEnv())
	if err := fairShareAttachTap("pt-tap-1", "02:42:00:00:01:02"); err == nil || !strings.Contains(err.Error(), "tc said no") {
		t.Errorf("err = %v", err)
	}
	if err := fairShareAttachTap("pt-tap-1", "aa:bb:cc:dd:ee:ff"); err == nil {
		t.Error("foreign MAC accepted")
	}
}

func TestFairHostCmdsKeepExistingRoots(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	c := fairShareFromEnv()
	fresh := strings.Join(fairHostCmds(c, false, false), "\n")
	for _, want := range []string{
		"qdisc replace dev pt-fair-tx root handle 1: htb default 2",
		"qdisc replace dev pt-br0 root handle 2: htb default 2",
		"class replace dev pt-fair-tx parent 1:1 classid 1:2 htb rate 50mbit ceil 50mbit",
		"class replace dev pt-br0 parent 2: classid 2:1 htb rate 892mbit ceil 892mbit",
	} {
		if !strings.Contains(fresh, want) {
			t.Errorf("fresh host batch lacks %q", want)
		}
	}
	again := strings.Join(fairHostCmds(c, true, true), "\n")
	if strings.Contains(again, "root handle") {
		t.Errorf("restart replaced a root (wipes every guest's class):\n%s", again)
	}
	for _, l := range append(fairHostCmds(c, false, false), fairTapCmds(c, "pt-tap-1", "02:42:00:00:01:02", 0x102, c.FloorMbps)...) {
		for _, never := range []string{"tailscale0", " lo ", "enp", "dport 22"} {
			if strings.Contains(l, never) {
				t.Errorf("touches %q: %s", never, l)
			}
		}
	}
}

// The shape step runs after the link exists and before it joins the bridge;
// its failure tears the TAP down like any link failure.
func TestPrepareTapNetworkShapesBeforeJoin(t *testing.T) {
	f := installTapNetFake(t, 2*time.Millisecond)
	if linkErr, policyErr := prepareTapNetwork("sbx_t", "pt-tap-5", "02:42:00:00:01:05", "10.42.1.5", nil, false); linkErr != nil || policyErr != nil {
		t.Fatal(linkErr, policyErr)
	}
	before(t, f, "createLink", "shape")
	before(t, f, "shape", "joinBridge")

	f = installTapNetFake(t, 0)
	f.fail["shape"] = errors.New("boom")
	linkErr, _ := prepareTapNetwork("sbx_t", "pt-tap-6", "02:42:00:00:01:06", "10.42.1.6", &egresspolicy.Wire{}, false)
	if linkErr == nil || f.count("joinBridge") != 0 || f.count("teardown") != 1 {
		t.Errorf("shape failure: linkErr=%v join=%d teardown=%d", linkErr, f.count("joinBridge"), f.count("teardown"))
	}
}

// A detach of an older TAP racing an attach of a new TAP on the same id (its
// address released before the old teardown finished) must never delete the
// classes the new TAP was just given.
func TestFairShareDetachRacingAttachKeepsClasses(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	if err := fairShareAttachTap("pt-tap-old", "02:42:00:00:0a:0b"); err != nil {
		t.Fatal(err)
	}
	inAttach, release := make(chan struct{}), make(chan struct{})
	var untaps int
	var mu sync.Mutex
	tcRun = func(lines []string) ([]byte, error) {
		if strings.Contains(lines[0], "class replace") {
			close(inAttach)
			<-release
		} else if strings.HasPrefix(lines[0], "filter del") {
			mu.Lock()
			untaps++
			mu.Unlock()
		}
		return nil, nil
	}
	tcRunAll = func(lines []string) ([]byte, error) { // detach undoes through here
		if strings.HasPrefix(lines[0], "filter del") {
			mu.Lock()
			untaps++
			mu.Unlock()
		}
		return nil, nil
	}
	attached := make(chan error, 1)
	go func() { attached <- fairShareAttachTap("pt-tap-new", "02:42:00:00:0a:0b") }()
	<-inAttach
	detached := make(chan struct{})
	go func() { fairShareDetachTap("pt-tap-old"); close(detached) }()
	select {
	case <-detached:
		t.Fatal("detach finished while the attach on the same id was mid-batch")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if err := <-attached; err != nil {
		t.Fatal(err)
	}
	<-detached
	mu.Lock()
	defer mu.Unlock()
	if untaps != 0 {
		t.Errorf("detach of the old TAP deleted the classes the new TAP holds (%d untap batches)", untaps)
	}
}

// The split cap's per-direction flags keep fair sharing OFF: both own the TAP's
// ingress matchall at pref 1, which cannot be replaced, so with both on every
// TAP attach (and boot) would fail.
func TestFairShareOffWhenSplitCapFlagsSet(t *testing.T) {
	for _, n := range []string{envSplitRxMbps, envSplitTxMbps} {
		setFairEnv(t, "1050", "", "", "", "500")
		t.Setenv(envSplitRxMbps, "")
		t.Setenv(envSplitTxMbps, "")
		t.Setenv(n, "700")
		if c := fairShareFromEnv(); c != nil {
			t.Errorf("%s set: fair sharing on (%+v), want off", n, c)
		}
	}
	setFairEnv(t, "1050", "", "", "", "500")
	t.Setenv(envSplitRxMbps, " ")
	t.Setenv(envSplitTxMbps, "")
	if fairShareFromEnv() == nil {
		t.Error("blank split flags turned fair sharing off")
	}
}

// A recovered TAP that already redirects keeps its filter (matchall replace is
// EEXIST) and gets its classes and RX filter re-set; a fresh TAP always gets
// the redirect, and a recovered TAP without one gets it too.
func TestFairAttachRecoveredKeepsExistingRedirect(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	old := fairTapRedirects
	t.Cleanup(func() { fairTapRedirects = old })
	has := true
	fairTapRedirects = func(string) bool { return has }

	if err := fairAttach("pt-tap-9", "02:42:00:00:0a:0b", true); err != nil {
		t.Fatal(err)
	}
	got := strings.Join((*calls)[0], "\n")
	if strings.Contains(got, "matchall") || strings.Contains(got, "clsact") {
		t.Errorf("recovered TAP with a redirect got its filter re-added:\n%s", got)
	}
	if !strings.Contains(got, "classid 1:a0b") || !strings.Contains(got, "flower dst_mac 02:42:00:00:0a:0b") {
		t.Errorf("recovered TAP lacks its classes or RX filter:\n%s", got)
	}
	has = false
	if err := fairAttach("pt-tap-9", "02:42:00:00:0a:0b", true); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join((*calls)[1], "\n"), "mirred egress redirect dev pt-fair-tx") {
		t.Error("recovered TAP without a redirect did not get one")
	}
	has = true
	if err := fairShareAttachTap("pt-tap-10", "02:42:00:00:0a:0c"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(strings.Join((*calls)[2], "\n"), "mirred egress redirect dev pt-fair-tx") {
		t.Error("fresh TAP did not get its redirect")
	}
}

// A TAP the orphan reaper deleted (no teardownTAP) does not hold a class id
// forever: the next detach of that id drops it and removes the classes.
func TestFairDetachIgnoresGoneLinks(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	fairLinkExists = func(n string) bool { return n != "pt-tap-gone" } // fakeTC restores it

	for _, tap := range []string{"pt-tap-gone", "pt-tap-live"} {
		if err := fairShareAttachTap(tap, "02:42:00:00:0a:0b"); err != nil {
			t.Fatal(err)
		}
	}
	n := len(*calls)
	fairShareDetachTap("pt-tap-live")
	if len(*calls) != n+1 || !strings.Contains(strings.Join((*calls)[n], "\n"), "class del dev pt-fair-tx classid 1:a0b") {
		t.Errorf("detach next to a gone TAP: %q, want the classes removed", (*calls)[n:])
	}
	fairMu.Lock()
	left := len(fairTaps)
	fairMu.Unlock()
	if left != 0 {
		t.Errorf("%d stale entries left", left)
	}
}
