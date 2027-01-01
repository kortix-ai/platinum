package main

import (
	"regexp"
	"strings"
	"testing"
)

func drainPeerWake() bool {
	select {
	case <-peerReconcileWake:
		return true
	default:
		return false
	}
}

// Only a CP-declared member wakes the loop: every other boot on the host (all
// microVMs, cells with no peer) must stay free of nft work.
func TestPeerWakeOnlyForADeclaredMember(t *testing.T) {
	drainPeerWake()
	t.Cleanup(func() { drainPeerWake() })
	setPeerGroupsForTest(t, []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}})

	if wakePeerReconcileIfMember("sbx_VM") || drainPeerWake() {
		t.Fatal("a sandbox in no peer group woke the reconcile")
	}
	if !wakePeerReconcileIfMember("sbx_A") {
		t.Fatal("a peer member's boot did not wake the reconcile")
	}
	// Coalesced, never blocking: a burst of boots is one pass.
	wakePeerReconcileIfMember("sbx_B")
	wakePeerReconcileIfMember("sbx_A")
	if !drainPeerWake() {
		t.Fatal("the wake was lost")
	}
	if drainPeerWake() {
		t.Fatal("a burst of wakes queued more than one pass")
	}
}

// THE CASE: a quick stop+start of a cell completes between two beats. The CP's
// answer is identical before and after, so the heartbeat never reconciles; the
// stop's releaseTapBindings already withdrew the old TAP's pairs. The new TAP
// gets its pairs from the boot's wake, not from the 60 s tick.
func TestQuickRestartOfAPeerGetsItsPairsWithoutTheTick(t *testing.T) {
	drainPeerWake()
	t.Cleanup(func() { drainPeerWake() })
	g := []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_A", "sbx_B"}}}
	setPeerGroupsForTest(t, g)
	if setPeerGroups(g) {
		t.Fatal("precondition: the beat after the restart carries the same answer")
	}

	r := newRecorder()
	r.install(t)
	// After the stop: B's TAP is bound, A's old pairs are gone.
	peerTables(r, nil, nil, [][2]string{{"pt-tap-12", "10.42.0.12"}})
	// The restarted A, on a new TAP and address.
	setVMsByID(t, map[string]*vmEntry{
		"sbx_A": {tapName: "pt-tap-31", ip: "10.42.0.31", mac: "02:42:00:00:00:1f"},
		"sbx_B": {tapName: "pt-tap-12", ip: "10.42.0.12", mac: "02:42:00:00:00:0c"},
	})

	if !wakePeerReconcileIfMember("sbx_A") || !drainPeerWake() {
		t.Fatal("the restarted member did not wake the reconcile")
	}
	reconcilePeerSets() // what the wake loop runs
	got := strings.Join(r.cmds, "|")
	for _, want := range []string{
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-31" . "pt-tap-12" }`,
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-12" . "pt-tap-31" }`,
		`add element inet platinum_filter peer_ips { 10.42.0.31 . 10.42.0.12 }`,
		`add element inet platinum_filter peer_ips { 10.42.0.12 . 10.42.0.31 }`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("the restarted peer's new TAP was not paired: missing %q in %v", want, r.cmds)
		}
	}
}

// Every path that puts a BOOTING VM into the vms map wakes the reconcile. A
// new boot path that forgets is a minute of bucket acks after every restart
// through it, and nothing errors. trackVM is exempt: it re-adopts VMs after an
// agent restart, before any heartbeat has delivered a group, and the first
// beat reconciles anyway.
func TestEveryBootPathWakesThePeerReconcile(t *testing.T) {
	assign := regexp.MustCompile(`(?m)^\tvms\[sandboxID\] = `)
	total := 0
	for _, f := range []string{"main.go", "pause.go", "snapshot.go"} {
		src := srcOf(t, f)
		for _, loc := range assign.FindAllStringIndex(src, -1) {
			fn := src[strings.LastIndex(src[:loc[0]], "\nfunc ")+1:]
			if strings.HasPrefix(fn, "func trackVMLocked(") {
				continue
			}
			rest := src[loc[0]:]
			end := strings.Index(rest, "vmsMu.Unlock()")
			if end < 0 {
				t.Fatalf("%s: vms insert with no unlock after it", f)
			}
			next := rest[end+len("vmsMu.Unlock()"):]
			next = strings.TrimLeft(next, "\n\t ")
			total++
			if !strings.HasPrefix(next, "wakePeerReconcileIfMember(sandboxID)") {
				line := strings.Count(src[:loc[0]], "\n") + 1
				t.Errorf("%s:%d: a boot path registers the VM without waking the peer reconcile", f, line)
			}
		}
	}
	if total != 4 {
		t.Fatalf("expected the 4 boot-path inserts (startVM, ondemand resume, two restores), found %d — re-check this fence", total)
	}
	if !strings.Contains(srcOf(t, "main.go"), "for range peerReconcileWake {\n\t\t\treconcilePeerSets()") {
		t.Fatal("nothing consumes peerReconcileWake: every wake is dropped")
	}
}

