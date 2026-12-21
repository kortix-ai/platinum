package main

import (
	"strings"
	"sync"
	"testing"
	"time"
)

// choreRecorder stands in for the guest and the vms map: it counts each chore's
// runs per sandbox, and holds each sandbox's current boot epoch.
type choreRecorder struct {
	mu     sync.Mutex
	runs   map[string]int
	epochs map[string]uint64
	ran    chan string
}

func stubGuestChores(t *testing.T, delay time.Duration) *choreRecorder {
	t.Helper()
	r := &choreRecorder{runs: map[string]int{}, epochs: map[string]uint64{}, ran: make(chan string, 64)}
	note := func(kind string) func(string) {
		return func(id string) {
			r.mu.Lock()
			r.runs[kind+" "+id]++
			r.mu.Unlock()
			r.ran <- kind + " " + id
		}
	}
	oldTmp, oldBase, oldDelay, oldAt := choreMigrateTmp, choreGuestBaseline, guestChoresDelay, guestChoresVMAt
	choreMigrateTmp, choreGuestBaseline, guestChoresDelay = note("tmp"), note("baseline"), delay
	guestChoresVMAt = func(id string, epoch uint64) bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		e, ok := r.epochs[id]
		return ok && e == epoch
	}
	t.Cleanup(func() {
		choreMigrateTmp, choreGuestBaseline, guestChoresDelay, guestChoresVMAt = oldTmp, oldBase, oldDelay, oldAt
		guestChoresMu.Lock()
		for id, p := range guestChoresPending {
			p.timer.Stop()
			delete(guestChoresPending, id)
		}
		guestChoresMu.Unlock()
	})
	return r
}

// boot tracks id's VM at epoch (as restoreCloneFrom's vms entry does).
func (r *choreRecorder) boot(id string, epoch uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.epochs[id] = epoch
}

// gone untracks id's VM (as teardownVM's delete from vms does).
func (r *choreRecorder) gone(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.epochs, id)
}

func (r *choreRecorder) count(key string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.runs[key]
}

// waitRuns waits until n chores have run or the deadline passes.
func (r *choreRecorder) waitRuns(n int, d time.Duration) int {
	got := 0
	deadline := time.After(d)
	for got < n {
		select {
		case <-r.ran:
			got++
		case <-deadline:
			return got
		}
	}
	return got
}

func TestGuestChoresStartAtOnceWithoutDefer(t *testing.T) {
	r := stubGuestChores(t, time.Second)
	r.boot("sbx_now", 1)
	startGuestChores("sbx_now", 1, false)
	if got := r.waitRuns(2, 500*time.Millisecond); got != 2 {
		t.Fatalf("without deferChores, %d of the 2 chores ran within 500 ms, want both at once", got)
	}
	if guestChoresPendingFor("sbx_now") {
		t.Fatal("without deferChores nothing waits")
	}
}

// The change: with deferChores the /tmp migration and the baseline wait
// guestChoresDelay after the restore, past the create's first command, then
// each runs once.
func TestGuestChoresDeferredWaitThenRunOnce(t *testing.T) {
	r := stubGuestChores(t, 400*time.Millisecond)
	r.boot("sbx_later", 7)
	start := time.Now()
	startGuestChores("sbx_later", 7, true)
	if got := r.waitRuns(2, 150*time.Millisecond); got != 0 {
		t.Fatalf("with deferChores %d chores ran within 150 ms of the restore, want none before the delay", got)
	}
	if !guestChoresPendingFor("sbx_later") {
		t.Fatal("deferred chores must be pending until their delay passes")
	}
	if got := r.waitRuns(2, 3*time.Second); got != 2 {
		t.Fatalf("%d of the 2 deferred chores ran, want both once the delay passed", got)
	}
	if el := time.Since(start); el < 400*time.Millisecond {
		t.Fatalf("the deferred chores ran %v after the restore, before the %v delay", el, 400*time.Millisecond)
	}
	if r.count("tmp sbx_later") != 1 || r.count("baseline sbx_later") != 1 || guestChoresPendingFor("sbx_later") {
		t.Fatalf("runs %v pending %v, want each chore once and nothing pending", r.runs, guestChoresPendingFor("sbx_later"))
	}
}

