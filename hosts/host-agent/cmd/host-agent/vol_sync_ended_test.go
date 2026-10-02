package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
)

// A drive sync whose sandbox is deleted (or stopped) before or while it runs
// completes as a no-op: no failed command, so nothing pages. A sync that
// fails on a mount that is still live keeps failing.
func TestVolSyncMountEndedIsNoOp(t *testing.T) {
	const sbx, mount = "sbx_syncended", "vm_syncended"
	var state atomic.Int32 // 0 live, 1 closed, 2 forgotten
	var commitErr atomic.Value
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount):
			if state.Load() == 2 {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"vold: mount not found"}`))
				return
			}
			mi := vold.MountInfo{MountPath: "/mnt/drive"}
			mi.MountID, mi.SandboxID, mi.Generation, mi.Closed = mount, sbx, 1, state.Load() == 1
			_ = json.NewEncoder(w).Encode(mi)
		case strings.HasSuffix(r.URL.Path, "/commit"):
			switch commitErr.Load() {
			case "delete":
				// The sandbox's delete closes the mount while the sync commits.
				state.Store(1)
				w.WriteHeader(http.StatusGone)
				_, _ = w.Write([]byte(`{"error":"vold: mount closed"}`))
			default:
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"s3: put block: 503 slow down"}`))
			}
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevGW := volGW.Swap(&volgw.Gateway{})
	vmsMu.Lock()
	vms[sbx] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volGW.Store(prevGW)
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
	})

	run := func() (any, string) {
		payload, _ := json.Marshal(map[string]string{"sandboxId": sbx, "mountId": mount})
		res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_test", Op: "volume.sync", Payload: payload})
		if !ok {
			t.Fatal("volume.sync was not handled")
		}
		return res, msg
	}
	ended := func(name string) {
		t.Helper()
		res, msg := run()
		if msg != "" {
			t.Fatalf("%s: the sync failed (and would page): %s", name, msg)
		}
		if r, _ := res.(map[string]any); r["skipped"] != "mount_ended" {
			t.Fatalf("%s: result = %v, want skipped=mount_ended", name, res)
		}
	}

	// Queued behind the delete: the mount is closed and flushing, then forgotten.
	state.Store(1)
	ended("closed before the sync ran")
	state.Store(2)
	ended("forgotten before the sync ran")

	// In flight: the delete closes the mount under the sync's commit.
	state.Store(0)
	commitErr.Store("delete")
	ended("closed while the sync ran")

	// A stop took the VM away while vold still serves the mount.
	state.Store(0)
	commitErr.Store("s3")
	vmsMu.Lock()
	delete(vms, sbx)
	vmsMu.Unlock()
	ended("sandbox not running")

	// A real failure on a live mount still fails.
	vmsMu.Lock()
	vms[sbx] = &vmEntry{}
	vmsMu.Unlock()
	if _, msg := run(); !strings.Contains(msg, "slow down") {
		t.Fatalf("a failed commit on a live mount = %q, want the failure", msg)
	}
}
