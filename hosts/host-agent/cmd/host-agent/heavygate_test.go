package main

import (
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// A user-facing create must not queue behind a background byte-mover.
//
// THE BUG (prod node-1, 2026-08-09): heavyOpsGate was a plain 2-slot channel
// shared by sandbox.create's materialize and sandbox.warm_chunks' 24 GiB-class
// snap download. Two warms took both slots and held them for minutes; every
// create queued behind them. Measured over 16 h:
//
//	creates with no warm overlapping   n=55  p50  12.1 s
//	creates with a warm overlapping    n=10  p50 248.7 s   (max 900 s)
//
// At 17:04 a warm held a slot for 20 minutes while two creates waited; the
// second finished one second after the warm released. That is the alert
// [alert:stuck_provisioning] "host-agent not completing spawns" — the agent was
// completing them fine, they were stuck in a queue.

// oldGate is the pre-fix implementation, kept so the regression is demonstrated
// against the real thing rather than described in a comment.
type oldGate chan struct{}

func (g oldGate) acquire() { g <- struct{}{} }
func (g oldGate) release() { <-g }

const bgHold = 300 * time.Millisecond // stands in for a multi-minute download

// THE REPRODUCTION. Two background ops occupy a 2-slot gate; one foreground op
// arrives. Under the old gate it waits for a background op to finish.
func TestOldGate_ForegroundStarvesBehindBackground(t *testing.T) {
	g := make(oldGate, 2)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ { // both slots to background
		wg.Add(1)
		go func() { defer wg.Done(); g.acquire(); time.Sleep(bgHold); g.release() }()
	}
	time.Sleep(30 * time.Millisecond) // let them take the slots

	start := time.Now()
	g.acquire() // the create
	waited := time.Since(start)
	g.release()
	wg.Wait()

	if waited < bgHold/2 {
		t.Fatalf("expected the old gate to starve foreground, but it waited only %v — "+
			"the reproduction is broken, not the bug", waited)
	}
	t.Logf("REPRODUCED: foreground waited %v behind background (this is the prod bug)", waited)
}

// THE FIX. Same scenario, new gate: background can never hold every slot, so a
// foreground op finds one free immediately.
func TestHeavyGate_ForegroundNeverWaitsOnBackground(t *testing.T) {
	g := newHeavyGate(2, 1)
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ { // MORE background pressure than the old test
		wg.Add(1)
		go func() { defer wg.Done(); g.acquire(true); time.Sleep(bgHold); g.release(true) }()
	}
	time.Sleep(30 * time.Millisecond)

	if _, bg, _ := g.stats(); bg > 1 {
		t.Fatalf("background holds %d slots; bgCap=1 must be enforced", bg)
	}

	start := time.Now()
	g.acquire(false)
	waited := time.Since(start)
	g.release(false)

	if waited > bgHold/3 {
		t.Fatalf("foreground waited %v behind background — the reservation is not working", waited)
	}
	t.Logf("FIXED: foreground acquired in %v with 4 background ops pending", waited)
	wg.Wait()
}

// Total concurrency is unchanged, so the 2026-07-21 storm bound still holds.
func TestHeavyGate_RespectsTotalCapacity(t *testing.T) {
	g := newHeavyGate(2, 1)
	var mu sync.Mutex
	peak, cur := 0, 0
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		background := i%2 == 0
		go func(bg bool) {
			defer wg.Done()
			g.acquire(bg)
			mu.Lock()
			cur++
			if cur > peak {
				peak = cur
			}
			mu.Unlock()
			time.Sleep(10 * time.Millisecond)
			mu.Lock()
			cur--
			mu.Unlock()
			g.release(bg)
		}(background)
	}
	wg.Wait()
	if peak > 2 {
		t.Fatalf("peak concurrency %d exceeds cap 2 — the NIC storm bound is broken", peak)
	}
	if in, bg, fgw := g.stats(); in != 0 || bg != 0 || fgw != 0 {
		t.Fatalf("gate leaked: inUse=%d bgInUse=%d fgWaiting=%d", in, bg, fgw)
	}
	t.Logf("peak concurrency %d (cap 2), gate fully drained", peak)
}