// A sandbox torn down before the delay never runs its chores.
func TestGuestChoresDroppedAtTeardown(t *testing.T) {
	r := stubGuestChores(t, time.Second)
	r.boot("sbx_gone", 1)
	startGuestChores("sbx_gone", 1, true)
	dropGuestChores("sbx_gone")
	r.gone("sbx_gone")
	if got := r.waitRuns(1, 1500*time.Millisecond); got != 0 {
		t.Fatalf("%d chores ran for a sandbox torn down before its delay, want none", got)
	}
	if guestChoresPendingFor("sbx_gone") {
		t.Fatal("a dropped sandbox must leave nothing pending")
	}
	dropGuestChores("sbx_never") // nothing pending: a no-op
}

// The id reused by a new VM (a stop, then a resume) before the delay: the old
// boot's chores never run against the new VM, which runs its own upkeep; and a
// VM gone before its chores are deferred (torn down during the clock sync)
// arms nothing.
func TestGuestChoresFollowTheBootThatDeferredThem(t *testing.T) {
	r := stubGuestChores(t, 300*time.Millisecond)
	r.boot("sbx_reused", 1)
	startGuestChores("sbx_reused", 1, true)
	r.boot("sbx_reused", 2) // the old VM went and a new one took the id, its teardown's drop missed
	if got := r.waitRuns(1, time.Second); got != 0 {
		t.Fatalf("%d chores of the old boot ran against the new VM, want none", got)
	}
	startGuestChores("sbx_early", 5, true) // never tracked at epoch 5
	if guestChoresPendingFor("sbx_early") {
		t.Fatal("a VM gone before its chores were deferred must arm nothing")
	}
	if got := r.waitRuns(1, 600*time.Millisecond); got != 0 {
		t.Fatalf("%d chores ran for a VM gone before the deferral, want none", got)
	}
}

// A second deferral of the same sandbox replaces the first: one run, not two.
func TestGuestChoresReplacedDeferralRunsOnce(t *testing.T) {
	r := stubGuestChores(t, 300*time.Millisecond)
	r.boot("sbx_twice", 1)
	startGuestChores("sbx_twice", 1, true)
	startGuestChores("sbx_twice", 1, true)
	if got := r.waitRuns(4, 1500*time.Millisecond); got != 2 {
		t.Fatalf("%d chores ran after two deferrals of one sandbox, want the 2 of one run", got)
	}
}

// Sandboxes are independent: dropping one leaves another's chores to run.
func TestGuestChoresPerSandbox(t *testing.T) {
	r := stubGuestChores(t, time.Second)
	r.boot("sbx_a", 1)
	r.boot("sbx_b", 1)
	startGuestChores("sbx_a", 1, true)
	startGuestChores("sbx_b", 1, true)
	dropGuestChores("sbx_a")
	if got := r.waitRuns(2, 3*time.Second); got != 2 || r.count("baseline sbx_a") != 0 || r.count("baseline sbx_b") != 1 {
		t.Fatalf("got %d runs %v, want only sbx_b's two chores", got, r.runs)
	}
}

// The wiring: the payload's deferChores reaches restoreCloneFrom, which hands it
// with the VM's boot epoch to startGuestChores after the clock sync and the
// keepalive; teardown drops what is still waiting.
func TestRestoreCloneDefersChoresFromThePayload(t *testing.T) {
	clone := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	want := "guestSyncClock(sandboxID)\n\t\tgo startGuestNetKeepalive(sandboxID)\n\t\tstartGuestChores(sandboxID, epoch, img.deferChores)"
	if !strings.Contains(clone, want) {
		t.Fatal("restoreCloneFrom must sync the clock, start the keepalive, then the chores with the boot's epoch and img.deferChores")
	}
	if strings.Contains(clone, "go applyGuestBaseline(sandboxID)") || strings.Contains(clone, "go migrateGuestTmp(sandboxID)") {
		t.Fatal("restoreCloneFrom must start the baseline and the /tmp migration through startGuestChores only")
	}
	if !strings.Contains(clone, "epoch: epoch,") {
		t.Fatal("restoreCloneFrom's vms entry must carry the epoch the chores are tied to")
	}
	if !strings.Contains(funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneOpts("), "deferChores: deferChores,") {
		t.Fatal("restoreCloneOpts must carry deferChores into the clone image")
	}
	if !strings.Contains(readSource(t, "main.go"), "DeferChores bool `json:\"deferChores,omitempty\"`") {
		t.Fatal("restore_clone must read the payload's deferChores")
	}
	if !strings.Contains(funcBody(t, readSource(t, "main.go"), "func teardownVM("), "dropGuestChores(sandboxID)") {
		t.Fatal("teardownVM must drop the sandbox's deferred chores")
	}
}
