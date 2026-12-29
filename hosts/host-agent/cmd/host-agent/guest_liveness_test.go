package main

import (
	"encoding/json"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeLiveClock moves guestLiveNow for one test.
func fakeLiveClock(t *testing.T) *time.Time {
	t.Helper()
	now := time.Unix(1_800_000_000, 0)
	prev := guestLiveNow
	guestLiveNow = func() time.Time { return now }
	t.Cleanup(func() { guestLiveNow = prev })
	return &now
}

func TestGuestHungNeedsMissesAndAge(t *testing.T) {
	now := fakeLiveClock(t)
	const id = "sbx_live_misses"
	t.Cleanup(func() { forgetGuestLiveness(id) })

	noteGuestProbe(id, true)
	*now = now.Add(30 * time.Second)
	noteGuestProbe(id, false)
	noteGuestProbe(id, false)
	if guestHung(id) {
		t.Fatal("two misses 30 s after an answer is not hung yet (guestHungAfter is 60 s)")
	}
	*now = now.Add(31 * time.Second)
	if !guestHung(id) {
		t.Fatal("two misses and 61 s since the last answer must read hung")
	}
	// One answer clears it.
	noteGuestProbe(id, true)
	if guestHung(id) {
		t.Fatal("an answer must clear hung")
	}
	// A single miss long after is not enough.
	*now = now.Add(5 * time.Minute)
	noteGuestProbe(id, false)
	if guestHung(id) {
		t.Fatal("one miss is never hung")
	}
}

func TestGuestHungNeverAnsweredWaitsOutBoot(t *testing.T) {
	now := fakeLiveClock(t)
	const id = "sbx_live_boot"
	t.Cleanup(func() { forgetGuestLiveness(id) })
	noteGuestProbe(id, false)
	noteGuestProbe(id, false)
	*now = now.Add(90 * time.Second)
	noteGuestProbe(id, false)
	if guestHung(id) {
		t.Fatal("a VM never heard from for 90 s is still booting, not hung")
	}
	*now = now.Add(time.Minute)
	if !guestHung(id) {
		t.Fatal("a VM never heard from for 2.5 min must read hung")
	}
	forgetGuestLiveness(id)
	if guestHung(id) {
		t.Fatal("forgotten on teardown: a new boot starts fresh")
	}
}

func TestTeardownForgetsGuestLiveness(t *testing.T) {
	src := srcOf(t, "main.go")
	td := funcBody(t, src, "func teardownVM(sandboxID string, keepDisk bool) error {")
	if !strings.Contains(td, "forgetGuestLiveness(sandboxID)") {
		t.Fatal("teardownVM must forget the guest's liveness record")
	}
	hb := srcOf(t, "main.go")
	if !strings.Contains(hb, "noteGuestProbe(id, alive)") {
		t.Fatal("the heartbeat probe must feed the liveness registry")
	}
}

// stubPing stands in the 2 s guest ping.
func stubPing(t *testing.T, answers bool) *int {
	t.Helper()
	calls := 0
	prev := guestPingQuick
	guestPingQuick = func(string) bool { calls++; return answers }
	t.Cleanup(func() { guestPingQuick = prev })
	return &calls
}

func TestStopTakesHungPath(t *testing.T) {
	const id = "sbx_hung_choice"
	t.Cleanup(func() { forgetGuestLiveness(id); noteStopGuestHung(id, false) })

	calls := stubPing(t, true)
	if hung, _ := stopTakesHungPath(id, true); hung {
		t.Fatal("an answering guest takes the normal path")
	}
	if *calls != 1 {
		t.Fatalf("an answering guest is pinged once, got %d", *calls)
	}

	// The CP's word decides without a ping.
	*calls = 0
	noteStopGuestHung(id, true)
	if hung, why := stopTakesHungPath(id, true); !hung || !strings.Contains(why, "control plane") {
		t.Fatalf("guestHung from the CP must take the hung path, got %v %q", hung, why)
	}
	if *calls != 0 {
		t.Fatal("the CP's verdict needs no ping")
	}
	// ...and is consumed by that stop.
	if hung, _ := stopTakesHungPath(id, true); hung {
		t.Fatal("the hint is for one stop only")
	}

	// A guest that misses both pings is hung; a VM not running never is.
	stubPing(t, false)
	if hung, _ := stopTakesHungPath(id, true); !hung {
		t.Fatal("a guest that does not answer the fresh pings is hung")
	}
	noteStopGuestHung(id, true)
	if hung, _ := stopTakesHungPath(id, false); hung {
		t.Fatal("nothing running: no hung path")
	}
}

func TestStopPayloadParsesGuestHung(t *testing.T) {
	// The exact field the sandbox.stop case declares.
	stop := caseBody(t, srcOf(t, "main.go"), "sandbox.stop")
	if !strings.Contains(stop, "GuestHung bool `json:\"guestHung,omitempty\"`") {
		t.Fatal("sandbox.stop must parse guestHung")
	}
	if !strings.Contains(stop, "noteStopGuestHung(p.SandboxID, p.GuestHung)") {
		t.Fatal("sandbox.stop must hand guestHung to the stop")
	}
	var p struct {
		SandboxID string `json:"sandboxId"`
		GuestHung bool   `json:"guestHung,omitempty"`
	}
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_x","guestHung":true}`), &p); err != nil || !p.GuestHung {
		t.Fatalf("guestHung did not parse: %v %+v", err, p)
	}
}