func drainHeartbeatWake() bool {
	select {
	case <-heartbeatWake:
		return true
	default:
		return false
	}
}

// A cell's state change is delivered on this host's next beat; that beat is
// asked for now. Every other sandbox on the host waits for the tick: a beat is
// a full build, and microVM lifecycle is every create, stop and start here.
func TestACellStateChangeAsksForABeatNow(t *testing.T) {
	resetCellS3(t)
	drainHeartbeatWake()
	t.Cleanup(func() { drainHeartbeatWake() })

	if beatEarlyForCell("sbx_VM") || drainHeartbeatWake() {
		t.Fatal("a microVM's completion asked for an early beat")
	}
	if beatEarlyForCell("") || drainHeartbeatWake() {
		t.Fatal("a completion with no sandbox asked for an early beat")
	}

	// Started: the host minted the cell's storage identity at boot.
	if _, err := mintCellS3Identity("sbx_STARTED", "org_1", testCellWorker, "10.42.0.31"); err != nil {
		t.Fatal(err)
	}
	if !beatEarlyForCell("sbx_STARTED") || !drainHeartbeatWake() {
		t.Fatal("a cell that finished starting did not ask for a beat")
	}

	// Stopped: the identity is gone by completion time; the stop named the runtime.
	noteStopRuntime("sbx_STOPPED", "cell")
	t.Cleanup(func() { noteStopRuntime("sbx_STOPPED", "") })
	if !beatEarlyForCell("sbx_STOPPED") || !drainHeartbeatWake() {
		t.Fatal("a cell that finished stopping did not ask for a beat")
	}

	// Deleted while running: no identity, no stop hint, but a group names it.
	setPeerGroupsForTest(t, []peerGroupWire{{ID: "org_1/workers/w", Sandboxes: []string{"sbx_DELETED", "sbx_STARTED"}}})
	if !beatEarlyForCell("sbx_DELETED") || !drainHeartbeatWake() {
		t.Fatal("a peer member's completion did not ask for a beat")
	}

	// Coalesced and never blocking: a burst of completions is one beat.
	beatEarlyForCell("sbx_STARTED")
	beatEarlyForCell("sbx_STOPPED")
	beatEarlyForCell("sbx_DELETED")
	if !drainHeartbeatWake() || drainHeartbeatWake() {
		t.Fatal("a burst of completions queued other than exactly one beat")
	}
}

// The wiring, which needs a control plane to exercise: the beat loop takes the
// wake, and the completion asks for it only AFTER the CP has the new state —
// a beat sent before the completion lands is answered with the old group.
func TestACellCompletionIsDeliveredOnTheNextBeat(t *testing.T) {
	src := srcOf(t, "main.go")
	loop := src[strings.Index(src, "func heartbeatLoop("):]
	loop = loop[:strings.Index(loop, "\n}\n")]
	if !strings.Contains(loop, "case <-t.C:\n\t\tcase <-heartbeatWake:\n") {
		t.Fatal("heartbeatLoop does not beat on heartbeatWake: every early beat is dropped")
	}
	h := src[strings.Index(src, "func handle("):]
	h = h[:strings.Index(h, "\n}\n")]
	retry := strings.Index(h, "cerr := postCompleteWithRetry(post, time.Sleep)")
	wake := strings.Index(h, "if cerr == nil {\n\t\tdelivered()\n")
	if retry < 0 || wake < 0 || wake < retry {
		t.Fatal("handle() must ask for the early beat once the completion POST has succeeded, not before")
	}
	if !strings.Contains(h, "complete delivered late cmd=%s op=%s\", c.ID, c.Op)\n\t\t\t\tdelivered()") {
		t.Fatal("a completion delivered late never asks for its beat")
	}
	if !strings.Contains(h, "beatEarlyForCell(sid)") {
		t.Fatal("delivered() no longer goes through beatEarlyForCell's cell gate")
	}
}
