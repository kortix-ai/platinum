//go:build linux

package vold

import (
	"context"
	"net"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

// /v1/stats took every mount's state lock, which a commit holds across its
// state.json writes; on a loaded disk one of those stalled the whole report
// past the supervisor's 5 s and it restarted a live daemon mid-commit (jang,
// about 20 times in 2.5 h). Now stats answers while a mount's state and
// adoption locks are held, reporting the state last published (the one the
// stalled write is saving) and live counters.
func TestStatsAnswersWhileAMountsStateLockIsHeld(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	if err := m.writeAt(context.Background(), []byte("unsaved"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.publishView()
	m.d.mounts[m.key()] = m

	sock := filepath.Join(t.TempDir(), "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: NewServer(m.d, ServerHooks{Version: "test"})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()
	c := NewClient(sock)

	v0, err := c.VersionInfo(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	// A commit's state write: published as it starts, then stuck under the
	// lock (the adoption lock is held too).
	m.stMu.Lock()
	m.st.LastCommitID = "vc_being_saved"
	if err := m.saveStateLocked(); err != nil {
		m.stMu.Unlock()
		t.Fatal(err)
	}
	m.adoptMu.Lock()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	st, err := c.Stats(ctx)
	cancel()
	vctx, vcancel := context.WithTimeout(context.Background(), 2*time.Second)
	v1, verr := c.VersionInfo(vctx)
	vcancel()
	m.adoptMu.Unlock()
	m.stMu.Unlock()
	if err != nil {
		t.Fatalf("stats while a mount's state lock is held: %v", err)
	}
	if verr != nil {
		t.Fatalf("version while a mount's state lock is held: %v", verr)
	}
	if len(st.Mounts) != 1 {
		t.Fatalf("stats listed %d mounts, want 1", len(st.Mounts))
	}
	mi := st.Mounts[0]
	if !mi.Stale || mi.MountID != m.st.MountID || mi.Generation != m.st.Generation || mi.LastCommitID != "vc_being_saved" {
		t.Fatalf("stats under the lock: %+v, want the published state marked stale", mi)
	}
	if mi.DirtyBytes == 0 || mi.Clean {
		t.Fatalf("stats under the lock lost the live counters: %+v", mi.MountStats)
	}
	if v1.Progress == v0.Progress || st.Progress != v1.Progress {
		t.Fatalf("progress %d -> %d (stats %d): a state write must move it", v0.Progress, v1.Progress, st.Progress)
	}

	// With the lock free the report is current again.
	st, err = c.Stats(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if mi := st.Mounts[0]; mi.Stale || mi.LastCommitID != "vc_being_saved" || mi.UnsavedSince.IsZero() {
		t.Fatalf("stats with the lock free: %+v", mi)
	}
	if info := m.Info(); info.Stale || info.MountID != m.st.MountID {
		t.Fatalf("Info: %+v", info)
	}
}
