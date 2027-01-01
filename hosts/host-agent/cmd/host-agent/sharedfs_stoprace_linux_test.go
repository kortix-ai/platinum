package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// A sandbox registered on the volume after the reconcile read what is wanted,
// and before it stopped the clients nothing named, keeps the client it found:
// the stop re-checks under sharedfsMu (sharedfsStopIfUnwanted). Before, the
// client was stopped under the new attachment's share, which then answered
// ENOTCONN (prod us-east 2026-12-22, issue #4823: a sandbox created on the
// host just as the volume's last one there was deleted lost its write, or
// read a dead share).
func TestSharedfsReconcileKeepsAClientAnAttachmentNamedAfterItsRead(t *testing.T) {
	const vol, first, next = "vol_race", "sbx_RACEA", "sbx_RACEB"
	sharedfsLoopRig(t, true, "sleep")
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
	prevKeep, prevGap := sharedfsKeep, sharedfsReconcileGap
	sharedfsKeep = 0
	t.Cleanup(func() { sharedfsKeep, sharedfsReconcileGap = prevKeep, prevGap })
	attach := func(sbx string) {
		if err := os.MkdirAll(jailDirFor(sbx), 0o700); err != nil {
			t.Fatal(err)
		}
		volShareSet(sbx, []volShareAtt{{AttachmentID: "vm_" + sbx, VolumeID: vol, MountPath: "/data", Kind: sharedfsKind}})
	}

	attach(first)
	sharedfsReconcile()
	pid := sharedfsAlive(vol)
	if pid == 0 {
		t.Fatal("no client for an attached volume")
	}

	// The first sandbox is deleted; the next one registers while the reconcile
	// that saw nothing want the volume is between its read and its stops.
	volShareSet(first, nil)
	sharedfsReconcileGap = func() {
		sharedfsReconcileGap = func() {}
		attach(next)
	}
	sharedfsReconcile()
	if got := sharedfsAlive(vol); got != pid {
		t.Fatalf("the client was stopped under an attachment named before the stop (client %d, was %d)", got, pid)
	}

	// Nothing names it any more: stopped, as before.
	volShareSet(next, nil)
	sharedfsReconcile()
	if got := sharedfsAlive(vol); got > 0 {
		t.Fatalf("the client (pid %d) outlived its last attachment", got)
	}
}
