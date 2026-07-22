package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// captured is one /commands/complete body the fake CP received.
type completedCmd struct {
	CommandID    string         `json:"commandId"`
	Status       string         `json:"status"`
	ErrorMessage string         `json:"errorMessage"`
	Result       map[string]any `json:"result"`
}

// fakeCP stands up an httptest server that records every /commands/complete POST and
// returns 200. Returns the server + a thread-safe getter for the captured bodies.
func fakeCP(t *testing.T) (*httptest.Server, func() []completedCmd) {
	t.Helper()
	var mu sync.Mutex
	var got []completedCmd
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/hosts/host_test/commands/complete" {
			b, _ := io.ReadAll(r.Body)
			var c completedCmd
			_ = json.Unmarshal(b, &c)
			mu.Lock()
			got = append(got, c)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	}))
	return srv, func() []completedCmd {
		mu.Lock()
		defer mu.Unlock()
		out := make([]completedCmd, len(got))
		copy(out, got)
		return out
	}
}

// withTestEnv points dataRoot at a temp dir and cpURL/hostID at the fake CP, restoring
// them after the test.
func withTestEnv(t *testing.T, cpBase string) {
	t.Helper()
	prevData, prevURL, prevHost, prevKey := dataRoot, cpURL, hostID, hostKey
	dataRoot = t.TempDir()
	cpURL = cpBase
	hostID = "host_test"
	hostKey = "test-key"
	t.Cleanup(func() { dataRoot, cpURL, hostID, hostKey = prevData, prevURL, prevHost, prevKey })
}

// TestReconcileMarksOrphanedBuildFailed is the load-bearing proof for the fix: a
// build marker left on disk by a killed agent → reconcile posts status='failed' with
// the templateId (so the CP terminalizes the template) and removes the marker.
func TestReconcileMarksOrphanedBuildFailed(t *testing.T) {
	srv, captured := fakeCP(t)
	defer srv.Close()
	withTestEnv(t, srv.URL)

	tplID := "tpl_zombie_123"
	c := hostCommand{ID: "cmd_orphan_build", Op: "template.build_from_spec"}
	writeInflightMarker(c, tplID)

	// The marker must exist (simulating an agent that died before removeInflightMarker).
	mp := markerPath(c.ID)
	if _, err := os.Stat(mp); err != nil {
		t.Fatalf("marker not written: %v", err)
	}

	reconcileOrphanedCommands()

	// The CP got exactly one failed completion for this command, carrying the tpl id.
	got := captured()
	if len(got) != 1 {
		t.Fatalf("want 1 completion, got %d: %+v", len(got), got)
	}
	c0 := got[0]
	if c0.CommandID != c.ID {
		t.Fatalf("commandId = %q, want %q", c0.CommandID, c.ID)
	}
	if c0.Status != "failed" {
		t.Fatalf("status = %q, want failed", c0.Status)
	}
	if c0.ErrorMessage == "" {
		t.Fatalf("errorMessage empty; want a restart reason")
	}
	if c0.Result == nil || c0.Result["templateId"] != tplID {
		t.Fatalf("result.templateId = %v, want %q (needed for the CP to fail the template)", c0.Result, tplID)
	}

	// The marker must be gone so it never re-fires on a later restart.
	if _, err := os.Stat(mp); !os.IsNotExist(err) {
		t.Fatalf("marker not removed after reconcile (err=%v)", err)
	}
}

// TestReconcileMarksOrphanedArchiveFailed proves the fix covers the whole class:
// sandbox.archive orphans the same way and is terminalized WITHOUT a stateUpdate
// (the CP's reconcileStuckArchive converges the sandbox off the terminal command).
func TestReconcileMarksOrphanedArchiveFailed(t *testing.T) {
	srv, captured := fakeCP(t)
	defer srv.Close()
	withTestEnv(t, srv.URL)

	sbx := "sbx_archive_zombie"
	c := hostCommand{ID: "cmd_orphan_archive", Op: "sandbox.archive", SandboxID: &sbx}
	writeInflightMarker(c, "")

	reconcileOrphanedCommands()

	got := captured()
	if len(got) != 1 || got[0].Status != "failed" || got[0].CommandID != c.ID {
		t.Fatalf("archive orphan not marked failed: %+v", got)
	}
	// Archive failures must NOT carry a templateId result.
	if got[0].Result != nil {
		if _, ok := got[0].Result["templateId"]; ok {
			t.Fatalf("archive completion should not carry a templateId: %+v", got[0].Result)
		}
	}
}

// TestRemoveMarkerPreventsReconcile proves the happy path: a command that completed
// normally (marker removed) is NOT reaped on the next startup.
func TestRemoveMarkerPreventsReconcile(t *testing.T) {
	srv, captured := fakeCP(t)
	defer srv.Close()
	withTestEnv(t, srv.URL)

	c := hostCommand{ID: "cmd_completed_ok", Op: "template.build_from_image"}
	writeInflightMarker(c, "tpl_ok")
	removeInflightMarker(c) // op finished cleanly

	reconcileOrphanedCommands()

	if got := captured(); len(got) != 0 {
		t.Fatalf("a completed command must not be reaped, got %d completions: %+v", len(got), got)
	}
}

// TestNonReconcilableOpsWriteNoMarker proves interactive/short ops (create, exec, …)
// are NOT tracked — they don't zombie the same way and would add noise.
func TestNonReconcilableOpsWriteNoMarker(t *testing.T) {
	withTestEnv(t, "http://unused")
	for _, op := range []string{"sandbox.create", "sandbox.exec", "sandbox.stop", "template.build_cancel"} {
		c := hostCommand{ID: "cmd_" + op, Op: op}
		writeInflightMarker(c, "tpl_x")
		if _, err := os.Stat(markerPath(c.ID)); !os.IsNotExist(err) {
			t.Fatalf("op %q should not write a marker (err=%v)", op, err)
		}
	}
	// And the marker dir shouldn't even exist.
	if _, err := os.Stat(inflightMarkerDir()); !os.IsNotExist(err) {
		t.Fatalf("no marker dir should be created for non-reconcilable ops")
	}
}

// TestReconcileEmptyDirIsNoop proves a fresh host (no markers) doesn't error or POST.
func TestReconcileEmptyDirIsNoop(t *testing.T) {
	srv, captured := fakeCP(t)
	defer srv.Close()
	withTestEnv(t, srv.URL)
	reconcileOrphanedCommands() // dir absent
	if got := captured(); len(got) != 0 {
		t.Fatalf("empty-dir reconcile must be a no-op, got %+v", got)
	}
	// Also tolerate an empty-but-present dir.
	_ = os.MkdirAll(inflightMarkerDir(), 0o755)
	reconcileOrphanedCommands()
	if got := captured(); len(got) != 0 {
		t.Fatalf("empty dir reconcile must be a no-op, got %+v", got)
	}
}

// TestMarkerPathSanitizesSeparators guards against a crafted commandId escaping the
// marker dir.
func TestMarkerPathSanitizesSeparators(t *testing.T) {
	withTestEnv(t, "http://unused")
	p := markerPath("../../etc/passwd")
	if dir := filepath.Dir(p); dir != inflightMarkerDir() {
		t.Fatalf("markerPath escaped the marker dir: %q (dir=%q)", p, dir)
	}
}
