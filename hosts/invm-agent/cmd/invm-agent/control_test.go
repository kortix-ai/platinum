package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestAgentMemoryLockOverlapsPreparationButJoins(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	finished := make(chan struct{})
	wait := startAgentMemoryLock(func() {
		close(started)
		<-release
		close(finished)
	})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("lock worker did not start independently of preparation")
	}
	// Preparation can reach its barrier while the lock is still in flight.
	joined := make(chan struct{})
	go func() {
		wait()
		close(joined)
	}()
	select {
	case <-joined:
		t.Fatal("readiness barrier returned before page locking completed")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	select {
	case <-joined:
	case <-time.After(5 * time.Second):
		t.Fatal("completed page locking did not release readiness")
	}
	select {
	case <-finished:
	default:
		t.Fatal("barrier did not synchronize with lock completion")
	}
	// A closed-channel barrier also permits subsequent waits.
	wait()
}

func TestMainLocksBeforeReadinessIncludingAdoptedListener(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	s = s[strings.Index(s, "func main() {"):strings.Index(s, "// coldListen is")]
	// Source contract for the wiring: helpers remain before side effects,
	// either listener path joins, and no readiness/accept can precede it.
	last := -1
	for _, marker := range []string{
		"maybeRunPlatformBoot()", "maybePrintVersion()", "maybeRunVolHelper()",
		"maybeRunModprobe()", "maybeRunLegacyEntry()", "handleJobControlSignals()",
		"waitMemoryLock := startAgentMemoryLock(lockAgentMemory)", "fixLoginEnv()",
		"adoptHandoff()", "l = coldListen()", "defer l.Close()", "waitMemoryLock()",
		"[invm-agent] ready on vsock:", "l.Accept()",
	} {
		i := strings.Index(s, marker)
		if i <= last {
			t.Fatalf("missing or out-of-order startup step %q", marker)
		}
		last = i
	}
	if strings.Count(s, "waitMemoryLock()") != 1 {
		t.Fatal("both listener paths must share exactly one readiness barrier")
	}
}
