package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The control plane's re-push request (snappush_repush.go) must answer
// "nothing to push" as a completed command, fail only on a bad request, and
// reach the real push path when there is an image.

func repushJail(t *testing.T, id string, memory bool) {
	t.Helper()
	d := filepath.Join(dataRoot, "vms", id, "stop-snap")
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "stop-meta.json"), []byte(`{"ip":"10.42.9.9"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if memory {
		if err := os.WriteFile(filepath.Join(d, "memory-ranges"), []byte("ram"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

const stopCmd = "cmd_01M2NVK4SPPWQZ21JY76Z57HN4"

func TestRepushRefusesAMalformedToken(t *testing.T) {
	withRetryDataRoot(t)
	if _, _, err := repushStopSnap("sbx_repush_tok", "not-a-token"); err == nil {
		t.Fatal("a token the control plane would reject must fail the request, not push")
	}
}

func TestRepushAnswersNothingToPushAsACompletion(t *testing.T) {
	withRetryDataRoot(t)
	pushed, reason, err := repushStopSnap("sbx_repush_none", stopCmd)
	if err != nil || pushed || !strings.Contains(reason, "no stop-snap") {
		t.Fatalf("no jail: want (false, no stop-snap, nil) got (%v,%q,%v)", pushed, reason, err)
	}
	repushJail(t, "sbx_repush_disk", false)
	pushed, reason, err = repushStopSnap("sbx_repush_disk", stopCmd)
	if err != nil || pushed || !strings.Contains(reason, "disk-only") {
		t.Fatalf("disk-only stop: want (false, disk-only, nil) got (%v,%q,%v)", pushed, reason, err)
	}
	repushJail(t, "sbx_repush_run", true)
	vmsMu.Lock()
	vms["sbx_repush_run"] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, "sbx_repush_run"); vmsMu.Unlock() })
	pushed, reason, err = repushStopSnap("sbx_repush_run", stopCmd)
	if err != nil || pushed || !strings.Contains(reason, "running") {
		t.Fatalf("running box: want (false, running, nil) got (%v,%q,%v)", pushed, reason, err)
	}
}

func TestRepushReachesThePushPathWhenThereIsAnImage(t *testing.T) {
	withRetryDataRoot(t)
	const id = "sbx_repush_go"
	repushJail(t, id, true)
	prev := s3Client
	s3Client = nil // the push path declines → the only way out is errSnapPushDisabled
	t.Cleanup(func() { s3Client = prev })
	_, _, err := repushStopSnap(id, stopCmd)
	if !errors.Is(err, errSnapPushDisabled) {
		t.Fatalf("with an image on disk the request must reach the fenced push path; got %v", err)
	}
	// The lock must not be left held when the push path declines.
	mu := getSnapUploadLock(id)
	if !mu.TryLock() {
		t.Fatal("snapUploadLock leaked after the push path declined")
	}
	mu.Unlock()
	fence := getSnapStagingLock(id)
	if !fence.TryLock() {
		t.Fatal("the lifecycle lock leaked after the push path declined")
	}
	fence.Unlock()
}

func TestRepushIsWiredAndAdvertised(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	if !strings.Contains(s, `case "sandbox.push_snap":`) {
		t.Fatal("the dispatcher no longer handles sandbox.push_snap")
	}
	if !strings.Contains(s, `body["snapRepushV"] = snapRepushWireVersion`) {
		t.Fatal("the HEARTBEAT body no longer advertises snapRepushV (the register body is not what the control plane reads) — it would never send a re-push")
	}
}

// A re-push that queued behind a start must re-check under the lifecycle lock:
// the start consumed the memory image (disk_only) while the push waited, so
// the pair on disk is no longer a memory capture and must not be published.
func TestRepushQueuedBehindAResumeDoesNotPushTheConsumedImage(t *testing.T) {
	withRetryDataRoot(t)
	const id = "sbx_repush_consumed"
	repushJail(t, id, true)
	prev := s3Client
	s3Client = nil // were the push path reached, the result would be errSnapPushDisabled
	t.Cleanup(func() { s3Client = prev })

	unlock := lockSnapLifecycle(id) // a start holds the lifecycle lock
	type res struct {
		pushed bool
		reason string
		err    error
	}
	done := make(chan res, 1)
	go func() {
		p, r, e := repushStopSnap(id, stopCmd)
		done <- res{p, r, e}
	}()
	// Wait until the re-push holds the upload lock and is parked on the fence.
	mu := getSnapUploadLock(id)
	for i := 0; ; i++ {
		if !mu.TryLock() {
			break
		}
		mu.Unlock()
		if i > 5000 {
			t.Fatal("re-push never took the upload lock")
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := consumeStopSnapMemoryImage(filepath.Join(dataRoot, "vms", id, "stop-snap")); err != nil {
		t.Fatal(err)
	}
	unlock()
	r := <-done
	if r.err != nil || r.pushed || !strings.Contains(r.reason, "disk-only") {
		t.Fatalf("consumed image: want (false, disk-only, nil) got (%v,%q,%v)", r.pushed, r.reason, r.err)
	}
	if !mu.TryLock() {
		t.Fatal("snapUploadLock leaked")
	}
	mu.Unlock()
	fence := getSnapStagingLock(id)
	if !fence.TryLock() {
		t.Fatal("lifecycle lock leaked")
	}
	fence.Unlock()
}

func TestLocalCapturePushabilityFollowsIdentity(t *testing.T) {
	withRetryDataRoot(t)
	const id = "sbx_repush_ident"
	repushJail(t, id, true)
	jail := filepath.Join(dataRoot, "vms", id)
	snapDir := filepath.Join(jail, "stop-snap")
	if ok, why := localCaptureStillPushable(jail, stopCmd); !ok {
		t.Fatalf("a memory capture without a marker is pushable, got %q", why)
	}
	if err := writeLocalStopCapture(snapDir, stopCmd); err != nil {
		t.Fatal(err)
	}
	if ok, why := localCaptureStillPushable(jail, stopCmd); !ok {
		t.Fatalf("the marked capture is pushable under its own token, got %q", why)
	}
	if ok, _ := localCaptureStillPushable(jail, "cmd_01M2NVK4SPPWQZ21JY76Z57HN5"); ok {
		t.Fatal("a token naming a different capture must not publish this pair")
	}
	if err := os.WriteFile(snapshotRestoreJournalPath(jail), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if ok, _ := localCaptureStillPushable(jail, stopCmd); ok {
		t.Fatal("a pair owned by an in-flight restore must not be pushed")
	}
	_ = os.Remove(snapshotRestoreJournalPath(jail))
	if _, err := consumeStopSnapMemoryImage(snapDir); err != nil {
		t.Fatal(err)
	}
	if ok, why := localCaptureStillPushable(jail, stopCmd); ok || !strings.Contains(why, "disk-only") {
		t.Fatalf("a consumed image must not be pushed, got (%v,%q)", ok, why)
	}
}
