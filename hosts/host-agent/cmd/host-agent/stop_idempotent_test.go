package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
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

// TestStopWedgedForceKillsAndTerminalizes proves the wedged-CH branch: a jaildir
// with an api.sock present but an unresponsive CH (ch-remote can't talk to it,
// even after retries) is a GENUINELY wedged VM. The old behavior returned a hard
// error and left the box stuck-unstoppable (relying on a CP backstop that just
// re-enqueued the same failing stop — the observed sbx_01KX3PPS wedge). The new
// behavior FORCE-TERMINATES: SIGKILL the CH, release its tap/ip, keep the disk,
// and return nil so the stop handler reports state='stopped' (the box IS down).
// The end state is NOT stuck-unstoppable and NOT the already-stopped sentinel,
// and the box's leaked IP slot is reclaimed.
func TestStopWedgedForceKillsAndTerminalizes(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_wedged_test"
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(filepath.Join(jail, "stop-snap"), 0o755); err != nil {
		t.Fatalf("mkdir jail: %v", err)
	}
	// Create a bare api.sock FILE (not a live listening socket) so os.Stat finds
	// it but ch-remote fails on every retry → the wedged-CH force-kill branch.
	if err := os.WriteFile(filepath.Join(jail, "api.sock"), []byte{}, 0o600); err != nil {
		t.Fatalf("write api.sock: %v", err)
	}
	// A prior stop-meta records the tap+ip this wedged CH holds. findCHPidForSock
	// finds no real CH (the socket is a plain file), so the force-kill helper falls
	// back to this meta to reclaim the network slot — the exact leak we must avoid.
	const ip = "10.42.7.9"
	ipIdx := (7 << 8) | 9
	mb, _ := json.Marshal(stopSnapMeta{IP: ip, Tap: "pt-tap-777", Mac: "02:42:00:00:07:09"})
	if err := os.WriteFile(filepath.Join(jail, "stop-snap", "stop-meta.json"), mb, 0o644); err != nil {
		t.Fatalf("write stop-meta: %v", err)
	}
	// Simulate the leaked IP slot the wedged box is holding.
	ipMu.Lock()
	usedIPs[ipIdx] = true
	ipMu.Unlock()
	defer func() { ipMu.Lock(); delete(usedIPs, ipIdx); ipMu.Unlock() }()

	err := pauseAndSave(id)
	if err != nil {
		t.Fatalf("wedged box must force-terminate to a clean stop (nil), got: %v", err)
	}
	// Must NOT be the already-stopped no-op sentinel — that's the "truly gone"
	// case; a wedged VM took a real force-kill.
	if errors.Is(err, errAlreadyStopped) {
		t.Fatalf("a wedged VM (api.sock present) must not resolve via the already-stopped sentinel")
	}
	// The leaked IP slot must be reclaimed — no stuck resources.
	ipMu.Lock()
	stillHeld := usedIPs[ipIdx]
	ipMu.Unlock()
	if stillHeld {
		t.Fatalf("force-kill must release the wedged box's IP slot (idx %d still held)", ipIdx)
	}
	// Disk is kept (this is a stop, not a delete): the jaildir survives so a later
	// /start can fail cleanly rather than the VM leaking forever.
	if _, statErr := os.Stat(jail); statErr != nil {
		t.Fatalf("force-kill must keep the disk (jaildir), got stat err: %v", statErr)
	}
}

