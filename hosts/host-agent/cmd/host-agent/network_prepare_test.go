package main

import (
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// prepareTapNetwork runs the link, the bridge bindings and the egress policy side
// by side. These tests swap every step for a timed fake and check the orderings
// it promises, that the chains really overlap, and that a failure tears down
// only after every step has finished.

type stepSpan struct{ start, end time.Time }

type tapNetFake struct {
	mu    sync.Mutex
	spans map[string]stepSpan
	calls map[string]int
	delay time.Duration
	fail  map[string]error
}

func (f *tapNetFake) run(name string) error {
	start := time.Now()
	time.Sleep(f.delay)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.spans[name] = stepSpan{start, time.Now()}
	f.calls[name]++
	return f.fail[name]
}

func (f *tapNetFake) span(t *testing.T, name string) stepSpan {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.spans[name]
	if !ok {
		t.Fatalf("step %s never ran", name)
	}
	return s
}

func (f *tapNetFake) count(name string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls[name]
}

func installTapNetFake(t *testing.T, delay time.Duration) *tapNetFake {
	t.Helper()
	f := &tapNetFake{spans: map[string]stepSpan{}, calls: map[string]int{}, delay: delay, fail: map[string]error{}}
	old := tapNet
	tapNet.createLink = func(string) error { return f.run("createLink") }
	tapNet.shape = func(string, string) error { return f.run("shape") }
	tapNet.joinBridge = func(string) error { return f.run("joinBridge") }
	tapNet.releaseBindings = func(string) { f.run("releaseBindings") }
	tapNet.stageBindings = func(string, l2iso.Binding) { f.run("stageBindings") }
	tapNet.clearEgress = func(string) { f.run("clearEgress") }
	tapNet.applyEgress = func(string, string, string, egresspolicy.Wire) error { return f.run("applyEgress") }
	tapNet.teardown = func(string) { f.run("teardown") }
	oldDir := netClassDir
	netClassDir = t.TempDir() // no stale link: delLinkIfPresent execs nothing
	t.Cleanup(func() { tapNet = old; netClassDir = oldDir })
	return f
}

func before(t *testing.T, f *tapNetFake, a, b string) {
	t.Helper()
	if sa, sb := f.span(t, a), f.span(t, b); sa.end.After(sb.start) {
		t.Errorf("%s must finish before %s starts: %s ended %v after %s started", a, b, a, sa.end.Sub(sb.start), b)
	}
}

func overlaps(t *testing.T, f *tapNetFake, a, b string) {
	t.Helper()
	if sa, sb := f.span(t, a), f.span(t, b); !sa.start.Before(sb.end) || !sb.start.Before(sa.end) {
		t.Errorf("%s and %s should run at once, ran one after the other", a, b)
	}
}

func TestPrepareTapNetworkResumeKeepsEveryOrderingAndOverlapsTheRest(t *testing.T) {
	const d = 30 * time.Millisecond
	f := installTapNetFake(t, d)
	w := egresspolicy.Wire{}
	t0 := time.Now()
	linkErr, policyErr := prepareTapNetwork("sbx_t", "pt-tap-1", "02:00:00:00:00:01", "10.42.0.9", &w, true)
	took := time.Since(t0)
	if linkErr != nil || policyErr != nil {
		t.Fatalf("unexpected errors: %v / %v", linkErr, policyErr)
	}
	// The orderings the security and correctness of the TAP depend on.
	before(t, f, "releaseBindings", "stageBindings") // same TAP key
	before(t, f, "stageBindings", "joinBridge")      // never on the segment unbound
	before(t, f, "createLink", "joinBridge")
	before(t, f, "clearEgress", "applyEgress") // the policy re-creates what the zombie clearing removed
	// The independent chains really overlap.
	overlaps(t, f, "createLink", "releaseBindings")
	overlaps(t, f, "clearEgress", "releaseBindings")
	// Seven steps of d one after another would be 7d; the longest chain is three
	// (release, stage, join).
	if took > 5*d {
		t.Errorf("took %v, want about the longest chain (3 x %v), not the sum of every step", took, d)
	}
	if f.count("teardown") != 0 {
		t.Error("a successful setup must not tear down")
	}
}

func TestPrepareTapNetworkCreateClearsNoZombieAndSkipsAnAbsentPolicy(t *testing.T) {
	f := installTapNetFake(t, time.Millisecond)
	if linkErr, policyErr := prepareTapNetwork("sbx_t", "pt-tap-2", "02:00:00:00:00:02", "10.42.0.10", nil, false); linkErr != nil || policyErr != nil {
		t.Fatalf("unexpected errors: %v / %v", linkErr, policyErr)
	}
	for _, s := range []string{"releaseBindings", "clearEgress", "applyEgress", "teardown"} {
		if n := f.count(s); n != 0 {
			t.Errorf("%s ran %d time(s) for a create without a policy", s, n)
		}
	}
	for _, s := range []string{"createLink", "stageBindings", "joinBridge"} {
		if n := f.count(s); n != 1 {
			t.Errorf("%s ran %d time(s), want 1", s, n)
		}
	}
}

func TestPrepareTapNetworkTearsDownOnlyAfterEveryStepFinished(t *testing.T) {
	boom := errors.New("boom")
	cases := []struct {
		failing          string
		wantLink, wantPo bool
		notRun           string
	}{
		{failing: "createLink", wantLink: true, notRun: "joinBridge"},
		{failing: "joinBridge", wantLink: true},
		{failing: "applyEgress", wantPo: true},
	}
	for _, c := range cases {
		t.Run(c.failing, func(t *testing.T) {
			f := installTapNetFake(t, 10*time.Millisecond)
			f.fail[c.failing] = boom
			w := egresspolicy.Wire{}
			linkErr, policyErr := prepareTapNetwork("sbx_t", "pt-tap-3", "02:00:00:00:00:03", "10.42.0.11", &w, true)
			if (linkErr != nil) != c.wantLink || (policyErr != nil) != c.wantPo {
				t.Fatalf("errors = %v / %v, want link=%v policy=%v", linkErr, policyErr, c.wantLink, c.wantPo)
			}
			if f.count("teardown") != 1 {
				t.Fatalf("teardown ran %d times, want exactly once", f.count("teardown"))
			}
			// Nothing may still be adding state while the teardown removes it.
			td := f.span(t, "teardown")
			for name, s := range f.spans {
				if name != "teardown" && s.end.After(td.start) {
					t.Errorf("%s was still running when the teardown started", name)
				}
			}
			if c.notRun != "" && f.count(c.notRun) != 0 {
				t.Errorf("%s ran after the link failed", c.notRun)
			}
		})
	}
}

// The fakes above stand in for these; production must run the real steps.
func TestTapNetRunsTheRealSteps(t *testing.T) {
	same := func(name string, got, want any) {
		if reflect.ValueOf(got).Pointer() != reflect.ValueOf(want).Pointer() {
			t.Errorf("tapNet.%s is not the production step", name)
		}
	}
	same("createLink", tapNet.createLink, createTapLink)
	same("shape", tapNet.shape, fairShareAttachTap)
	same("joinBridge", tapNet.joinBridge, joinTapBridge)
	same("releaseBindings", tapNet.releaseBindings, releaseTapBindings)
	same("clearEgress", tapNet.clearEgress, clearEgressZombie)
	same("applyEgress", tapNet.applyEgress, applyEgressPolicyToTap)
	same("teardown", tapNet.teardown, teardownTAP)
	// stageBindings wraps the variadic stageTapBindings; pin the wrapper's call.
	src := srcOf(t, "network.go")
	if !strings.Contains(src, "stageBindings:   func(tap string, b l2iso.Binding) { stageTapBindings(tap, b) },") {
		t.Error("tapNet.stageBindings must call stageTapBindings")
	}
}
