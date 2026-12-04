package main

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Rollback with the flag unset must keep the IFB (and pt-br0's HTB) whenever
// it cannot be sure no link redirects into it: a guest still redirecting would
// have every packet it sends black-holed.
func TestFairOffCleanupKeepsIFBUnlessCertain(t *testing.T) {
	redirect := "filter protocol all pref 1 matchall chain 0 handle 0x1\n  action order 2: mirred (Egress Redirect to device pt-fair-tx) stolen\n"
	type link struct {
		filters string
		err     error
		gone    bool // deleted between the listing and the read
	}
	for _, tc := range []struct {
		name    string
		links   map[string]link
		listErr error
		remove  bool
	}{
		{"no link redirects", map[string]link{"lo": {}, "pt-br0": {}, "pt-tap-1": {}, "pt-fair-tx": {}}, nil, true},
		{"a pt-tap redirects", map[string]link{"lo": {}, "pt-tap-1": {filters: redirect}}, nil, false},
		{"a clone TAP redirects", map[string]link{"lo": {}, "pt-clo-7": {filters: redirect}}, nil, false},
		{"a fork TAP redirects", map[string]link{"lo": {}, "pt-fork-3": {filters: redirect}}, nil, false},
		{"a TAP kind added later redirects", map[string]link{"lo": {}, "pt-vm-9": {filters: redirect}}, nil, false},
		{"links cannot be listed", nil, errors.New("EIO"), false},
		{"empty link list", map[string]link{}, nil, false},
		{"a TAP's filters cannot be read", map[string]link{"lo": {}, "pt-tap-1": {err: errors.New("exit status 2")}}, nil, false},
		{"a link whose read failed because it is gone", map[string]link{"lo": {}, "pt-tap-1": {err: errors.New("Cannot find device"), gone: true}}, nil, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeTC(t, nil)
			removed := false
			fairRemoveHost = func() { removed = true }
			fairListLinks = func() ([]string, error) {
				if tc.listErr != nil {
					return nil, tc.listErr
				}
				var ns []string
				for n := range tc.links {
					ns = append(ns, n)
				}
				return ns, nil
			}
			fairLinkExists = func(n string) bool {
				if n == fairTxDev {
					return true
				}
				l, ok := tc.links[n]
				return ok && !l.gone
			}
			tcShowErr = func(args ...string) (string, error) {
				// filter show dev <n> ingress
				if len(args) == 5 && args[0] == "filter" && args[2] == "dev" {
					l := tc.links[args[3]]
					return l.filters, l.err
				}
				return "", nil
			}
			fairShareOffCleanup()
			if removed != tc.remove {
				t.Errorf("removed the IFB = %v, want %v", removed, tc.remove)
			}
		})
	}
}

