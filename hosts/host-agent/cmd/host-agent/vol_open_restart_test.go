package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// restartingOpenDaemon serves open over a unix socket. The first open dies
// with its daemon: the connection is cut mid-call, and the supervisor brings
// up the next daemon (a new pid) after restartAfter. Later opens answer.
func restartingOpenDaemon(t *testing.T, restartAfter time.Duration) *atomic.Int32 {
	t.Helper()
	root, err := os.MkdirTemp("", "ptvr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	prevRoot := dataRoot
	dataRoot = root
	sock := filepath.Join(root, "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	var opens atomic.Int32
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/open" {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		var spec vold.MountSpec
		_ = json.NewDecoder(r.Body).Decode(&spec)
		if opens.Add(1) == 1 {
			// The daemon is killed under the call: the supervisor drops its
			// client, and installs the next daemon's a moment later.
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.Close()
			volClientMu.Lock()
			c := volClientV
			volClientV = nil
			volClientMu.Unlock()
			volDaemonPid.Store(0)
			go func() {
				time.Sleep(restartAfter)
				volDaemonPid.Store(2002)
				volClientMu.Lock()
				volClientV = c
				volClientMu.Unlock()
			}()
			return
		}
		var mi vold.MountInfo
		mi.MountID, mi.Generation = spec.MountID, spec.Generation
		mi.Device = vold.Device{Serial: "s_" + spec.MountID, CHID: "d_" + spec.MountID}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(mi)
	})}
	go func() { _ = srv.Serve(ln) }()
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevPid := volDaemonPid.Load()
	volDaemonPid.Store(1001)
	t.Cleanup(func() {
		_ = srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volDaemonPid.Store(prevPid)
		dataRoot = prevRoot
	})
	return &opens
}

// A daemon restarted under a boot's open (judged wedged, or crashed) does not
// fail the sandbox create: the open is sent once more to the next daemon.
func TestVolPrepareBootOpensAgainOnTheNextDaemon(t *testing.T) {
	opens := restartingOpenDaemon(t, 300*time.Millisecond)
	const sbx = "sbx_openrestart"
	t.Cleanup(func() { volAbortBoot(sbx); volStopHelperListener(sbx); volShareDropSandbox(sbx) })
	if err := volPrepareBoot(context.Background(), sbx, bootMounts("vm_a")); err != nil {
		t.Fatalf("a daemon restart under the open failed the boot: %v", err)
	}
	if n := opens.Load(); n != 2 {
		t.Fatalf("%d opens, want 2 (the one cut, and one on the next daemon)", n)
	}
	volBootMu.Lock()
	disks := volBootDisks[sbx]
	volBootMu.Unlock()
	if len(disks) != 1 || disks[0].Device.Serial != "s_vm_a" {
		t.Fatalf("disks %+v, want vm_a's device from the next daemon", disks)
	}
}

// No next daemon within the wait: the open fails with what cut it, after
// one try only.
func TestVolOpenGivesUpWithoutANextDaemon(t *testing.T) {
	opens := restartingOpenDaemon(t, time.Hour)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	_, err := volOpen(ctx, volClient(), volSpec("sbx_nonext", bootMounts("vm_a")[0]))
	if err == nil || !volDaemonDiedUnder(err) {
		t.Fatalf("err = %v, want the cut connection", err)
	}
	if n := opens.Load(); n != 1 {
		t.Fatalf("%d opens, want 1", n)
	}
}
