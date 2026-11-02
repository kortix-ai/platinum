package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A mount whose volume was deleted while it was attached has nothing left to
// save; its close answers dropped with code volume_deleted. The detach and the
// stop (volCloseAll) reported it unflushed, a row nothing ever ended: the
// control plane counted it as data stranded on this host for as long as the
// row lived, and the detach answered a retryable commit_failed. Both now end
// the row (failed, volume_deleted).
func TestVolDeletedMountClosesAsEnded(t *testing.T) {
	const sbx, mount = "sbx_voldeleted", "vm_voldeleted"
	const why = "volume vol_x was deleted while mount vm_voldeleted generation 1 was attached"
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mi := vold.MountInfo{MountPath: "/data", VolumeID: "vol_x", OrgID: "org"}
	// Its VM is still up (the sandbox is not in vms here, so no guest is dialed).
	mi.MountID, mi.SandboxID, mi.Generation, mi.Unflushed, mi.VolumeDeleted = mount, sbx, 1, true, true
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		p := strings.TrimPrefix(r.URL.Path, "/v1/")
		switch {
		case p == "mounts" && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode([]vold.MountInfo{mi})
		case p == "mounts/"+mount && r.Method == http.MethodGet:
			_ = json.NewEncoder(w).Encode(mi)
		case p == "mounts/"+mount+"/commit":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"the mount's volume was deleted; its writes can no longer be saved","code":"volume_not_found"}`))
		case p == "mounts/"+mount+"/close":
			_ = json.NewEncoder(w).Encode(vold.CloseResult{Flushed: false, Dropped: why, Code: vold.VolumeDeletedCode})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	var mu sync.Mutex
	var reports []vold.MountReport
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevReport := volReportFn
	volReportFn = func(_ context.Context, id string, r vold.MountReport) error {
		if id == mount {
			mu.Lock()
			reports = append(reports, r)
			mu.Unlock()
		}
		return nil
	}
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volReportFn = prevReport
		volKnownMu.Lock()
		delete(volKnown, sbx)
		volKnownMu.Unlock()
	})
	last := func() vold.MountReport {
		mu.Lock()
		defer mu.Unlock()
		if len(reports) == 0 {
			t.Fatal("no mount report")
		}
		r := reports[len(reports)-1]
		reports = nil
		return r
	}
	ended := func(what string, r vold.MountReport) {
		t.Helper()
		if r.State != "failed" || r.Code != vold.VolumeDeletedCode || r.Error == "" {
			t.Fatalf("%s of a mount whose volume was deleted reported %+v, want failed/%s with why", what, r, vold.VolumeDeletedCode)
		}
	}

	// A detach of it goes through: nothing is left to commit.
	payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount})
	res, err := volCmdUnmount(context.Background(), payload)
	if err != nil {
		t.Fatalf("detach of a mount whose volume was deleted: %v, want it to go through", err)
	}
	if m, _ := res.(map[string]any); m == nil || m["warning"] != why {
		t.Fatalf("detach answered %v, want the dropped warning", res)
	}
	ended("the detach", last())

	// The stop or delete of its sandbox.
	volNoteSandbox(sbx)
	volCloseAll(sbx, false)
	ended("the stop", last())

	// A daemon from before the code still reports a dropped close as before.
	if r := (vold.CloseResult{Dropped: "too large"}).DroppedReport(3); r.State != "unmounted" || r.Code != vold.TreeTooLargeCode || r.Generation != 3 {
		t.Fatalf("a dropped close with no code reported %+v", r)
	}
}