// hungSteps swaps the hung path's steps for a recorder.
type hungSteps struct {
	mu    sync.Mutex
	order []string
	t0    time.Time
	at    map[string]time.Duration
}

func (h *hungSteps) note(s string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.order = append(h.order, s)
	h.at[s] = time.Since(h.t0)
}

func stubHungSteps(t *testing.T, kill, commit, close time.Duration) *hungSteps {
	t.Helper()
	h := &hungSteps{t0: time.Now(), at: map[string]time.Duration{}}
	pk, pc, pcl, pkd := hungStopKill, hungStopCommit, hungStopClose, hungStopKillKeepDisk
	hungStopKill = func(string) error { time.Sleep(kill); h.note("kill"); return nil }
	hungStopKillKeepDisk = func(string) error { time.Sleep(kill); h.note("kill"); return nil }
	hungStopCommit = func(_ string, budget, _ time.Duration) map[string]bool {
		d := commit
		if d > budget {
			d = budget
		}
		time.Sleep(d)
		h.note("commit")
		return nil
	}
	hungStopClose = func(string) { time.Sleep(close); h.note("close") }
	t.Cleanup(func() { hungStopKill, hungStopCommit, hungStopClose, hungStopKillKeepDisk = pk, pc, pcl, pkd })
	return h
}

func shrinkHungBudget(t *testing.T, budget, reserve time.Duration) {
	t.Helper()
	pb, pr := hungStopBudget, hungStopCloseReserve
	hungStopBudget, hungStopCloseReserve = budget, reserve
	t.Cleanup(func() { hungStopBudget, hungStopCloseReserve = pb, pr })
}

func TestRootVolumeHungStopKillsBeforeCommitAndNeverCallsTheGuest(t *testing.T) {
	const id = "sbx_hung_rootvol"
	h := stubHungSteps(t, 0, 0, 0)
	calls := stubPing(t, true)
	t.Cleanup(func() { stopOutcomes.Delete(id) })
	if err := stopRootVolumeHung(id, "test"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(h.order, ","); got != "kill,commit,close" {
		t.Fatalf("hung stop order = %s, want kill,commit,close (the VM dies before the crash-consistent commit)", got)
	}
	if *calls != 0 {
		t.Fatal("the hung path made a guest call")
	}
	o := takeStopOutcome(id)
	if o.path != stopPathHung || o.saved != savedCrashConsistent {
		t.Fatalf("outcome = %+v, want hung/crash_consistent", o)
	}
	r := withStopOutcome(map[string]any{"memorySaved": false}, o)
	if r["saved"] != "crash_consistent" || r["stopPath"] != "hung" || r["memorySaved"] != false {
		t.Fatalf("completion result = %v", r)
	}
	// Nothing recorded: the normal stop says saved.
	if r := withStopOutcome(nil, takeStopOutcome(id)); r["saved"] != "saved" || r["stopPath"] != "normal" {
		t.Fatalf("normal completion result = %v", r)
	}
	// The root-volume stop takes the hung path before its guest sync.
	body := funcBody(t, srcOf(t, "vol_root.go"), "func stopRootVolume(sandboxID string) error {")
	if i, j := strings.Index(body, "stopTakesHungPath("), strings.Index(body, "n.sync(sandboxID"); i < 0 || j < 0 || i > j {
		t.Fatal("stopRootVolume must decide the hung path before the guest sync")
	}
}

func TestHungStopIsBoundedEvenWhenTheCloseHangs(t *testing.T) {
	const id = "sbx_hung_bound"
	shrinkHungBudget(t, 300*time.Millisecond, 100*time.Millisecond)
	// remainingBudget floors (10 s commit, 5 s close) would dominate a tiny
	// budget, so the commit is fast and the close hangs well past the floor.
	stubHungSteps(t, 0, 0, 0)
	// A close that does not return until the test lets it: released before
	// stubHungSteps' cleanup restores the vars (cleanups run last-in first).
	release := make(chan struct{})
	closing := make(chan struct{})
	hungStopClose = func(string) { close(closing); <-release }
	t.Cleanup(func() { close(release) })
	t.Cleanup(func() { stopOutcomes.Delete(id) })
	t0 := time.Now()
	if err := stopRootVolumeHung(id, "test"); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); took > 6*time.Second {
		t.Fatalf("hung stop took %s with a close that hangs: it must return at its budget", took)
	}
	select {
	case <-closing:
	default:
		t.Fatal("the close never started")
	}
}

