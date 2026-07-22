package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestStopIdempotentNotRunning proves a sandbox.stop on a box that isn't running
// on this host (not in the vms map AND no live api.sock on disk) is an idempotent
// no-op — pauseAndSave returns the errAlreadyStopped sentinel rather than an
// opaque hard error. The stop handler unwraps this to report state='stopped'
// WITHOUT emitting cmd_failed / 'not running on this host' host_events, which
// previously spammed every time the reconciler auto-stopped a drifted
// (deleted-but-'stopped') row or a duplicate stop landed.
func TestStopIdempotentNotRunning(t *testing.T) {
	// Point dataRoot at an empty temp dir so no jaildir / api.sock exists for
	// the sandbox → recoverOneFromDisk fails with "no api.sock", the not-running
	// path we want to prove is a no-op.
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	// Sanity: the sandbox has no jaildir.
	id := "sbx_notrunning_test"
	if _, err := os.Stat(filepath.Join(dataRoot, "vms", id)); !os.IsNotExist(err) {
		t.Fatalf("precondition: jaildir must not exist")
	}

	err := pauseAndSave(id)
	if err == nil {
		t.Fatalf("expected errAlreadyStopped sentinel, got nil")
	}
	if !errors.Is(err, errAlreadyStopped) {
		t.Fatalf("expected errors.Is(err, errAlreadyStopped) for a not-running box; got %v", err)
	}
}

// TestStopWedgedNotNoOp proves the no-op only applies when the VM is GENUINELY
// gone (no api.sock). A jaildir with an api.sock present but an unresponsive CH
// (ch-remote can't talk to it) is a WEDGED VM — a real failure that must surface
// (so the reconciler's stuck-'stopping' backstop can force-kill it), NOT get
// silently marked 'stopped'. Here the api.sock file exists but nothing listens,
// so recovery fails WITH the socket present → hard error, not the sentinel.
func TestStopWedgedNotNoOp(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_wedged_test"
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		t.Fatalf("mkdir jail: %v", err)
	}
	// Create a bare api.sock FILE (not a live listening socket) so os.Stat finds
	// it but ch-remote fails → the "present but recovery failed" branch.
	if err := os.WriteFile(filepath.Join(jail, "api.sock"), []byte{}, 0o600); err != nil {
		t.Fatalf("write api.sock: %v", err)
	}

	err := pauseAndSave(id)
	if err == nil {
		t.Fatalf("expected a hard error for a wedged (api.sock-present) box, got nil")
	}
	if errors.Is(err, errAlreadyStopped) {
		t.Fatalf("a wedged VM (api.sock present) must NOT be treated as already-stopped; got %v", err)
	}
}

// TestStopSentinelDistinctFromGenericError guards that errAlreadyStopped is a
// dedicated sentinel value (not a fresh error each call), so errors.Is in the
// stop handler reliably matches it. A regression that rebuilt the error inline
// would silently turn every not-running stop back into a cmd_failure.
func TestStopSentinelDistinctFromGenericError(t *testing.T) {
	if errAlreadyStopped == nil {
		t.Fatalf("errAlreadyStopped sentinel must be defined")
	}
	if errors.Is(errors.New("some other error"), errAlreadyStopped) {
		t.Fatalf("unrelated errors must NOT match the sentinel")
	}
}