// Rollback with guests still live: pt-br0's RX root goes at once (it drops
// nothing, and kept it would hold every guest booted after the rollback in
// its one default class), the IFB stays while a TAP redirects into it, and it
// goes once the last such TAP is torn down, without an agent restart.
func TestFairOffRollbackDropsRxRootAndRetriesIFB(t *testing.T) {
	redirect := "filter protocol all pref 1 matchall chain 0 handle 0x1\n  action order 2: mirred (Egress Redirect to device pt-fair-tx) stolen\n"
	setFairEnv(t, "", "", "", "", "500")
	fakeTC(t, nil)
	fairActive.Store(nil)
	var mu sync.Mutex
	links := map[string]string{"lo": "", "pt-br0": "", "pt-fair-tx": "", "pt-tap-1": redirect}
	rxRemoved, ifbRemoved := 0, make(chan struct{}, 1)
	fairRemoveRxRoot = func() { mu.Lock(); rxRemoved++; mu.Unlock() }
	fairRemoveHost = func() {
		mu.Lock()
		delete(links, fairTxDev)
		mu.Unlock()
		ifbRemoved <- struct{}{}
	}
	fairListLinks = func() ([]string, error) {
		mu.Lock()
		defer mu.Unlock()
		var ns []string
		for n := range links {
			ns = append(ns, n)
		}
		return ns, nil
	}
	fairLinkExists = func(n string) bool { mu.Lock(); defer mu.Unlock(); _, ok := links[n]; return ok }
	tcShowErr = func(args ...string) (string, error) {
		mu.Lock()
		defer mu.Unlock()
		if len(args) == 5 && args[0] == "filter" && args[2] == "dev" {
			return links[args[3]], nil
		}
		return "", nil
	}
	oldEvery := fairOffRetryEvery
	fairOffRetryEvery = time.Hour // only a teardown can wake it here
	t.Cleanup(func() { fairOffRetryEvery = oldEvery; fairOffPending.Store(false) })

	fairShareStartup()
	mu.Lock()
	rx := rxRemoved
	mu.Unlock()
	if rx == 0 {
		t.Error("rollback kept pt-br0's RX root while a guest still redirects")
	}
	select {
	case <-ifbRemoved:
		t.Fatal("rollback removed the IFB while pt-tap-1 redirects into it")
	case <-time.After(100 * time.Millisecond):
	}
	if !fairOffPending.Load() {
		t.Fatal("IFB kept but no retry pending")
	}
	// The guest goes: its TAP is deleted, then torn down.
	mu.Lock()
	delete(links, "pt-tap-1")
	mu.Unlock()
	fairShareDetachTap("pt-tap-1")
	select {
	case <-ifbRemoved:
	case <-time.After(5 * time.Second):
		t.Fatal("the IFB stayed after the last redirecting TAP was torn down")
	}
	for i := 0; i < 50 && fairOffPending.Load(); i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if fairOffPending.Load() {
		t.Error("retry still pending after the IFB was removed")
	}
}

