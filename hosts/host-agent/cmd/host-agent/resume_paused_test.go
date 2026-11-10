package main

import (
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// A stop-snapshot resume restores CH paused, so CH's own start-up runs beside
// the sync warm, and the guest is resumed only once the warm is done
// (resumeRestorePaused, pause.go).

func TestResumeRestoreArgLeavesTheVMPausedUnlessTheOldOrderIsAsked(t *testing.T) {
	if a := resumeRestoreArg("/s", true); strings.Contains(a, "resume=true") || !strings.Contains(a, "memory_restore_mode=ondemand") || !strings.HasPrefix(a, "source_url=file:///s") {
		t.Fatalf("paused restore arg %q", a)
	}
	if a := resumeRestoreArg("/s", false); !strings.Contains(a, "resume=true") {
		t.Fatalf("the old order must still let CH start the vCPUs itself: %q", a)
	}
	t.Setenv("PT_RESUME_RESTORE_PAUSED", "")
	if !resumeRestorePaused() {
		t.Fatal("paused restore is the default")
	}
	t.Setenv("PT_RESUME_RESTORE_PAUSED", "0")
	if resumeRestorePaused() {
		t.Fatal("PT_RESUME_RESTORE_PAUSED=0 must give the old order back")
	}
}

func TestResumeAfterWarmRunsTheGuestOnlyOnceTheWarmIsDone(t *testing.T) {
	sock, calls := fakeCHAPI(t, 0, func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) })
	warm := make(chan struct{})
	var mu sync.Mutex
	var order []string
	note := func(s string) { mu.Lock(); order = append(order, s); mu.Unlock() }
	done := make(chan error, 1)
	go func() {
		done <- resumeAfterWarm(sock, warm, func() { note("after-warm") }, func() { note("resume") })
	}()
	time.Sleep(80 * time.Millisecond)
	if n := calls.Load(); n != 0 {
		t.Fatalf("CH saw %d calls while the warm was still running: the guest would fault a cold image", n)
	}
	close(warm)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("resumeAfterWarm: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("resumeAfterWarm did not return after the warm finished")
	}
	if calls.Load() != 1 {
		t.Fatalf("CH saw %d calls, want exactly the one resume", calls.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(order, ",") != "after-warm,resume" {
		t.Fatalf("order %v: the async warm starts, then the resume", order)
	}
}

func TestResumeAfterWarmFailsWhenCHRefusesTheResume(t *testing.T) {
	sock, _ := fakeCHAPI(t, 0, func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte("Error resuming VM: InvalidStateTransition(Created, Running)"))
	})
	warm := make(chan struct{})
	close(warm)
	if err := resumeAfterWarm(sock, warm, nil, nil); err == nil {
		t.Fatal("a VM restored paused that CH refused to resume never runs: that must fail the resume, not wait out guest_ready")
	}
}

func TestResumeAfterWarmTakesAnAlreadyRunningVMAsResumed(t *testing.T) {
	sock, _ := fakeCHAPI(t, 0, func(w http.ResponseWriter) {
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte("Error resuming VM: InvalidStateTransition(Running, Running)"))
	})
	warm := make(chan struct{})
	close(warm)
	if err := resumeAfterWarm(sock, warm, nil, nil); err != nil {
		t.Fatalf("an already-running VM is resumed: %v", err)
	}
}
