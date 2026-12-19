package main

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// batchKernel is fakeKernel plus the TAP ingress redirect, which (like the real
// kernel) refuses a second matchall on a TAP: that is the EEXIST a fallback
// attach must not run into after a batch already added the redirect. Every
// line is checked against the guest budget as it is applied.
type batchKernel struct {
	*fakeKernel
	t        *testing.T
	budget   uint64
	redirect map[string]bool
	failTap  string // a line naming this TAP's ingress fails
	mu       sync.Mutex
	calls    [][]string
}

var reRedirect = regexp.MustCompile(`^filter replace dev (\S+) ingress pref 1 handle 1 matchall`)

func newBatchKernel(t *testing.T, c *fairShareCfg) *batchKernel {
	t.Setenv(envNetFairBatch, "1")
	k := &batchKernel{fakeKernel: newFakeKernel(), t: t, budget: c.GuestMbps, redirect: map[string]bool{}}
	k.fakeKernel.apply(fairHostCmds(c, false, false))
	fakeTC(t, nil)
	fairActive.Store(c)
	tcRun = func(lines []string) ([]byte, error) { return k.run(lines, false) }
	tcRunAll = func(lines []string) ([]byte, error) { return k.run(lines, true) }
	old := fairTapRedirects
	fairTapRedirects = func(tap string) bool { k.mu.Lock(); defer k.mu.Unlock(); return k.redirect[tap] }
	t.Cleanup(func() { fairTapRedirects = old })
	return k
}

func (k *batchKernel) run(lines []string, force bool) ([]byte, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.calls = append(k.calls, lines)
	var failed error
	for _, l := range lines {
		ok := true
		if m := reRedirect.FindStringSubmatch(l); m != nil {
			if k.failTap != "" && m[1] == k.failTap {
				ok = false
			} else if k.redirect[m[1]] {
				ok = false // EEXIST
			} else {
				k.redirect[m[1]] = true
			}
		} else {
			ok = k.one(l)
		}
		for _, dev := range []string{fairTxDev, bridgeName} {
			if sum := k.floorSum(dev); sum > k.budget {
				k.t.Errorf("after %q: %s floors add up to %d Mb/s, over the %d Mb/s budget", l, dev, sum, k.budget)
			}
		}
		if !ok {
			failed = errors.New("exit status 2")
			if !force {
				return []byte("RTNETLINK answers: File exists"), failed
			}
		}
	}
	if failed != nil {
		return []byte("some lines failed"), failed
	}
	return nil, nil
}

func (k *batchKernel) nCalls() int { k.mu.Lock(); defer k.mu.Unlock(); return len(k.calls) }