// A partial attach (tc -batch stops at the first failing line) must not leave
// the guest's classes or RX filter behind, and must not touch a class id that
// another live TAP holds.
func TestFairAttachFailureUndoesWhatApplied(t *testing.T) {
	setFairEnv(t, "1050", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	k := newFakeKernel()
	k.apply(fairHostCmds(fairActive.Load(), false, false))
	tcRun = func(lines []string) ([]byte, error) {
		*calls = append(*calls, lines)
		// The kernel applies everything up to the TAP's redirect, which fails.
		for _, l := range lines {
			if strings.Contains(l, "matchall") {
				return []byte("RTNETLINK answers: File exists"), errors.New("exit status 1")
			}
			k.apply([]string{l})
		}
		return nil, nil
	}
	tcRunAll = func(lines []string) ([]byte, error) {
		*calls = append(*calls, lines)
		k.applyAll(lines)
		return nil, nil
	}

	if err := fairShareAttachTap("pt-tap-1", "02:42:00:00:0a:0b"); err == nil {
		t.Fatal("attach with a failing redirect succeeded")
	}
	if left := k.leftovers(0xa0b); len(left) > 0 {
		t.Errorf("partial attach left %v behind", left)
	}
	fairMu.Lock()
	_, tracked := fairTaps["pt-tap-1"]
	fairMu.Unlock()
	if tracked {
		t.Error("the failed TAP is tracked")
	}

	// A live TAP already holds 0xa0c: a failed attach of another TAP on that id
	// must leave its classes alone.
	tcRun = func(lines []string) ([]byte, error) { k.apply(lines); return nil, nil }
	if err := fairShareAttachTap("pt-tap-live", "02:42:00:00:0a:0c"); err != nil {
		t.Fatal(err)
	}
	tcRun = func(lines []string) ([]byte, error) { return []byte("no"), errors.New("exit status 1") }
	if err := fairShareAttachTap("pt-tap-new", "02:42:00:00:0a:0c"); err == nil {
		t.Fatal("attach succeeded")
	}
	if len(k.leftovers(0xa0c)) != 3 {
		t.Errorf("a failed attach on a held id removed the live TAP's classes: %v", k.leftovers(0xa0c))
	}
}

// Admission: the floors of every guest plus the default class never add up
// past the guest budget (18 x 50 > 850 is the review's case), in either
// direction, while guests come and go; past the point where a guest would get
// less than 1 Mb/s, the attach is refused.
func TestFairFloorsNeverExceedGuestBudget(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500") // guest budget 850, floor 50
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	c := fairShareFromEnv()
	if c.GuestMbps != 850 || c.FloorMbps != 50 {
		t.Fatalf("cfg %+v", c)
	}
	fairActive.Store(c)
	k := newFakeKernel()
	k.apply(fairHostCmds(c, false, false))
	tcRun = func(lines []string) ([]byte, error) { *calls = append(*calls, lines); k.apply(lines); return nil, nil }
	tcRunAll = func(lines []string) ([]byte, error) {
		*calls = append(*calls, lines)
		k.applyAll(lines)
		return nil, nil
	}

	check := func(when string) {
		t.Helper()
		for _, dev := range []string{fairTxDev, bridgeName} {
			if sum := k.floorSum(dev); sum > c.GuestMbps {
				t.Fatalf("%s: %s floors add up to %d Mb/s, over the %d Mb/s budget", when, dev, sum, c.GuestMbps)
			}
		}
	}
	var taps []string
	for i := 0; i < 18; i++ {
		tap := fmt.Sprintf("pt-tap-%d", i)
		if err := fairShareAttachTap(tap, fmt.Sprintf("02:42:00:00:01:%02x", i+10)); err != nil {
			t.Fatalf("guest %d: %v", i, err)
		}
		taps = append(taps, tap)
		check(fmt.Sprintf("after %d attaches", i+1))
	}
	// 18 guests + the default class: 850/19 = 44 each.
	if got := k.rate(fairTxDev, "1:10a"); got != 44 {
		t.Errorf("guest floor with 18 guests: %d, want 44", got)
	}
	for i, tap := range taps {
		fairShareDetachTap(tap)
		check(fmt.Sprintf("after %d detaches", i+1))
	}
	// Floors rise back once there is room: one guest gets the configured 50.
	if err := fairShareAttachTap("pt-tap-x", "02:42:00:00:02:01"); err != nil {
		t.Fatal(err)
	}
	if got := k.rate(bridgeName, "2:201"); got != 50 {
		t.Errorf("guest floor alone: %d, want 50", got)
	}
}

// A guest that would get less than 1 Mb/s is refused, before any tc runs.
func TestFairAttachRefusedPastOneMbit(t *testing.T) {
	setFairEnv(t, "10", "50", "", "", "") // budget 5, floor 5
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	for i := 0; i < 4; i++ { // 4 guests + default = 5 x 1 Mb/s
		if err := fairShareAttachTap(fmt.Sprintf("pt-tap-%d", i), fmt.Sprintf("02:42:00:00:01:%02x", i+10)); err != nil {
			t.Fatalf("guest %d: %v", i, err)
		}
	}
	n := len(*calls)
	err := fairShareAttachTap("pt-tap-4", "02:42:00:00:01:20")
	if err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("5th guest on a 5 Mb/s budget: err = %v, want refused", err)
	}
	if len(*calls) != n {
		t.Errorf("a refused attach ran tc: %q", (*calls)[n:])
	}
}

// At an agent start the floors are sized for every recovered guest from the
// first attach, so they never add up past the budget part way through.
func TestFairStartupSizesFloorsForAllRecovered(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500") // budget 850, floor 50
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	calls := fakeTC(t, nil)
	fairActive.Store(fairShareFromEnv())
	fairMu.Lock()
	fairStartupGuests = 18
	fairMu.Unlock()
	old := fairTapRedirects
	t.Cleanup(func() { fairTapRedirects = old })
	fairTapRedirects = func(string) bool { return true }
	if err := fairAttach("pt-tap-1", "02:42:00:00:01:0a", true); err != nil {
		t.Fatal(err)
	}
	got := strings.Join((*calls)[0], "\n")
	if !strings.Contains(got, "classid 1:10a htb rate 44mbit ceil 500mbit") || !strings.Contains(got, "classid 1:2 htb rate 44mbit") {
		t.Errorf("first of 18 recovered guests not sized for 18 (850/19 = 44):\n%s", got)
	}
}

