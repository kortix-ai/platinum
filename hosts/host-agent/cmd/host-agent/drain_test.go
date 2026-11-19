package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

// A stop picked up in the agent's last second must finish, not die with the
// process. drain waits for the handler; the handler runs on a context SIGTERM
// does not cancel.

func TestDrainWaitsForAnInFlightCommandToFinish(t *testing.T) {
	c := hostCommand{ID: "cmd_drain_1", Op: "sandbox.stop"}
	trackCommandStart(c)
	go func() { time.Sleep(150 * time.Millisecond); trackCommandDone(c) }()
	t0 := time.Now()
	if left := drainInFlightCommands(5 * time.Second); left != 0 {
		t.Fatalf("drain abandoned %d command(s) that finished inside the bound", left)
	}
	if d := time.Since(t0); d < 100*time.Millisecond || d > 3*time.Second {
		t.Fatalf("drain returned after %s; want ~150ms (it must wait, and not longer than needed)", d)
	}
}

func TestDrainIsBoundedAndNamesWhatItAbandons(t *testing.T) {
	c := hostCommand{ID: "cmd_drain_stuck", Op: "sandbox.create"}
	trackCommandStart(c)
	defer trackCommandDone(c)
	t0 := time.Now()
	left := drainInFlightCommands(300 * time.Millisecond)
	if left != 1 {
		t.Fatalf("drain reported %d abandoned, want 1", left)
	}
	if d := time.Since(t0); d > 3*time.Second {
		t.Fatalf("the bound is not a bound: %s", d)
	}
	if s := inFlightCommandSummary(); !strings.Contains(s, "sandbox.create(cmd_drain_stuck") {
		t.Fatalf("the summary must name the op and id: %q", s)
	}
}

func TestTrackDoneIsIdempotent(t *testing.T) {
	c := hostCommand{ID: "cmd_drain_idem", Op: "sandbox.stop"}
	before := activeCmdCount.Load()
	trackCommandStart(c)
	trackCommandDone(c)
	trackCommandDone(c)
	if after := activeCmdCount.Load(); after != before {
		t.Fatalf("count drifted %d -> %d after a double done", before, after)
	}
}

// Source guards: the two lines that make this work must stay where they are.
func TestCommandsRunOffTheShutdownContextAndMainDrains(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	if !strings.Contains(s, "run(context.WithoutCancel(ctx), c)") || !strings.Contains(s, "dispatchHostCommand(ctx, c, hostCommandRunner)") {
		t.Fatal("pollLoop must run command handlers through dispatchHostCommand on context.WithoutCancel(ctx) - on the " +
			"shutdown context a create in flight at SIGTERM fails with 'context canceled' (node-1, 2026-09-15 19:17:56)")
	}
	poll := strings.Index(s, "\tpollLoop(ctx)\n")
	drain := strings.Index(s, "\tdrainInFlightCommands(inflightDrainTimeout)")
	if poll < 0 || drain < 0 || drain < poll {
		t.Fatal("main must call drainInFlightCommands AFTER pollLoop returns, or in-flight stops die with the process")
	}
}

func TestDrainDoesNotWaitForABackup(t *testing.T) {
	c := hostCommand{ID: "cmd_drain_backup", Op: "sandbox.backup"}
	trackCommandStart(c)
	defer trackCommandDone(c)
	start := time.Now()
	left := drainInFlightCommands(5 * time.Second)
	if d := time.Since(start); d > time.Second {
		t.Fatalf("shutdown waited %s for a backup; the host takes no commands while it waits", d)
	}
	if left != 1 {
		t.Fatalf("left = %d, want the backup reported as abandoned", left)
	}
}

func TestDrainStillWaitsForALifecycleCommandBesideABackup(t *testing.T) {
	b := hostCommand{ID: "cmd_drain_bk2", Op: "sandbox.backup"}
	s := hostCommand{ID: "cmd_drain_stop2", Op: "sandbox.stop"}
	trackCommandStart(b)
	trackCommandStart(s)
	defer trackCommandDone(b)
	go func() { time.Sleep(300 * time.Millisecond); trackCommandDone(s) }()
	start := time.Now()
	left := drainInFlightCommands(5 * time.Second)
	if d := time.Since(start); d < 250*time.Millisecond || d > 2*time.Second {
		t.Fatalf("drained in %s; it must wait for the stop (~300 ms) and not for the backup", d)
	}
	if left != 1 {
		t.Fatalf("left = %d, want only the backup abandoned", left)
	}
}