// A waiting foreground op must block NEW background acquisitions, or a steady
// drip of warms keeps re-taking the slot and a create still queues behind many.
func TestHeavyGate_WaitingForegroundBlocksNewBackground(t *testing.T) {
	g := newHeavyGate(2, 1)
	g.acquire(true)  // background holds 1
	g.acquire(false) // foreground holds the other — gate is full

	fgGot := make(chan time.Duration, 1)
	go func() { s := time.Now(); g.acquire(false); fgGot <- time.Since(s); g.release(false) }()
	time.Sleep(20 * time.Millisecond) // ensure the foreground is queued

	bgGot := make(chan struct{}, 1)
	go func() { g.acquire(true); bgGot <- struct{}{}; g.release(true) }()
	time.Sleep(20 * time.Millisecond)

	g.release(false) // free one slot — the QUEUED FOREGROUND must win it
	select {
	case <-fgGot:
	case <-time.After(time.Second):
		t.Fatal("queued foreground did not get the freed slot")
	}
	select {
	case <-bgGot:
		t.Fatal("background jumped a waiting foreground")
	default:
	}
	g.release(true)
	<-bgGot // now it may proceed
}

// Background must not deadlock if a release is mis-paired — the bgInUse counter
// would drift up and permanently wedge every background op. Guards the bug found
// while writing this: two call sites acquired background but released foreground.
func TestHeavyGate_BackgroundCounterDoesNotDrift(t *testing.T) {
	g := newHeavyGate(2, 1)
	for i := 0; i < 50; i++ {
		g.acquire(true)
		g.release(true)
	}
	if _, bg, _ := g.stats(); bg != 0 {
		t.Fatalf("bgInUse drifted to %d after balanced acquire/release", bg)
	}
	done := make(chan struct{})
	go func() { g.acquire(true); g.release(true); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("background deadlocked — counter drift")
	}
}

// A holder must never ask the gate for a second slot.
//
// THE BUG (prod, 2026-09-26, #1290): sandbox.unarchive took a heavy slot and
// then called downloadVMDirFromS3WithLifecycle, which takes its own. The gate
// is two wide and not reentrant, so two overlapping unarchives each held one
// slot and waited on the other for ever. Every create, resume fetch and
// unarchive behind them waited too, on hosts that kept heartbeating: all five
// prod hosts, 310 sandboxes stuck unarchiving for up to 50 minutes.
//
// handle() is one function, so a deferred release in a case holds until the
// command returns: nothing after a case's first acquisition may take the gate.
func TestHandle_NoCaseTakesASecondHeavySlot(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	src := string(raw)
	i := strings.Index(src, "\nfunc handle(ctx context.Context, c hostCommand) {")
	if i < 0 {
		t.Fatal("func handle not found — this guard has drifted")
	}
	body := src[i+1:]
	body = body[:strings.Index(body, "\n}\n")]
	acquires := []string{"acquireHeavyOp()", "heavyOpsGate.acquire("}
	takers := append([]string{"heavyOp(", "heavyOpBackground(", "runTemplateMaterializeCommand(",
		"downloadVMDirFromS3(", "downloadVMDirFromS3Background(", "downloadVMDirFromS3WithLifecycle("}, acquires...)
	cases := strings.Split(body, "\n\tcase \"")[1:]
	if len(cases) < 20 {
		t.Fatalf("found %d cases in handle() — this guard has drifted", len(cases))
	}
	for _, cs := range cases {
		held := -1
		for _, a := range acquires {
			if k := strings.Index(cs, a); k >= 0 && (held < 0 || k < held) {
				held = k
			}
		}
		if held < 0 {
			continue
		}
		for _, tk := range takers {
			if strings.Contains(cs[held+1:], tk) {
				t.Errorf("case %q holds a heavy slot and then calls %s, which takes another — two of them overlapping deadlock the host",
					cs[:strings.Index(cs, `"`)], tk)
			}
		}
	}
}
