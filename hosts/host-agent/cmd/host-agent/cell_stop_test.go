package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestCellStopRunsTheTemplatesHandoffWithItsGrace(t *testing.T) {
	var gotCmd []string
	var gotTimeout time.Duration
	old := cellStopExec
	t.Cleanup(func() { cellStopExec = old })
	cellStopExec = func(_ string, cmd []string, timeout time.Duration) (any, error) {
		gotCmd, gotTimeout = cmd, timeout
		return map[string]any{"exit_code": 0, "stdout": "[stop] every node handed off and exited in 3s"}, nil
	}
	stopCellGracefully("sbx_A")
	line := strings.Join(gotCmd, " ")
	if !strings.Contains(line, "exec /usr/local/bin/celld-stop 45 preserve") || !strings.Contains(line, "|| exit 127") {
		t.Fatalf("command %q", line)
	}
	// The exec must outlive the script's own grace, or the host cuts off a
	// handoff that is inside its budget and reports it as a timeout.
	if gotTimeout <= cellStopGrace {
		t.Fatalf("exec timeout %s does not cover the %s grace", gotTimeout, cellStopGrace)
	}
	// celld's own shutdown budget is 40 s; a grace below it truncates handoffs.
	if cellStopGrace <= 40*time.Second {
		t.Fatalf("grace %s is inside celld's CELLD_SHUTDOWN_TOTAL_MS", cellStopGrace)
	}
}

// Never fatal: an unreachable guest, an old template, a slow handoff — the stop
// goes on in every case, because celld recovers from a crash-stop by design.
func TestCellStopNeverBlocksTheStop(t *testing.T) {
	old := cellStopExec
	t.Cleanup(func() { cellStopExec = old })
	for _, f := range []func(string, []string, time.Duration) (any, error){
		func(string, []string, time.Duration) (any, error) {
			return nil, errors.New("vsock: connection refused")
		},
		func(string, []string, time.Duration) (any, error) { return map[string]any{"exit_code": 127}, nil },
		func(string, []string, time.Duration) (any, error) {
			return map[string]any{"exit_code": 1, "stdout": "still running"}, nil
		},
		func(string, []string, time.Duration) (any, error) { return "not a map", nil },
	} {
		cellStopExec = f
		stopCellGracefully("sbx_A") // must return, must not panic
	}
}

// The handoff belongs on the cell branch of the stop, BEFORE stopDiskOnly syncs
// and kills the VM — after it there is nothing left to hand off.
func TestCellStopRunsBeforeTheDiskOnlyStop(t *testing.T) {
	src := srcOf(t, "pause.go")
	branch := strings.Index(src, "if stopsDiskOnly(sandboxID) {")
	if branch < 0 {
		t.Fatal("cell stop branch not found")
	}
	block := src[branch:]
	block = block[:strings.Index(block, "\n\t}\n")]
	handoff := strings.Index(block, "stopCellGracefully(sandboxID)")
	stop := strings.Index(block, "return stopDiskOnly(")
	if handoff < 0 || stop < 0 || handoff > stop {
		t.Fatalf("stopCellGracefully must run before the disk-only stop (handoff=%d stop=%d)", handoff, stop)
	}
}

// A paired cell hands its cells to the peer that keeps serving; a cell alone
// keeps them for its own restart.
func TestCellStopModeFollowsThePeerGroups(t *testing.T) {
	l2Mu.Lock()
	old := peerGroups
	peerGroups = []peerGroupWire{
		{ID: "g1", Sandboxes: []string{"sbx_A", "sbx_B"}},
		{ID: "g2", Sandboxes: []string{"sbx_LONE"}},
	}
	l2Mu.Unlock()
	t.Cleanup(func() { l2Mu.Lock(); peerGroups = old; l2Mu.Unlock() })
	for id, want := range map[string]string{"sbx_A": "handoff", "sbx_B": "handoff", "sbx_LONE": "preserve", "sbx_C": "preserve"} {
		if got := cellStopMode(id); got != want {
			t.Errorf("%s: mode %s, want %s", id, got, want)
		}
	}
}
