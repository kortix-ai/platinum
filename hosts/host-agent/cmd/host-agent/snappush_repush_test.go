package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
		t.Fatalf("with an image on disk the request must reach startSnapUploadInBackground; got %v", err)
	}
	// The lock must not be left held when the push path declines.
	mu := getSnapUploadLock(id)
	if !mu.TryLock() {
		t.Fatal("snapUploadLock leaked after the push path declined")
	}
	mu.Unlock()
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