// burst holds the first attach inside tc, queues the rest behind it, then lets
// all of them go. It returns each attach's error by TAP and the order the rest
// queued in (the order their goroutines got there, which no test can pick).
func burst(t *testing.T, k *batchKernel, first string, rest []string) (map[string]error, []string) {
	t.Helper()
	inTC, release := make(chan struct{}), make(chan struct{})
	run := tcRun
	var once sync.Once
	tcRun = func(lines []string) ([]byte, error) {
		held := false
		once.Do(func() { held = true })
		if held {
			close(inTC)
			<-release
		}
		return run(lines)
	}
	t.Cleanup(func() { tcRun = run })
	errs := map[string]error{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	attach := func(tap string) {
		defer wg.Done()
		err := fairShareAttachTap(tap, macOf(tap))
		mu.Lock()
		errs[tap] = err
		mu.Unlock()
	}
	wg.Add(1)
	go attach(first)
	<-inTC
	wg.Add(len(rest))
	for _, tap := range rest {
		go attach(tap)
	}
	deadline := time.Now().Add(5 * time.Second)
	var order []string
	for {
		fairQueueMu.Lock()
		n := len(fairQueue)
		if n == len(rest) {
			for _, r := range fairQueue {
				order = append(order, r.tap)
			}
		}
		fairQueueMu.Unlock()
		if n == len(rest) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of %d attaches queued", n, len(rest))
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	wg.Wait()
	return errs, order
}

var tapNum = regexp.MustCompile(`(\d+)$`)

// macOf gives pt-tap-<i> a MAC whose low 16 bits are unique per i.
func macOf(tap string) string {
	var i int
	fmt.Sscanf(tapNum.FindString(tap), "%d", &i)
	return fmt.Sprintf("02:42:00:00:%02x:%02x", 1+i/200, 10+i%200)
}

func taps(from, to int) []string {
	var out []string
	for i := from; i < to; i++ {
		out = append(out, fmt.Sprintf("pt-tap-%d", i))
	}
	return out
}

// Attaches that queue behind one in tc go to tc together: two tc runs for 31
// attaches, every guest classed, filtered and redirected, all at the floor 31
// guests get, and the floors never over the budget between two lines.
func TestFairAttachBurstIsOneBatch(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500") // budget 850, floor 50
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	k := newBatchKernel(t, c)
	rest := taps(1, 31)
	errs, _ := burst(t, k, "pt-tap-0", rest)
	for tap, err := range errs {
		if err != nil {
			t.Errorf("%s: %v", tap, err)
		}
	}
	if n := k.nCalls(); n != 2 {
		t.Fatalf("31 attaches ran tc %d times, want 2 (the held one, then one batch)", n)
	}
	floor := fairFloorFor(c, 31) // 850/32 = 26
	for _, tap := range append([]string{"pt-tap-0"}, rest...) {
		id, _ := fairClassID(macOf(tap))
		if got := k.leftovers(id); len(got) != 3 {
			t.Errorf("%s: has %v, want tx class, rx class and rx filter", tap, got)
		}
		if !k.redirect[tap] {
			t.Errorf("%s: no ingress redirect", tap)
		}
		if r := k.rate(fairTxDev, fmt.Sprintf("1:%x", id)); r != floor {
			t.Errorf("%s: TX floor %d, want %d", tap, r, floor)
		}
		if r := k.rate(bridgeName, fmt.Sprintf("2:%x", id)); r != floor {
			t.Errorf("%s: RX floor %d, want %d", tap, r, floor)
		}
	}
	fairMu.Lock()
	tracked, set := len(fairTaps), fairFloorSet
	fairMu.Unlock()
	if tracked != 31 || set != floor {
		t.Errorf("tracked %d TAPs at floor %d, want 31 at %d", tracked, set, floor)
	}
	// The batch lowers the guest already attached before it adds any new one.
	batch := k.calls[1]
	firstNew := -1
	for i, l := range batch {
		if strings.Contains(l, "classid 1:") && !strings.Contains(l, "classid 1:2 ") && !strings.Contains(l, fmt.Sprintf("classid 1:%x ", mustID(t, "pt-tap-0"))) {
			firstNew = i
			break
		}
	}
	lowered := -1
	for i, l := range batch {
		if strings.Contains(l, fmt.Sprintf("classid 1:%x ", mustID(t, "pt-tap-0"))) {
			lowered = i
			break
		}
	}
	if lowered < 0 || firstNew < 0 || lowered > firstNew {
		t.Errorf("the attached guest is lowered at line %d, the first new guest added at line %d: want lowered first", lowered, firstNew)
	}
}

func mustID(t *testing.T, tap string) uint16 {
	id, err := fairClassID(macOf(tap))
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// Admission in a batch is what one attach after another decides, in queue
// order: on a 5 Mb/s budget (4 guests and the default class at 1 Mb/s), with 3
// guests attached, the first queued is the 4th guest and every one queued after
// it is refused, with no tc for it and nothing of it in the kernel.
func TestFairAttachBatchAdmitsInQueueOrder(t *testing.T) {
	setFairEnv(t, "10", "50", "", "", "") // budget 5: 4 guests + default at 1 Mb/s
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	k := newBatchKernel(t, c)
	for _, tap := range taps(0, 2) {
		if err := fairShareAttachTap(tap, macOf(tap)); err != nil {
			t.Fatal(err)
		}
	}
	errs, order := burst(t, k, "pt-tap-2", taps(3, 7))
	if errs["pt-tap-2"] != nil {
		t.Errorf("pt-tap-2 (guest 3 of 4): %v", errs["pt-tap-2"])
	}
	if errs[order[0]] != nil {
		t.Errorf("%s, first in the queue (guest 4 of 4): %v", order[0], errs[order[0]])
	}
	for _, tap := range order[1:] {
		if errs[tap] == nil || !strings.Contains(errs[tap].Error(), "refused") {
			t.Errorf("%s past the budget: err = %v, want refused", tap, errs[tap])
		}
		if got := k.leftovers(mustID(t, tap)); len(got) != 0 {
			t.Errorf("%s was refused but has %v", tap, got)
		}
		for _, call := range k.calls {
			for _, l := range call {
				if strings.Contains(l, tap+" ") {
					t.Errorf("refused %s reached tc: %q", tap, l)
				}
			}
		}
	}
	if r := k.rate(fairTxDev, fmt.Sprintf("1:%x", mustID(t, order[0]))); r != 1 {
		t.Errorf("4 guests on 5 Mb/s: floor %d, want 1", r)
	}
}

// A batch that fails part way is attached again one TAP at a time: the good
// ones succeed (keeping a redirect the batch already added: a second matchall
// is EEXIST), the bad one gets its own error and leaves nothing behind.
func TestFairAttachBatchFailureFallsBackOneByOne(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	k := newBatchKernel(t, c)
	k.failTap = "pt-tap-2"
	errs, _ := burst(t, k, "pt-tap-0", taps(1, 4))
	for _, tap := range []string{"pt-tap-0", "pt-tap-1", "pt-tap-3"} {
		if errs[tap] != nil {
			t.Errorf("%s: %v", tap, errs[tap])
		}
		if got := k.leftovers(mustID(t, tap)); len(got) != 3 || !k.redirect[tap] {
			t.Errorf("%s: has %v, redirect %v", tap, got, k.redirect[tap])
		}
	}
	if errs["pt-tap-2"] == nil {
		t.Fatal("the bad TAP's attach succeeded")
	}
	if got := k.leftovers(mustID(t, "pt-tap-2")); len(got) != 0 {
		t.Errorf("the failed attach left %v", got)
	}
	fairMu.Lock()
	_, tracked := fairTaps["pt-tap-2"]
	n := len(fairTaps)
	fairMu.Unlock()
	if tracked || n != 3 {
		t.Errorf("tracked %d TAPs (pt-tap-2 tracked: %v), want the 3 good ones", n, tracked)
	}
}

// A lone attach is a batch of one: the same single tc run as before batching.
func TestFairAttachAloneIsOneRun(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	k := newBatchKernel(t, c)
	if err := fairShareAttachTap("pt-tap-0", macOf("pt-tap-0")); err != nil {
		t.Fatal(err)
	}
	want := append(fairRescaleCmds(c, nil, c.FloorMbps), fairTapCmds(c, "pt-tap-0", macOf("pt-tap-0"), mustID(t, "pt-tap-0"), c.FloorMbps)...)
	if len(k.calls) != 1 || strings.Join(k.calls[0], "\n") != strings.Join(want, "\n") {
		t.Errorf("tc runs %q\nwant one run %q", k.calls, want)
	}
	fairQueueMu.Lock()
	q := len(fairQueue)
	fairQueueMu.Unlock()
	if q != 0 {
		t.Errorf("%d attaches left in the queue", q)
	}
}

// Without PT_NET_FAIR_BATCH=1 nothing changes: the same burst runs tc once per
// attach, each guest at the floor its own attach set, ending where batching ends.
func TestFairAttachBatchOffByDefault(t *testing.T) {
	setFairEnv(t, "1000", "", "", "", "500")
	t.Setenv(envSplitRxMbps, "")
	t.Setenv(envSplitTxMbps, "")
	c := fairShareFromEnv()
	k := newBatchKernel(t, c)
	t.Setenv(envNetFairBatch, "")
	rest := taps(1, 31)
	errs, _ := burst(t, k, "pt-tap-0", rest)
	for tap, err := range errs {
		if err != nil {
			t.Errorf("%s: %v", tap, err)
		}
	}
	if n := k.nCalls(); n != 31 {
		t.Fatalf("31 attaches with batching off ran tc %d times, want 31", n)
	}
	for _, call := range k.calls {
		news := 0
		for _, l := range call {
			if strings.HasPrefix(l, "qdisc replace dev pt-tap-") {
				news++
			}
		}
		if news != 1 {
			t.Errorf("a tc run with batching off added %d guests, want 1", news)
		}
	}
	floor := fairFloorFor(c, 31)
	for _, tap := range append([]string{"pt-tap-0"}, rest...) {
		if r := k.rate(fairTxDev, fmt.Sprintf("1:%x", mustID(t, tap))); r != floor {
			t.Errorf("%s: TX floor %d, want %d", tap, r, floor)
		}
	}
}
