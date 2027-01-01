package main

import (
	"bytes"
	"log"
	"strings"
	"sync"
	"testing"
	"time"
)

// A start that waits for the sandbox's lifecycle fence says so, and for how long: a stop
// can hold it for minutes (prod 2026-10-16).

// captureReapLog swaps the standard logger's output for the test's duration.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

func captureReapLog(t *testing.T) *lockedBuffer {
	t.Helper()
	buf := &lockedBuffer{}
	prev := log.Writer()
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return buf
}

func TestStartWaitingForTheLifecycleFenceIsNeverSilent(t *testing.T) {
	const id = "sbx_fence_wait_test"
	buf := captureReapLog(t)
	old := snapLifecycleWaitLogEvery
	snapLifecycleWaitLogEvery = 40 * time.Millisecond
	t.Cleanup(func() { snapLifecycleWaitLogEvery = old })

	holder := getSnapStagingLock(id)
	holder.Lock() // a stop that holds the fence
	got := make(chan func(), 1)
	go func() { got <- lockSnapLifecycleLogged(id, "start") }()

	time.Sleep(150 * time.Millisecond)
	select {
	case <-got:
		t.Fatal("the start took a fence another holder still has")
	default:
	}
	out := buf.String()
	if !strings.Contains(out, id+": start waits for the snapshot lifecycle fence") {
		t.Fatalf("no log line when the start began waiting; log was:\n%s", out)
	}
	if !strings.Contains(out, "start STILL waiting for the snapshot lifecycle fence") {
		t.Fatalf("no periodic line while the start kept waiting; log was:\n%s", out)
	}

	holder.Unlock()
	select {
	case unlock := <-got:
		unlock()
	case <-time.After(2 * time.Second):
		t.Fatal("the start never took the fence after it was released")
	}
	if !strings.Contains(buf.String(), id+": start got the snapshot lifecycle fence after") {
		t.Fatalf("no line naming how long the start waited; log was:\n%s", buf.String())
	}
}

func TestStartTakesAFreeLifecycleFenceWithoutALogLine(t *testing.T) {
	const id = "sbx_fence_free_test"
	buf := captureReapLog(t)
	unlock := lockSnapLifecycleLogged(id, "start")
	unlock()
	if strings.Contains(buf.String(), id) {
		t.Fatalf("an uncontended fence logged: %s", buf.String())
	}
}