func TestPauseAndSaveHungGateComesBeforeEveryGuestCall(t *testing.T) {
	body := funcBody(t, srcOf(t, "pause.go"), "func pauseAndSave(sandboxID string, captureToken ...string) (retErr error) {")
	at := func(needle string) int {
		i := strings.Index(body, needle)
		if i < 0 {
			t.Fatalf("pauseAndSave lost %q", needle)
		}
		return i
	}
	gate := at("stopTakesHungPath(sandboxID, true)")
	for _, later := range []string{"validateStopOwnershipAfterWait(sandboxID, v)"} {
		if at(later) > gate {
			t.Fatalf("%s must come before the hung gate", later)
		}
	}
	for _, guest := range []string{"rootfsRepairPending(v.jailDir)", "stopCellGracefully(sandboxID)", "guestWedged(sandboxID)", "freezeGuestForStopSnapshot(sandboxID)", `chRemote(30*time.Second, "pause")`} {
		if at(guest) < gate {
			t.Fatalf("the hung gate must come before %s", guest)
		}
	}
}

func TestHungDiskOnlyStopOrderAndOutcome(t *testing.T) {
	const id = "sbx_hung_diskonly"
	h := stubHungSteps(t, 0, 0, 0)
	jail := t.TempDir()
	v := &vmEntry{jailDir: jail, cpu: 2, ramMb: 2048}
	t.Cleanup(func() { stopOutcomes.Delete(id) })
	stopHungDiskOnly(id, v, "test", "")
	if got := strings.Join(h.order, ","); got != "kill,commit,close" {
		t.Fatalf("hung disk-only order = %s", got)
	}
	if o := takeStopOutcome(id); o.path != stopPathHung || o.saved != savedCrashConsistent {
		t.Fatalf("outcome = %+v (the wedge path must not overwrite hung)", o)
	}
}

// A frame written to a guest that stopped reading returns at its deadline,
// and a caller's own write deadline is left alone.
func TestWriteJSONToAGuestThatStoppedReadingIsBounded(t *testing.T) {
	a, b := net.Pipe() // b never reads: every write blocks
	defer a.Close()
	defer b.Close()
	prev := guestFrameWriteBase
	guestFrameWriteBase = 200 * time.Millisecond
	t.Cleanup(func() { guestFrameWriteBase = prev })
	gc := &guestConn{Conn: a}
	t0 := time.Now()
	if err := writeJSON(gc, guestReq{Op: "ping"}); err == nil {
		t.Fatal("a write nobody reads must fail at its deadline")
	}
	if took := time.Since(t0); took > 5*time.Second {
		t.Fatalf("write took %s", took)
	}
	// The caller's 50 ms deadline against a 30 s frame deadline: a write back
	// within seconds can only have ended at the caller's. The margin is wide on
	// purpose: on a CI runner busy with another package's tests (vold's
	// TestFastAckFormat1AgainstARefusingL2RunsAtS3Speed), a 50 ms deadline fired
	// 305 ms and 705 ms late against a 150 ms bound.
	guestFrameWriteBase = 30 * time.Second
	_ = gc.SetWriteDeadline(time.Now().Add(50 * time.Millisecond))
	t0 = time.Now()
	_ = writeJSON(gc, guestReq{Op: "ping"})
	if took := time.Since(t0); took > 5*time.Second {
		t.Fatalf("the caller's 50 ms write deadline must win over the frame's 30 s, took %s", took)
	}
}
