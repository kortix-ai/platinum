package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// An attach whose credential was removed between its sharedfsEnsureCred and
// its client's start (the stop of the volume's previous client removes it:
// an attach that came in during that stop waited on sharedfsMu with the file
// already checked) ensures it again before the start, so the client does not
// start with no credential, be refused at its hello and leave the attach
// waiting for the supervisor's next start. While the control plane issues
// none, a client still starts without one.
func TestSharedfsReadyRestoresACredentialAStopRemovedBeforeTheStart(t *testing.T) {
	const vol, sbx = "vol_credgone", "sbx_CREDGONE"
	sharedfsLoopRig(t, true, "sleep")
	var issue atomic.Bool
	issue.Store(true)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !issue.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		var b struct{ VolumeIds []string }
		json.NewDecoder(r.Body).Decode(&b)
		creds := []map[string]any{}
		for _, v := range b.VolumeIds {
			creds = append(creds, map[string]any{"volumeId": v, "mode": "rw", "token": fakeSharedfsCred("rw", time.Now().Unix(), time.Now().Add(10*time.Minute).Unix(), "n")})
		}
		json.NewEncoder(w).Encode(map[string]any{"credentials": creds})
	}))
	defer cp.Close()
	cpURL = cp.URL
	prevGap := sharedfsReadyGap
	t.Cleanup(func() { sharedfsReadyGap = prevGap; sharedfsStop(vol) })
	if err := os.MkdirAll(jailDirFor(sbx), 0o700); err != nil {
		t.Fatal(err)
	}
	volShareSet(sbx, []volShareAtt{{AttachmentID: "vm_1", VolumeID: vol, MountPath: "/data", Kind: sharedfsKind}})
	ready := func() {
		t.Helper()
		// The fake client never mounts: the wait ends at the deadline.
		ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
		defer cancel()
		var ce *vold.CodedError
		if err := sharedfsReady(ctx, vol); err != nil && !(errors.As(err, &ce) && ce.Code == "sharedfs_not_mounted") {
			t.Fatalf("sharedfsReady: %v", err)
		}
	}

	sharedfsReadyGap = func() { os.Remove(sharedfsCredFile(vol)) }
	ready()
	if sharedfsAlive(vol) == 0 {
		t.Fatal("no client started")
	}
	if _, err := os.Stat(sharedfsCredFile(vol)); err != nil {
		t.Fatalf("the client started with no credential file: a stop removed it after the attach ensured it (%v)", err)
	}

	// The control plane issues none: the client starts without one, as before.
	sharedfsStop(vol)
	issue.Store(false)
	sharedfsReadyGap = func() {}
	ready()
	if sharedfsAlive(vol) == 0 {
		t.Fatal("with the control plane issuing no credential, no client started")
	}
	if _, err := os.Stat(sharedfsCredFile(vol)); err == nil {
		t.Fatal("a credential file with the control plane issuing none")
	}
}