// TestStopTransientRecoveryRetries proves the retry loop that fixes the observed
// transient-under-load failure (sbx_01KX3PPS): a single ch-remote info returning
// exit 1 must not immediately declare the box unstoppable. This asserts the
// retry+backoff scaffolding is present in pauseAndSave (3 attempts, ~750ms) so a
// transient probe failure gets a real chance to recover before any force-kill.
func TestStopTransientRecoveryRetries(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatalf("read pause.go: %v", err)
	}
	body := string(src)
	i := strings.Index(body, "func pauseAndSave(")
	if i < 0 {
		t.Fatalf("pauseAndSave not found")
	}
	// Slice the whole function rather than a fixed byte window: the window was
	// 4000 bytes, and a few added comment lines were enough to push the
	// force-kill call out of it, which would have let this guard pass on code
	// that no longer force-kills at all.
	seg := body[i:]
	if j := strings.Index(seg[1:], "\nfunc "); j >= 0 {
		seg = seg[:j+1]
	}
	if !strings.Contains(seg, "attempt <= 3") {
		t.Fatalf("pauseAndSave recovery must retry (3 attempts) before declaring a box unstoppable")
	}
	if !strings.Contains(seg, "time.Sleep(750 * time.Millisecond)") {
		t.Fatalf("pauseAndSave retry must back off (~750ms) between attempts")
	}
	if !strings.Contains(seg, "forceKillWedgedCHFromDisk(sandboxID)") {
		t.Fatalf("pauseAndSave must force-terminate (not hard-error) a genuinely wedged CH after retries")
	}
	// ...but "force-terminate, don't hard-error" holds only when the kill
	// actually killed it. A hypervisor that outlives SIGKILL leaves the VM
	// RUNNING, and reporting 'stopped' there is what frees a live VM's address
	// into the pool. The force-kill's error must be propagated, not discarded.
	if !strings.Contains(seg, "return killErr") {
		t.Fatalf("pauseAndSave must return the force-kill's error when the hypervisor survived SIGKILL, " +
			"instead of reporting a stop that did not happen")
	}
	// The genuinely-gone (no api.sock) path must still be the idempotent sentinel,
	// not a force-kill — guard we didn't regress the errAlreadyStopped no-op.
	if !strings.Contains(seg, "errAlreadyStopped") {
		t.Fatalf("pauseAndSave must keep the already-stopped sentinel for a truly-gone box")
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

func TestStopOwnershipAfterUploadWaitTreatsCompletedDuplicateAsAlreadyStopped(t *testing.T) {
	const id = "sbx_duplicate_stop_wait"
	expected := &vmEntry{epoch: 41}
	vmsMu.Lock()
	vms[id] = expected
	delete(vms, id) // the first stop completed while this command waited
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})

	err := validateStopOwnershipAfterWait(id, expected)
	if !errors.Is(err, errAlreadyStopped) {
		t.Fatalf("completed duplicate stop must be idempotent, got %v", err)
	}
}

func TestStopOwnershipAfterUploadWaitNeverTargetsNewBoot(t *testing.T) {
	const id = "sbx_superseded_stop_wait"
	expected := &vmEntry{epoch: 41}
	replacement := &vmEntry{epoch: 42}
	vmsMu.Lock()
	vms[id] = replacement
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})

	err := validateStopOwnershipAfterWait(id, expected)
	if !errors.Is(err, errStopSuperseded) {
		t.Fatalf("stale stop must yield to the replacement boot, got %v", err)
	}
	if errors.Is(err, errAlreadyStopped) {
		t.Fatalf("replacement boot must not be reported stopped: %v", err)
	}
}

func TestStopOwnershipRevalidatedAfterUploadLock(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	lockAt := strings.Index(body, "mu.Lock()")
	checkAt := strings.Index(body, "validateStopOwnershipAfterWait(sandboxID, v)")
	pauseAt := strings.Index(body, "func pauseAndSave(")
	mutateAt := -1
	if pauseAt >= 0 {
		if i := strings.Index(body[pauseAt:], `trashStopSnapDir(sandboxID, snapDir)`); i >= 0 {
			mutateAt = pauseAt + i
		}
	}
	if lockAt < 0 || checkAt < lockAt || mutateAt < checkAt {
		t.Fatalf("stop ownership must be revalidated after the upload wait and before VM mutation (lock=%d check=%d mutate=%d)", lockAt, checkAt, mutateAt)
	}
}
