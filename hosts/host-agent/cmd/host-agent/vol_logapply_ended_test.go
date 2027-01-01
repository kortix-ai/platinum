package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A change-log apply whose sandbox is reaped (or stopped, or deleted) while
// the run waits or applies finds no guest to dial: its vsock socket went with
// the VM. That is the mount ending under the run, not a failure, and it must
// not page (prod node-1 2026-10-16, a stale reap of
// sbx_01M53HMXJ4S45N248RNDFAD6JR under a 40 s logapply). The same dial
// failure on a sandbox still running here stays a failure.
func TestVolLogApplyMountEndedIsNotAFailure(t *testing.T) {
	const sbx, mount = "sbx_logended", "vm_logended"
	prevRoot := dataRoot
	dataRoot = t.TempDir() // no vms/<sbx>/vsock.sock: the VM is gone
	t.Cleanup(func() { dataRoot = prevRoot })

	st := volimg.NewMemStore()
	idx := viewTestIndex(t, st, map[string][16]byte{"gone.txt": viewTestVid(1)})
	gw, err := volgw.New(volgw.Config{Store: st, ScratchDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}

	// The control plane serves one removal another mount logged.
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/mounts/"+mount+"/log") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		page := volLogPage{Last: 1}
		if r.URL.Query().Get("after") == "0" {
			page.Entries = []volLogEntry{{Seq: 1, Path: "gone.txt", Op: "del", BaseVid: volimg.VidString(viewTestVid(1)), MountID: "vm_writer"}}
		}
		_ = json.NewEncoder(w).Encode(page)
	}))
	t.Cleanup(cp.Close)
	prevCP := cpURL
	cpURL = cp.URL
	t.Cleanup(func() { cpURL = prevCP })

	// vold still serves the mount: the reap kills the VM before it closes it.
	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/mounts/"+mount) {
			mi := vold.MountInfo{MountPath: "/mnt/drive"}
			mi.MountID, mi.SandboxID, mi.Generation, mi.OrgID, mi.VolumeID = mount, sbx, 1, "org", "vol_logended"
			mi.BaseRef = vold.CommitRef{CommitID: "vc_base", IndexSha: idx.Sha}
			_ = json.NewEncoder(w).Encode(mi)
			return
		}
		_, _ = w.Write([]byte(`{}`))
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })

	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()
	prevGW := volGW.Swap(gw)
	t.Cleanup(func() {
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volGW.Store(prevGW)
		vmsMu.Lock()
		delete(vms, sbx)
		vmsMu.Unlock()
		volLogMu.Lock()
		delete(volLogCursors, mount)
		delete(volLogPending, mount)
		volLogMu.Unlock()
	})

	run := func() (any, string) {
		volLogMu.Lock()
		delete(volLogCursors, mount)
		delete(volLogPending, mount)
		volLogMu.Unlock()
		payload, _ := json.Marshal(map[string]any{"sandboxId": sbx, "mountId": mount, "from": 1})
		res, msg, ok := handleVolCommand(context.Background(), hostCommand{ID: "cmd_test", Op: "volume.logapply", Payload: payload})
		if !ok {
			t.Fatal("volume.logapply was not handled")
		}
		return res, msg
	}

	// Still running here: the dead socket is a real failure.
	vmsMu.Lock()
	vms[sbx] = &vmEntry{}
	vmsMu.Unlock()
	if res, msg := run(); !strings.Contains(msg, "vsock") || isVolumeSubjectGone("volume.logapply", res) {
		t.Fatalf("a dead guest on a running sandbox = %q (%v), want the dial failure", msg, res)
	}

	// Reaped: the VM left the vms map, then its socket went with it.
	vmsMu.Lock()
	delete(vms, sbx)
	vmsMu.Unlock()
	res, msg := run()
	if !isVolumeSubjectGone("volume.logapply", res) {
		t.Fatalf("a log apply under a reaped sandbox = %q (%v), want code mount_gone (no page)", msg, res)
	}
	volLogMu.Lock()
	_, pending := volLogPending[mount]
	volLogMu.Unlock()
	if pending {
		t.Fatal("the ended mount's deferred entries were kept")
	}
}
