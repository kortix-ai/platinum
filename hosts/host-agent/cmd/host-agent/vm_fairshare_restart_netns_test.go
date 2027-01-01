package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
)

// An agent restart starts fair sharing from fresh host qdiscs, so the classes,
// fq_codels and filters of guests that went away without a detach the agent
// saw do not pile up for ever (prod pt-us-east-fast-1, 2026-12-20: 5,292 RX and
// 4,786 TX classes for 3 live guests). Real tc, in a private netns:
//
//	sudo PT_FAIR_NETNS_TEST=1 unshare -n -m sh -c \
//	  'mount -t sysfs sysfs /sys && ip link set lo up && ./host-agent.test -test.run TestFairShareNetnsRestartDropsLeaks -test.v'
func TestFairShareNetnsRestartDropsLeaks(t *testing.T) {
	if os.Getenv("PT_FAIR_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_FAIR_NETNS_TEST=1 (see the comment)")
	}
	links, err := fairListLinks()
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range links {
		if l != "lo" {
			t.Fatalf("not a fresh netns (sees %q): refusing", l)
		}
	}
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "link", "set", bridgeName, "up")
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	t.Setenv(envNetFairBatch, "")
	c := fairShareFromEnv()
	if err := fairShareInstallHost(c); err != nil {
		t.Fatal(err)
	}
	fairActive.Store(c)
	t.Cleanup(func() { fairActive.Store(nil) })
	vmsMu.Lock()
	saved := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = saved; vmsMu.Unlock() })

	classes := func(dev string) int { return strings.Count(tcShow("class", "show", "dev", dev), "class htb ") }
	filters := func() int { return strings.Count(tcShow("filter", "show", "dev", bridgeName), "flower chain 0 handle") }

	// Six guests attach; four then go while the agent is down: their links are
	// deleted with no detach it could see, as a guest that dies across a restart.
	type guest struct{ tap, mac string }
	var gs []guest
	for i := 0; i < 6; i++ {
		g := guest{fmt.Sprintf("pt-tap-%d", i), fmt.Sprintf("02:42:00:00:01:%02x", i+10)}
		sh("ip", "tuntap", "add", "dev", g.tap, "mode", "tap")
		sh("ip", "link", "set", g.tap, "up")
		if err := fairShareAttachTap(g.tap, g.mac); err != nil {
			t.Fatalf("attach %s: %v", g.tap, err)
		}
		gs = append(gs, g)
	}
	if rx, tx, f := classes(bridgeName), classes(fairTxDev), filters(); rx != 8 || tx != 8 || f != 6 {
		t.Fatalf("6 guests: %d RX classes, %d TX classes, %d filters; want 8, 8, 6 (root + default + one each)", rx, tx, f)
	}
	for _, g := range gs[2:] {
		sh("ip", "link", "del", g.tap)
	}
	fairMu.Lock()
	fairTaps = map[string]uint16{} // the restart: the agent's memory of them is gone
	fairFloorSet = 0
	fairMu.Unlock()
	// Two recovered guests, and one held after a failed startup probe: still
	// running, not in vms[] (recovery_pending.go).
	vmsMu.Lock()
	for i, g := range gs[:2] {
		vms[fmt.Sprintf("sbx_recovered_%d", i)] = &vmEntry{tapName: g.tap, mac: g.mac}
	}
	vmsMu.Unlock()
	held := guest{"pt-tap-9", "02:42:00:00:01:13"}
	sh("ip", "tuntap", "add", "dev", held.tap, "mode", "tap")
	sh("ip", "link", "set", held.tap, "up")
	if err := fairShareAttachTap(held.tap, held.mac); err != nil {
		t.Fatal(err)
	}
	fairMu.Lock()
	delete(fairTaps, held.tap)
	fairMu.Unlock()
	pendingMu.Lock()
	savedPending := pendingVMs
	pendingVMs = map[string]*pendingVM{"sbx_held": {tap: held.tap, ip: "10.42.1.19", mac: held.mac}}
	pendingMu.Unlock()
	t.Cleanup(func() { pendingMu.Lock(); pendingVMs = savedPending; pendingMu.Unlock() })

	fairShareStartup()

	rx, tx, f := classes(bridgeName), classes(fairTxDev), filters()
	t.Logf("after the restart: %d RX classes, %d TX classes, %d RX filters for 2 recovered + 1 held guests", rx, tx, f)
	if rx != 5 || tx != 5 || f != 3 {
		t.Errorf("after the restart: %d RX classes, %d TX classes, %d filters; want 5, 5, 3 (root + default + 3 live; the 4 gone guests' left behind, or the held one's lost)", rx, tx, f)
	}
	for _, g := range append(gs[:2:2], held) {
		id := fairIDFor(t, g.mac)
		if s := tcShow("class", "show", "dev", bridgeName, "classid", fmt.Sprintf("%d:%x", fairRxMajor, id)); strings.TrimSpace(s) == "" {
			t.Errorf("recovered %s has no RX class", g.tap)
		}
		if s := tcShow("class", "show", "dev", fairTxDev, "classid", fmt.Sprintf("%d:%x", fairTxMajor, id)); strings.TrimSpace(s) == "" {
			t.Errorf("recovered %s has no TX class", g.tap)
		}
		if !fairTapRedirects(g.tap) {
			t.Errorf("recovered %s no longer redirects into the IFB", g.tap)
		}
	}
	if !linkExists(fairTxDev) {
		t.Error("the restart deleted the IFB the recovered guests redirect into")
	}
}