// fakeKernel keeps the HTB classes and flower filters a tc batch leaves.
type fakeKernel struct {
	classes map[string]map[string]uint64 // dev -> classid -> rate Mb/s
	parent  map[string]map[string]string // dev -> classid -> parent
	filters map[string]bool              // "dev handle"
}

func newFakeKernel() *fakeKernel {
	return &fakeKernel{classes: map[string]map[string]uint64{}, parent: map[string]map[string]string{}, filters: map[string]bool{}}
}

var (
	reClass  = regexp.MustCompile(`^class replace dev (\S+) parent (\S+) classid (\S+) htb rate (\d+)mbit`)
	reClsDel = regexp.MustCompile(`^class del dev (\S+) classid (\S+)`)
	reFltAdd = regexp.MustCompile(`^filter replace dev (pt-br0) .* handle (0x[0-9a-f]+) flower`)
	reFltDel = regexp.MustCompile(`^filter del dev (pt-br0) .* handle (0x[0-9a-f]+) flower`)
)

// apply runs lines like tc -batch: it stops at the first that fails.
func (k *fakeKernel) apply(lines []string) bool {
	for _, l := range lines {
		if !k.one(l) {
			return false
		}
	}
	return true
}

// applyAll runs lines like tc -force -batch: every one is tried.
func (k *fakeKernel) applyAll(lines []string) {
	for _, l := range lines {
		k.one(l)
	}
}

func (k *fakeKernel) one(l string) bool {
	if m := reClass.FindStringSubmatch(l); m != nil {
		if k.classes[m[1]] == nil {
			k.classes[m[1]], k.parent[m[1]] = map[string]uint64{}, map[string]string{}
		}
		r, _ := strconv.ParseUint(m[4], 10, 64)
		k.classes[m[1]][m[3]], k.parent[m[1]][m[3]] = r, m[2]
	} else if m := reClsDel.FindStringSubmatch(l); m != nil {
		if _, ok := k.classes[m[1]][m[2]]; !ok {
			return false
		}
		delete(k.classes[m[1]], m[2])
	} else if m := reFltAdd.FindStringSubmatch(l); m != nil {
		k.filters[m[1]+" "+m[2]] = true
	} else if m := reFltDel.FindStringSubmatch(l); m != nil {
		if !k.filters[m[1]+" "+m[2]] {
			return false
		}
		delete(k.filters, m[1]+" "+m[2])
	}
	return true
}

func (k *fakeKernel) rate(dev, id string) uint64 { return k.classes[dev][id] }

// floorSum is the sum of the rates of every class under the guests' class.
func (k *fakeKernel) floorSum(dev string) uint64 {
	var s uint64
	for id, p := range k.parent[dev] {
		if _, live := k.classes[dev][id]; live && strings.HasSuffix(p, ":1") {
			s += k.classes[dev][id]
		}
	}
	return s
}

// leftovers lists what exists for class id: both classes and the RX filter.
func (k *fakeKernel) leftovers(id uint16) []string {
	var out []string
	if _, ok := k.classes[fairTxDev][fmt.Sprintf("1:%x", id)]; ok {
		out = append(out, "tx class")
	}
	if _, ok := k.classes[bridgeName][fmt.Sprintf("2:%x", id)]; ok {
		out = append(out, "rx class")
	}
	if k.filters[fmt.Sprintf("%s 0x%x", bridgeName, id)] {
		out = append(out, "rx filter")
	}
	return out
}
