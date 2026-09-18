package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The retry exists so a failed push cannot strand a memory image on the host
// (snappush_retry.go). These pin: the backoff table and its end; that a retry
// fires only for the SAME capture with nothing running; and the bookkeeping a
// newer stop, a success, and exhaustion each leave behind.

func withRetryDataRoot(t *testing.T) string {
	t.Helper()
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	return dataRoot
}

func writeStopMetaFor(t *testing.T, sandboxID string, mtime time.Time) {
	t.Helper()
	p := stopMetaPath(sandboxID)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(`{"ip":"10.42.9.9"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

func longRetryDelays(t *testing.T) {
	t.Helper()
	prev := snapPushRetryDelays
	snapPushRetryDelays = []time.Duration{time.Hour, time.Hour, time.Hour, time.Hour}
	t.Cleanup(func() { snapPushRetryDelays = prev })
}

func TestSnapPushRetryDelaysBackOffAndThenStop(t *testing.T) {
	want := []time.Duration{2 * time.Minute, 6 * time.Minute, 18 * time.Minute, 54 * time.Minute}
	for i, w := range want {
		d, ok := snapPushRetryDelay(i + 1)
		if !ok || d != w {
			t.Fatalf("attempt %d: got (%s,%v) want (%s,true)", i+1, d, ok, w)
		}
	}
	if _, ok := snapPushRetryDelay(len(want) + 1); ok {
		t.Fatal("an attempt past the table must not be retried — a push that fails for 80 minutes is a host problem, not a tail")
	}
	if _, ok := snapPushRetryDelay(0); ok {
		t.Fatal("attempt 0 is not an attempt")
	}
	t.Setenv("PT_SNAP_PUSH_RETRIES", "0")
	if _, ok := snapPushRetryDelay(1); ok {
		t.Fatal("PT_SNAP_PUSH_RETRIES=0 must disable retries")
	}
}

func TestSnapPushRetryFiresOnlyForTheSameCaptureWithNothingRunning(t *testing.T) {
	withRetryDataRoot(t)
	const id = "sbx_retry_same"
	stamp := time.Now().Add(-10 * time.Minute).Truncate(time.Second)
	writeStopMetaFor(t, id, stamp)

	if ok, why := snapPushRetryStillWanted(id, stamp); !ok {
		t.Fatalf("the capture is unchanged and nothing runs — must retry, got %q", why)
	}
	// A newer stop rewrites the stop-meta: the retry's capture is obsolete.
	writeStopMetaFor(t, id, stamp.Add(time.Minute))
	if ok, why := snapPushRetryStillWanted(id, stamp); ok || why != "a newer stop replaced the capture" {
		t.Fatalf("a rewritten stop-meta must drop the retry, got (%v,%q)", ok, why)
	}
	// Running again: its RAM is live, the image on disk is history.
	writeStopMetaFor(t, id, stamp)
	vmsMu.Lock()
	vms[id] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })
	if ok, why := snapPushRetryStillWanted(id, stamp); ok || why != "the sandbox is running again" {
		t.Fatalf("a running sandbox must drop the retry, got (%v,%q)", ok, why)
	}
	vmsMu.Lock()
	delete(vms, id)
	vmsMu.Unlock()
	// Gone (deleted, migrated, archived): nothing to push.
	if err := os.RemoveAll(filepath.Dir(stopMetaPath(id))); err != nil {
		t.Fatal(err)
	}
	if ok, why := snapPushRetryStillWanted(id, stamp); ok || why != "its stop-snap is gone" {
		t.Fatalf("a missing stop-snap must drop the retry, got (%v,%q)", ok, why)
	}
}

func TestSnapPushRetryBookkeepingPerCapture(t *testing.T) {
	withRetryDataRoot(t)
	longRetryDelays(t)
	const id = "sbx_retry_book"
	t.Cleanup(func() { snapPushRetryForget(id) })
	writeStopMetaFor(t, id, time.Now())
	cause := errors.New("PUT: context deadline exceeded")

	scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_A", cause)
	scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_A", cause)
	if got := snapPushRetryPending(id); got != 2 {
		t.Fatalf("two failures of one capture = attempt 2 pending, got %d", got)
	}
	// A newer stop's push starting supersedes whatever the old capture had pending.
	snapPushRetrySupersede(id, "cmd_B")
	if got := snapPushRetryPending(id); got != 0 {
		t.Fatalf("a newer capture must clear the old retry, got %d pending", got)
	}
	// The same capture starting again (a retry firing) is not a supersede.
	scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_B", cause)
	snapPushRetrySupersede(id, "cmd_B")
	if got := snapPushRetryPending(id); got != 1 {
		t.Fatalf("the same token must keep its count, got %d", got)
	}
	// Success settles it.
	snapPushRetryForget(id)
	if got := snapPushRetryPending(id); got != 0 {
		t.Fatalf("a settled capture must leave nothing behind, got %d", got)
	}
	// Exhaustion: the attempt after the last delay gives up and clears.
	for i := 0; i < len(snapPushRetryDelays); i++ {
		scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_C", cause)
	}
	if got := snapPushRetryPending(id); got != len(snapPushRetryDelays) {
		t.Fatalf("expected %d attempts pending, got %d", len(snapPushRetryDelays), got)
	}
	scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_C", cause)
	if got := snapPushRetryPending(id); got != 0 {
		t.Fatalf("past the table the retry must give up and clear, got %d", got)
	}
}

func TestSnapPushRetryIsNotScheduledWithoutACaptureOnDisk(t *testing.T) {
	withRetryDataRoot(t)
	longRetryDelays(t)
	const id = "sbx_retry_nometa"
	t.Cleanup(func() { snapPushRetryForget(id) })
	scheduleSnapPushRetry(id, filepath.Join(dataRoot, "vms", id), "cmd_D", errors.New("boom"))
	if got := snapPushRetryPending(id); got != 0 {
		t.Fatalf("no stop-meta on disk means nothing to push later, got %d pending", got)
	}
}

// The failure branches of the push goroutine all hand off to the scheduler —
// pinned by source so a refactor cannot quietly drop one of them back to
// "give up until the next stop".
func TestEveryPushFailureBranchSchedulesARetry(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	for _, marker := range []string{
		`clearStaleSnapRefs(sandboxID, "the staging clone failed", token)`,
		`clearStaleSnapRefs(sandboxID, "the upload never left the push queue", token)`,
		`clearStaleSnapRefs(sandboxID, "the upload failed", token)`,
		`clearStaleSnapRefs(sandboxID, "the upload was partial", token)`,
		`snap→S3 uploaded OK but CP POST failed`,
	} {
		i := strings.Index(s, marker)
		if i < 0 {
			t.Fatalf("marker %q not found in pause.go", marker)
		}
		window := s[i:min(len(s), i+400)]
		if strings.Index(window, "scheduleSnapPushRetry(") < 0 {
			t.Fatalf("failure branch %q no longer schedules a retry", marker)
		}
	}
	if strings.Index(s, "snapPushRetryForget(sandboxID)") < 0 {
		t.Fatal("a successful push must settle the retry bookkeeping")
	}
	if strings.Index(s, "snapPushRetrySupersede(sandboxID, token)") < 0 {
		t.Fatal("a new push must supersede a pending retry for an older capture")
	}
}
