package main

import (
	"errors"
	"strings"
	"sync"
	"testing"
)

// A boot op's completion no longer waits for the guest's caps: they are asked
// for after it (volBootCapsAfterComplete). Prod 2026-11-05 node-5, guest ready
// to the CP's finished_at: p50 53 ms for creates, 24 ms for starts, 1-2 ms for
// stops, which ask nothing.

type bootCapsCalls struct {
	mu     sync.Mutex
	probed []string
	posted []string // sandbox|command|caps
}

func stubBootCaps(t *testing.T, caps []string, probeErr error) *bootCapsCalls {
	t.Helper()
	calls := &bootCapsCalls{}
	prevProbe, prevPost := volBootCapsFn, volPostGuestCapsFn
	volBootCapsFn = func(id string) ([]string, error) {
		calls.mu.Lock()
		calls.probed = append(calls.probed, id)
		calls.mu.Unlock()
		return caps, probeErr
	}
	volPostGuestCapsFn = func(id, cmd string, c []string) error {
		calls.mu.Lock()
		calls.posted = append(calls.posted, id+"|"+cmd+"|"+strings.Join(c, ","))
		calls.mu.Unlock()
		return nil
	}
	t.Cleanup(func() { volBootCapsFn, volPostGuestCapsFn = prevProbe, prevPost })
	return calls
}

func running(id string) map[string]any { return map[string]any{"sandboxId": id, "state": "running"} }

func TestACreatesGuestCapsArePostedWithItsCommand(t *testing.T) {
	calls := stubBootCaps(t, []string{"vol1", "exec"}, nil)
	volBootCapsAfterComplete("sandbox.create", "cmd_1", running("sbx_a"))
	if len(calls.probed) != 1 || calls.probed[0] != "sbx_a" {
		t.Fatalf("probed %v, want the created sandbox once", calls.probed)
	}
	if len(calls.posted) != 1 || calls.posted[0] != "sbx_a|cmd_1|vol1,exec" {
		t.Fatalf("posted %v, want the create's caps under its command", calls.posted)
	}
}

func TestAStartsCapsDriveTheUpgradeButAreNotPosted(t *testing.T) {
	// The CP takes caps as evidence from a create only (capsEvidenceTemplate).
	for _, op := range []string{"sandbox.start", "sandbox.restore_from_backup"} {
		calls := stubBootCaps(t, []string{"vol1"}, nil)
		volBootCapsAfterComplete(op, "cmd_2", running("sbx_b"))
		if len(calls.probed) != 1 {
			t.Fatalf("%s: probed %v, want once (the old-agent upgrade rides on it)", op, calls.probed)
		}
		if len(calls.posted) != 0 {
			t.Fatalf("%s: posted %v, want nothing", op, calls.posted)
		}
	}
}

func TestNoProbeForAResizeBootOrAGuestThatIsNotRunning(t *testing.T) {
	calls := stubBootCaps(t, []string{"vol1"}, nil)
	volBootCapsAfterComplete("sandbox.resize_boot", "cmd_3", running("sbx_c"))
	volBootCapsAfterComplete("sandbox.create", "cmd_4", map[string]any{"sandboxId": "sbx_c", "state": "failed-start"})
	volBootCapsAfterComplete("sandbox.create", "cmd_5", nil)
	volBootCapsAfterComplete("sandbox.stop", "cmd_6", running("sbx_c"))
	volBootCapsAfterComplete("sandbox.create", "cmd_7", map[string]any{"state": "running"})
	if len(calls.probed) != 0 || len(calls.posted) != 0 {
		t.Fatalf("probed %v posted %v, want nothing", calls.probed, calls.posted)
	}
}

func TestAProbeWithNoAnswerReportsNothing(t *testing.T) {
	calls := stubBootCaps(t, nil, errors.New("vsock: no answer"))
	volBootCapsAfterComplete("sandbox.create", "cmd_8", running("sbx_d"))
	if len(calls.posted) != 0 {
		t.Fatalf("posted %v after a failed probe, want nothing (no evidence either way)", calls.posted)
	}
}

func TestTheCompletionIsPostedBeforeTheGuestIsAskedForCaps(t *testing.T) {
	// handle() needs a real guest to boot, so this pins the order in its source:
	// the caps probe is started only after the completion's send loop, and only
	// as a goroutine. Before, volBootResult ran the probe while building the
	// completion's result.
	body := funcBody(t, srcOf(t, "main.go"), "func handle(ctx context.Context, c hostCommand) {")
	if strings.Contains(body, "volBootResult(") || strings.Contains(body, "volBootCapsFn(") {
		t.Fatal("handle() probes the guest's caps on the completion's path again")
	}
	send := strings.Index(body, "cerr := postCompleteWithRetry(post, time.Sleep)")
	probe := strings.Index(body, "go volBootCapsAfterComplete(c.Op, c.ID, stateUpdate)")
	if send < 0 || probe < 0 {
		t.Fatalf("send loop at %d, caps probe at %d: both must exist", send, probe)
	}
	if probe < send {
		t.Fatal("the caps probe starts before the completion is sent")
	}
}