// fairIDFor is the class id fairAttach gives a guest MAC.
func fairIDFor(t *testing.T, mac string) uint16 {
	t.Helper()
	id, err := fairClassID(mac)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// A burst's race, made deterministic: a guest's link is deleted (teardown's
// first step), another attach takes fairMu before that guest's detach and
// prunes its entry, then the detach runs and finds nothing. The guest's class,
// fq_codel and filter must still go (prod: 124 left by one 100-create burst).
func TestFairShareNetnsPruneDeletesGoneGuests(t *testing.T) {
	if os.Getenv("PT_FAIR_NETNS_TEST") != "1" || os.Geteuid() != 0 {
		t.Skip("needs root in a private netns: PT_FAIR_NETNS_TEST=1 (see TestFairShareNetnsRestartDropsLeaks)")
	}
	links, err := fairListLinks()
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range links {
		if l != "lo" {
			t.Fatalf("not a fresh netns (sees %q): refusing", l)
		}
	}
	sh := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	sh("ip", "link", "add", bridgeName, "type", "bridge")
	sh("ip", "link", "set", bridgeName, "up")
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	t.Setenv(envNetFairBatch, "")
	c := fairShareFromEnv()
	if err := fairShareInstallHost(c); err != nil {
		t.Fatal(err)
	}
	fairActive.Store(c)
	t.Cleanup(func() { fairActive.Store(nil) })
	fairMu.Lock()
	fairTaps = map[string]uint16{}
	fairFloorSet = 0
	fairMu.Unlock()

	attach := func(i int) string {
		name := fmt.Sprintf("pt-tap-%d", i)
		sh("ip", "tuntap", "add", "dev", name, "mode", "tap")
		sh("ip", "link", "set", name, "up")
		if err := fairShareAttachTap(name, fmt.Sprintf("02:42:00:00:01:%02x", i+10)); err != nil {
			t.Fatalf("attach %s: %v", name, err)
		}
		return name
	}
	gone := attach(0) // id 0x10a
	attach(1)
	sh("ip", "link", "del", gone) // teardownTAPOrdered's first step
	attach(2)                     // takes fairMu first: prunes the gone guest's entry
	fairShareDetachTap(gone)      // finds nothing in fairTaps
	if s := tcShow("class", "show", "dev", bridgeName, "classid", "2:10a"); strings.TrimSpace(s) != "" {
		t.Errorf("the gone guest's RX class is left: %s", s)
	}
	if s := tcShow("class", "show", "dev", fairTxDev, "classid", "1:10a"); strings.TrimSpace(s) != "" {
		t.Errorf("the gone guest's TX class is left: %s", s)
	}
	if s := tcShow("filter", "show", "dev", bridgeName); strings.Contains(s, "handle 0x10a ") {
		t.Errorf("the gone guest's RX filter is left")
	}
	for _, id := range []string{"10b", "10c"} {
		if s := tcShow("class", "show", "dev", bridgeName, "classid", "2:"+id); strings.TrimSpace(s) == "" {
			t.Errorf("live guest 2:%s lost its RX class", id)
		}
	}
}
