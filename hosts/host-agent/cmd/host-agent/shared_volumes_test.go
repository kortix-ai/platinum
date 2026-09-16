package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestSharedVolumeFuseProcessHelper(t *testing.T) {
	if os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_HELPER") != "1" {
		return
	}
	if os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_MODE") == "exit" {
		os.Exit(0)
	}
	if os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_MODE") == "orphan" {
		// The child inherits this helper's dedicated process group. Once the
		// helper exits, /proc/<leader> is gone but the group remains live: this
		// is the exact recovered-systemd-run shape that must retain metadata.
		child := exec.Command("sleep", "30")
		if err := child.Start(); err != nil {
			os.Exit(4)
		}
		if ready := os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_READY"); ready != "" {
			if err := os.WriteFile(ready, []byte("ready"), 0o600); err != nil {
				os.Exit(5)
			}
		}
		for {
			if _, err := os.Stat(os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_RELEASE")); err == nil {
				os.Exit(0)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM)
	if ready := os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_READY"); ready != "" {
		if err := os.WriteFile(ready, []byte("ready"), 0o600); err != nil {
			os.Exit(2)
		}
	}
	<-signals
	if received := os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_SIGNALLED"); received != "" {
		if err := os.WriteFile(received, []byte("signalled"), 0o600); err != nil {
			os.Exit(3)
		}
	}
	for {
		if _, err := os.Stat(os.Getenv("PT_TEST_SHARED_VOLUME_FUSE_RELEASE")); err == nil {
			os.Exit(0)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func startSharedVolumeFuseTestChild(t *testing.T, mode, ready, signalled, release string) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestSharedVolumeFuseProcessHelper$")
	cmd.Env = append(os.Environ(),
		"PT_TEST_SHARED_VOLUME_FUSE_HELPER=1",
		"PT_TEST_SHARED_VOLUME_FUSE_MODE="+mode,
		"PT_TEST_SHARED_VOLUME_FUSE_READY="+ready,
		"PT_TEST_SHARED_VOLUME_FUSE_SIGNALLED="+signalled,
		"PT_TEST_SHARED_VOLUME_FUSE_RELEASE="+release,
	)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start shared-volume FUSE test child: %v", err)
	}
	return cmd
}

func waitForSharedVolumeFuseTestFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for helper marker %s", filepath.Base(path))
}

func TestSharedVolumeDrainDoesNotTerminateBeforeFlush(t *testing.T) {
	m := &sharedVolumeMount{AttachmentID: "att_drain"}
	var calls []string
	errFlush := errors.New("object store unavailable")
	err := drainSharedVolumeWith(m, sharedVolumeDrainOps{
		flush:   func(*sharedVolumeMount) error { calls = append(calls, "flush"); return errFlush },
		stop:    func(*sharedVolumeMount) error { calls = append(calls, "stop"); return nil },
		unmount: func(*sharedVolumeMount) error { calls = append(calls, "unmount"); return nil },
	})
	if !errors.Is(err, errFlush) {
		t.Fatalf("drain error=%v want flush error", err)
	}
	if got, want := strings.Join(calls, ","), "flush"; got != want {
		t.Fatalf("failed flush terminated plumbing: calls=%q want=%q", got, want)
	}

	calls = nil
	err = drainSharedVolumeWith(m, sharedVolumeDrainOps{
		flush:   func(*sharedVolumeMount) error { calls = append(calls, "flush"); return nil },
		stop:    func(*sharedVolumeMount) error { calls = append(calls, "stop"); return nil },
		unmount: func(*sharedVolumeMount) error { calls = append(calls, "unmount"); return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(calls, ","), "flush,stop,unmount"; got != want {
		t.Fatalf("durable drain order=%q want=%q", got, want)
	}
}

func newSharedVolumeOwnedFuseTestMount(t *testing.T, attachmentID string) (*sharedVolumeMount, *exec.Cmd) {
	t.Helper()
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	base := sharedVolumeAttachmentDir(attachmentID)
	if err := os.MkdirAll(filepath.Join(base, "mount"), 0o700); err != nil {
		t.Fatal(err)
	}
	release := filepath.Join(base, "release")
	if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(base, "ready")
	cmd := startSharedVolumeFuseTestChild(t, "wait", ready, filepath.Join(base, "signalled"), release)
	waitForSharedVolumeFuseTestFile(t, ready)
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
		}
	})
	return &sharedVolumeMount{
		AttachmentID: attachmentID,
		VolumeID:     "vol_identity_test",
		OrgID:        "org_identity_test",
		SandboxID:    "sbx_identity_test",
		MountPath:    "/mnt/project",
		Mode:         "rw",
		HostMount:    filepath.Join(base, "mount"),
		ConfigPath:   filepath.Join(base, "rclone.conf"),
		cleanupPhase: "recovery-rclone-starting",
	}, cmd
}

func TestSharedVolumeUnpublishableFuseIdentityReapsOwnedChild(t *testing.T) {
	m, cmd := newSharedVolumeOwnedFuseTestMount(t, "att_missing_identity")
	done := make(chan struct{})
	process := sharedVolumeFuseProcess{generation: 1, cmd: cmd, done: done, rcSocket: "/tmp/rc.sock"}
	m.fuseGeneration = process.generation
	m.FuseCmd, m.fuseDone, m.RCSocket = cmd, done, process.rcSocket
	startSharedVolumeFuseWaiter(m, process)

	err := validateOwnedSharedVolumeFuseForPublication(m)
	if err == nil || !strings.Contains(err.Error(), "process identity is unavailable") {
		t.Fatalf("identity validation error=%v, want unavailable identity", err)
	}
	if cmd.ProcessState == nil {
		t.Fatal("owned rclone child was not reaped after identity validation failed")
	}
	meta, err := readSharedVolumeMeta(sharedVolumeMetaPath(m.AttachmentID))
	if err != nil {
		t.Fatalf("read reaped identity metadata: %v", err)
	}
	if meta.FusePID != 0 || meta.FuseStart != 0 || meta.RCSocket != "" {
		t.Fatalf("reaped identity persisted as pid=%d start=%d rc=%q", meta.FusePID, meta.FuseStart, meta.RCSocket)
	}
}

func TestSharedVolumeAttachRejectsReadWriteBeforeProviderOrGuestWork(t *testing.T) {
	_, err := attachSharedVolume("vatt_rw_gate", "vol_rw_gate", "org_rw_gate", "", "sbx_rw_gate", "/mnt/project", "", "rw")
	if err == nil || !strings.Contains(err.Error(), "missing a fresh quota-gateway capability") {
		t.Fatalf("attach rw error=%v, want hard mounted-write quota gate", err)
	}
	_, err = attachSharedVolumeLocked("vatt_rw_recovery_gate", "vol_rw_recovery_gate", "org_rw_recovery_gate", strings.Repeat("a", 64), "sbx_rw_recovery_gate", "/mnt/project", "", "rw", sharedVolumeConfig{}, true)
	if err == nil || !strings.Contains(err.Error(), "without a fresh quota-gateway capability") {
		t.Fatalf("internal recovery attach rw error=%v, want hard mounted-write quota gate", err)
	}
}

func TestSharedVolumeCapabilityExplicitlyRetractsWriteGateway(t *testing.T) {
	body := map[string]any{}
	addSharedVolumeCapability(body)
	if got := body["sharedVolumeWriteGatewayV"]; got != 0 {
		t.Fatalf("write gateway version=%v, want explicit v0", got)
	}
	if got, exists := body["sharedVolumeWriteGatewayFingerprint"]; !exists || got != nil {
		t.Fatalf("write gateway fingerprint=%v exists=%v, want explicit nil", got, exists)
	}
}

func TestSharedVolumeRecoveryDrainsLegacyReadWriteAndOnlyReplaysV1GatewayState(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	for _, declaration := range []string{"func recoverSharedVolumesForSandbox(", "func recoverSharedVolumeReservationLocked("} {
		recovery := funcBody(t, src, declaration)
		rwGate := strings.Index(recovery, `if meta.Mode == "rw"`)
		currentOwnerShortcut := strings.Index(recovery, "if owner, active := activeSharedVolume(meta.AttachmentID); active {")
		replay := strings.Index(recovery, "recoverSharedVolumeReservation(reservation)")
		if declaration == "func recoverSharedVolumeReservationLocked(" {
			replay = strings.Index(recovery, "attachReservedSharedVolumeLocked(meta)")
		}
		gatewayGate := strings.Index(recovery, "sharedVolumeGatewayRecoverySession(meta)")
		legacyDrain := strings.Index(recovery, "drainLegacyReadWriteSharedVolumeLockedForRecovery")
		missingVMSkip := -1
		if replay >= 0 {
			missingVMSkip = strings.LastIndex(recovery[:replay], `if v == nil || v.apiSock == ""`)
		}
		if rwGate < 0 || gatewayGate < rwGate || legacyDrain < gatewayGate || missingVMSkip < legacyDrain || replay < missingVMSkip {
			t.Fatalf("%s: persisted RW recovery must drain before missing-VM skip or replay", declaration)
		}
		if currentOwnerShortcut >= 0 && rwGate > currentOwnerShortcut {
			t.Fatalf("%s: persisted RW recovery can reuse an active legacy writer", declaration)
		}
		rwBranch := recovery[rwGate:missingVMSkip]
		if !strings.Contains(rwBranch, "gatewayErr") || !strings.Contains(rwBranch, "drainLegacyReadWriteSharedVolumeLocked") {
			t.Fatalf("%s: persisted RW recovery must distinguish durable v1 state and permanently drain legacy state", declaration)
		}
	}
	lockedAttach := funcBody(t, src, "func attachSharedVolumeLocked(")
	if !strings.Contains(lockedAttach, `if mode == "rw"`) {
		t.Fatal("internal recovery/remount constructor can resurrect a disabled RW attachment")
	}
	recoveryHelper := funcBody(t, src, "func drainLegacyReadWriteSharedVolumeLockedForRecovery(")
	for _, proof := range []string{"isPendingRecovery(meta.SandboxID)", "chPidForSock(", "!lookupOK", "pid > 0", "errSharedVolumeRecoveryDeferred"} {
		if !strings.Contains(recoveryHelper, proof) {
			t.Fatalf("legacy RW drain can mistake a live or unprobeable pending VM for dead; missing %q", proof)
		}
	}
	pendingRetry := funcBody(t, srcOf(t, "recovery_pending.go"), "func pendingRetryOnce(")
	track := strings.Index(pendingRetry, "trackVM(id, v)")
	postAdoption := -1
	if track >= 0 {
		if offset := strings.Index(pendingRetry[track:], "recoverSharedVolumesForSandbox(id)"); offset >= 0 {
			postAdoption = track + offset
		}
	}
	if track < 0 || postAdoption < 0 || postAdoption < track {
		t.Fatal("pending VM adoption does not trigger deferred shared-volume retirement")
	}
	periodic := funcBody(t, src, "func retrySharedVolumeCleanupDebt(")
	if !strings.Contains(periodic, `meta.Mode != "rw"`) || !strings.Contains(periodic, "drainLegacyReadWriteSharedVolumeLockedForRecovery") {
		t.Fatal("a deferred legacy RW drain has no periodic retry path")
	}
	resume := funcBody(t, srcOf(t, "pause.go"), "func loadAndResumeLocked(")
	if !strings.Contains(resume, "lockGuestVolumeMountNamespace(sandboxID)") {
		t.Fatal("sandbox resume can race a positive CH-absence proof and host-only shared-volume drain")
	}
}

func TestSharedVolumePeriodicCleanupKeepsHealthyV1GatewayWriter(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	const attachmentID = "att_v1_periodic_cleanup"
	attachmentDir := sharedVolumeAttachmentDir(attachmentID)
	if err := os.MkdirAll(attachmentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: attachmentID, VolumeID: "vol_v1_periodic_cleanup", OrgID: "org_v1_periodic_cleanup", SandboxID: "sbx_v1_periodic_cleanup",
		MountPath: "/mnt/shared", Mode: "rw", CleanupRequired: true,
		WriteGatewaySessionID: "cap_v1", WriteGatewayGeneration: "1", WriteGatewayFingerprint: strings.Repeat("a", 64),
	}
	state := sharedVolumeWriteGatewayState{
		SessionID: "cap_v1", CapabilityID: "cap_v1", Generation: "1", CapabilityFingerprint: strings.Repeat("a", 64),
		AccessKey: "local-access", SecretKey: "local-secret", Address: "127.0.0.1:12345",
		SpoolDir: sharedVolumeGatewaySpoolDir(attachmentID),
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	stateJSON, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(attachmentDir, "attachment.json"), metaJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedVolumeGatewayStatePath(attachmentID), stateJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	// This is a behavioral regression test, not a source marker: repeated
	// periodic debt passes must leave a valid v1 attachment and its WAL in place.
	retrySharedVolumeCleanupDebt()
	retrySharedVolumeCleanupDebt()
	if _, err := os.Stat(filepath.Join(attachmentDir, "attachment.json")); err != nil {
		t.Fatalf("periodic cleanup drained healthy v1 metadata: %v", err)
	}
	if _, err := os.Stat(sharedVolumeGatewayStatePath(attachmentID)); err != nil {
		t.Fatalf("periodic cleanup drained healthy v1 gateway WAL: %v", err)
	}
	if _, err := sharedVolumeGatewayRecoverySession(meta); err != nil {
		t.Fatalf("healthy v1 recovery session no longer validates: %v", err)
	}
	// The virtiofs crash path uses the same two-record proof before choosing a
	// gateway remount over the permanent legacy drain.
	mount := &sharedVolumeMount{AttachmentID: attachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, SandboxID: meta.SandboxID, Mode: "rw"}
	session, err := sharedVolumeGatewaySessionForVirtiofsRemediation(mount)
	if err != nil || session.SessionID != meta.WriteGatewaySessionID || session.Generation != meta.WriteGatewayGeneration {
		t.Fatalf("valid v1 virtiofs remediation was not admitted: session=%#v err=%v", session, err)
	}
	mount.VolumeID = "vol_wrong"
	if _, err := sharedVolumeGatewaySessionForVirtiofsRemediation(mount); err == nil {
		t.Fatal("virtiofs remediation accepted mismatched active attachment metadata")
	}
}

func TestSharedVolumeGracefulRestartPreservesOnlyValidV1GatewaySpool(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	const attachmentID = "att_v1_graceful_restart"
	attachmentDir := sharedVolumeAttachmentDir(attachmentID)
	if err := os.MkdirAll(attachmentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: attachmentID, VolumeID: "vol_v1_graceful_restart", OrgID: "org_v1_graceful_restart", SandboxID: "sbx_v1_graceful_restart",
		MountPath: "/mnt/shared", Mode: "rw", WriteGatewaySessionID: "cap_restart", WriteGatewayGeneration: "7", WriteGatewayFingerprint: strings.Repeat("b", 64),
	}
	state := sharedVolumeWriteGatewayState{
		SessionID: "cap_restart", CapabilityID: "cap_restart", Generation: "7", CapabilityFingerprint: strings.Repeat("b", 64),
		AccessKey: "local-access", SecretKey: "local-secret", Address: "127.0.0.1:12345", SpoolDir: sharedVolumeGatewaySpoolDir(attachmentID),
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	stateJSON, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedVolumeMetaPath(attachmentID), metaJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedVolumeGatewayStatePath(attachmentID), stateJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	mount := &sharedVolumeMount{
		AttachmentID: attachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, SandboxID: meta.SandboxID, Mode: "rw",
		// A stale in-memory value must be replaced only after the durable proof
		// succeeds. It cannot select a different CP generation during restart.
		WriteGatewaySession: sharedVolumeWriteGatewaySession{SessionID: "stale", Generation: "0"},
	}
	for attempt := 0; attempt != 2; attempt++ {
		session, ok := preserveSharedVolumeGatewayForRestart(mount)
		if !ok {
			t.Fatalf("valid v1 writer was not preserved on graceful restart attempt %d", attempt+1)
		}
		if session.SessionID != meta.WriteGatewaySessionID || session.Generation != meta.WriteGatewayGeneration || mount.WriteGatewaySession != session || !mount.preserveGatewaySpool {
			t.Fatalf("graceful restart did not retain exact durable generation: session=%#v mount=%#v preserve=%v", session, mount.WriteGatewaySession, mount.preserveGatewaySpool)
		}
		if _, err := os.Stat(sharedVolumeGatewayStatePath(attachmentID)); err != nil {
			t.Fatalf("graceful restart discarded durable gateway state: %v", err)
		}
	}

	legacy := &sharedVolumeMount{AttachmentID: "att_legacy_graceful_restart", VolumeID: meta.VolumeID, OrgID: meta.OrgID, SandboxID: meta.SandboxID, Mode: "rw"}
	if _, ok := preserveSharedVolumeGatewayForRestart(legacy); ok || legacy.preserveGatewaySpool {
		t.Fatal("graceful restart preserved a writer without valid v1 durable state")
	}
}

func TestSharedVolumeLegacyReadWriteRecoveryDefersPendingLiveVM(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	const (
		attachmentID = "att_pending_legacy_rw"
		sandboxID    = "sbx_pending_legacy_rw"
	)
	attachmentDir := sharedVolumeAttachmentDir(attachmentID)
	if err := os.MkdirAll(attachmentDir, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(attachmentDir, "attachment.json")
	if err := os.WriteFile(marker, []byte("pending legacy writer"), 0o600); err != nil {
		t.Fatal(err)
	}
	addPending(sandboxID, &pendingVM{apiSock: filepath.Join(dataRoot, "vms", sandboxID, "api.sock")})
	t.Cleanup(func() { dropPending(sandboxID) })
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: attachmentID,
		VolumeID:     "vol_pending_legacy_rw",
		OrgID:        "org_pending_legacy_rw",
		SandboxID:    sandboxID,
		MountPath:    "/mnt/project",
		Mode:         "rw",
	}
	mount, err := drainLegacyReadWriteSharedVolumeLockedForRecovery(meta, attachmentDir, nil)
	if mount == nil || !errors.Is(err, errSharedVolumeRecoveryDeferred) {
		t.Fatalf("pending legacy RW recovery=(mount=%v, err=%v), want fail-closed deferral", mount, err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("pending live VM storage was torn down: %v", err)
	}
}

func TestSharedVolumeSupervisorAndRemediationDrainLegacyReadWriteAttachments(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	supervisor := funcBody(t, src, "func superviseSharedVolumeVirtiofsd(")
	rwGate := strings.Index(supervisor, `if m.Mode == "rw"`)
	respawn := strings.Index(supervisor, "startSharedVolumeVirtiofsd(")
	if rwGate < 0 || respawn < 0 || rwGate > respawn || !strings.Contains(supervisor[rwGate:respawn], "remediateSharedVolumeGuestSession(m)") {
		t.Fatal("supervisor must send legacy RW sessions to remediation before respawning virtiofsd")
	}

	remediation := funcBody(t, src, "func remediateSharedVolumeGuestSession(")
	rwGate = strings.Index(remediation, `if m.Mode == "rw"`)
	replay := strings.Index(remediation, "attachSharedVolumeLocked(")
	if rwGate < 0 || replay < 0 || rwGate > replay {
		t.Fatal("remediation must reject legacy RW before internal reattach")
	}
	rwBranch := remediation[rwGate:replay]
	if !strings.Contains(rwBranch, "drainLegacyReadWriteSharedVolumeLocked(m, true)") || !strings.Contains(rwBranch, "return") {
		t.Fatal("remediation must permanently drain and return for legacy RW sessions")
	}
}

func TestLegacyReadWriteDrainHasNoRollbackOrReattachPath(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func drainLegacyReadWriteSharedVolumeLocked(")
	for _, want := range []string{"detachSharedVolumeMountLocked", "unregisterSharedVolume", "removeSharedVolumeAttachmentDir"} {
		if !strings.Contains(fn, want) {
			t.Fatalf("legacy RW drain lost required step %q", want)
		}
	}
	for _, forbidden := range []string{"attachSharedVolumeLocked", "restoreSharedVolumeAfterFailedPauseLocked"} {
		if strings.Contains(fn, forbidden) {
			t.Fatalf("legacy RW drain unexpectedly contains recovery path %q", forbidden)
		}
	}
}

func TestSharedVolumeUnverifiedRCIdentityReapsOwnedChild(t *testing.T) {
	m, cmd := newSharedVolumeOwnedFuseTestMount(t, "att_bad_rc_identity")
	process := adoptSharedVolumeFuseProcess(m, cmd, "127.0.0.1:1")
	if process.pid <= 0 || process.start == 0 {
		t.Fatal("test child did not expose a stable process identity")
	}
	oldVerify := verifySharedVolumeRCForPublication
	verifySharedVolumeRCForPublication = func(context.Context, *sharedVolumeMount, sharedVolumeFuseProcess) error {
		return errors.New("wrong RC owner")
	}
	t.Cleanup(func() { verifySharedVolumeRCForPublication = oldVerify })

	err := validateOwnedSharedVolumeFuseForPublication(m)
	if err == nil || !strings.Contains(err.Error(), "wrong RC owner") {
		t.Fatalf("RC validation error=%v, want injected identity failure", err)
	}
	if cmd.ProcessState == nil {
		t.Fatal("owned rclone child was not reaped after RC identity validation failed")
	}
}

func TestSharedVolumeUnpublishableVirtiofsIdentityReapsOwnedChild(t *testing.T) {
	base := t.TempDir()
	release := filepath.Join(base, "release")
	if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(base, "ready")
	cmd := startSharedVolumeFuseTestChild(t, "wait", ready, filepath.Join(base, "signalled"), release)
	waitForSharedVolumeFuseTestFile(t, ready)
	oldIdentity := sharedVolumeVirtiofsIdentityForPublication
	sharedVolumeVirtiofsIdentityForPublication = func(*exec.Cmd) (int, uint64) { return 0, 0 }
	t.Cleanup(func() {
		sharedVolumeVirtiofsIdentityForPublication = oldIdentity
		if cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
		}
	})

	if _, _, err := verifiedSharedVolumeVirtiofsIdentity(cmd); err == nil || !strings.Contains(err.Error(), "child was reaped") {
		t.Fatalf("virtiofs identity validation error=%v, want reaped failure", err)
	}
	if cmd.ProcessState == nil {
		t.Fatal("unpublishable virtiofsd child was not reaped")
	}
}

func TestSharedVolumeAllVirtiofsPublicationPathsValidateIdentity(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	for name := range map[string]bool{
		"func superviseSharedVolumeVirtiofsd(":                true,
		"func attachSharedVolumeLocked(":                      true,
		"func restartSharedVolumeVirtiofsdForRollbackLocked(": true,
	} {
		if fn := funcBody(t, src, name); !strings.Contains(fn, "verifiedSharedVolumeVirtiofsIdentity(") {
			t.Fatalf("%s can publish a virtiofsd child without validating its process identity", name)
		}
	}
}

func TestStopRecordedSharedVolumeProcessRejectsLiveOrphanGroup(t *testing.T) {
	base := t.TempDir()
	release := filepath.Join(base, "release")
	ready := filepath.Join(base, "ready")
	cmd := startSharedVolumeFuseTestChild(t, "orphan", ready, "", release)
	wantStart, err := sharedVolumeProcStartTicks(cmd.Process.Pid)
	if err != nil || wantStart == 0 {
		t.Fatalf("capture orphan leader identity: start=%d err=%v", wantStart, err)
	}
	waitForSharedVolumeFuseTestFile(t, ready)
	t.Cleanup(func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	})
	if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("wait orphan leader: %v", err)
	}
	if sharedVolumeRecordedProcessAlive(cmd.Process.Pid, wantStart) {
		t.Fatal("orphan leader unexpectedly remained live")
	}
	if err := stopRecordedSharedVolumeProcess(cmd.Process.Pid, wantStart, ""); err == nil || !strings.Contains(err.Error(), "process group remains live") {
		t.Fatalf("stop orphaned process group error=%v, want retained-live-group failure", err)
	}
}

func TestSharedVolumeSpawnScopesAreDurableAndIdentityPrecedesReadiness(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	fuse := funcBody(t, src, "func startSharedVolumeFuse(")
	scope := strings.Index(fuse, `m.FuseScope = sharedVolumeProcessScope("fuse", m.AttachmentID)`)
	start := strings.Index(fuse, "startSharedVolumeLoggedCommand(cmd, logFile)")
	persist := strings.Index(fuse, "persistStartedSharedVolumeFuse(m, process)")
	if scope < 0 || start < 0 || persist < 0 || scope > start || persist < start {
		t.Fatal("rclone scope intent and exact identity are not persisted in the required spawn order")
	}
	virtiofs := funcBody(t, src, "func startSharedVolumeVirtiofsd(")
	intent := strings.Index(virtiofs, "writeSharedVolumeVirtiofsIdentityMeta(m, 0, 0, intentScope)")
	cmdStart := strings.Index(virtiofs, "startSharedVolumeLoggedCommand(cmd, lg)")
	exact := strings.Index(virtiofs, "writeSharedVolumeVirtiofsIdentityMeta(m, pid, start, intent.scope)")
	ready := strings.Index(virtiofs, "os.Stat(socketPath)")
	if intent < 0 || cmdStart < 0 || exact < 0 || ready < 0 || intent > cmdStart || exact < cmdStart || exact > ready {
		t.Fatal("virtiofsd scope intent/exact identity must be durable before readiness publication")
	}
}

func TestStopRecordedSharedVolumeScopeRequiresExactUnitGone(t *testing.T) {
	oldState := sharedVolumeScopeStateForStop
	oldEmpty := sharedVolumeScopeCgroupEmptyForStop
	oldSignal := sharedVolumeScopeSignalForStop
	t.Cleanup(func() {
		sharedVolumeScopeStateForStop = oldState
		sharedVolumeScopeCgroupEmptyForStop = oldEmpty
		sharedVolumeScopeSignalForStop = oldSignal
	})

	state := sharedVolumeSystemdScopeState{LoadState: "loaded", ActiveState: "failed", SubState: "failed", ControlGroup: "/pt-vms.slice/pt-svfuse-ptsv-deadbeef.scope"}
	sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) { return state, nil }
	sharedVolumeScopeCgroupEmptyForStop = func(string, string) (bool, error) { return true, nil }
	var signals []string
	sharedVolumeScopeSignalForStop = func(_, signal string) error {
		signals = append(signals, signal)
		state = sharedVolumeSystemdScopeState{LoadState: "not-found"}
		return nil
	}
	if err := stopRecordedSharedVolumeScope("pt-svfuse-ptsv-deadbeef"); err != nil {
		t.Fatalf("loaded-but-empty scope must be clean despite systemd GC delay: %v", err)
	}
	if len(signals) != 0 {
		t.Fatalf("loaded-but-empty scope was signalled: %v", signals)
	}

	populated := true
	state = sharedVolumeSystemdScopeState{LoadState: "loaded", ActiveState: "deactivating", SubState: "stop-sigterm", ControlGroup: "/pt-vms.slice/pt-svfuse-ptsv-deadbeef.scope"}
	signals = nil
	sharedVolumeScopeCgroupEmptyForStop = func(string, string) (bool, error) { return !populated, nil }
	sharedVolumeScopeSignalForStop = func(_, signal string) error {
		signals = append(signals, signal)
		populated = false
		return nil
	}
	if err := stopRecordedSharedVolumeScope("pt-svfuse-ptsv-deadbeef"); err != nil {
		t.Fatalf("populated exact scope was not reaped: %v", err)
	}
	if got := strings.Join(signals, ","); got != "TERM" {
		t.Fatalf("populated scope signals=%q want TERM", got)
	}

	state = sharedVolumeSystemdScopeState{LoadState: "mystery", ActiveState: "active", SubState: "running"}
	signals = nil
	if err := stopRecordedSharedVolumeScope("pt-svfuse-ptsv-deadbeef"); err == nil || !strings.Contains(err.Error(), "unknown load state") {
		t.Fatalf("malformed unit state error=%v want fail-closed error", err)
	}
	if len(signals) != 0 {
		t.Fatalf("malformed scope was signalled: %v", signals)
	}
}

func TestPendingSharedVolumeScopeFencesLateSystemdRunRegistration(t *testing.T) {
	oldState := sharedVolumeScopeStateForStop
	oldEmpty := sharedVolumeScopeCgroupEmptyForStop
	oldRegistrars := sharedVolumeScopeRegistrarsForStop
	oldPause := sharedVolumeScopeStableAbsencePauseForStop
	t.Cleanup(func() {
		sharedVolumeScopeStateForStop = oldState
		sharedVolumeScopeCgroupEmptyForStop = oldEmpty
		sharedVolumeScopeRegistrarsForStop = oldRegistrars
		sharedVolumeScopeStableAbsencePauseForStop = oldPause
	})

	// This models host-agent SIGKILL immediately after Cmd.Start: systemd-run
	// has not registered its scope yet, so systemctl/cgroup both look absent on
	// the first pass, then the exact registrar becomes visible before the second.
	sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) {
		return sharedVolumeSystemdScopeState{LoadState: "not-found"}, nil
	}
	sharedVolumeScopeCgroupEmptyForStop = func(string, string) (bool, error) { return true, nil }
	pass := 0
	sharedVolumeScopeRegistrarsForStop = func(string) ([]sharedVolumeScopeRegistrar, error) {
		pass++
		if pass == 2 {
			return []sharedVolumeScopeRegistrar{{pid: 4242, start: 99}}, nil
		}
		return nil, nil
	}
	sharedVolumeScopeStableAbsencePauseForStop = func(time.Duration) {}
	if absent, err := sharedVolumePendingScopeAbsent("pt-svfuse-ptsv-deadbeef"); err != nil || absent {
		t.Fatalf("late systemd-run registrar was treated as absent: absent=%v err=%v", absent, err)
	}

	// PID-zero recovery also cannot accept an already registered but empty
	// transient unit: it may still receive the delayed payload from systemd-run.
	sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) {
		return sharedVolumeSystemdScopeState{LoadState: "loaded", ActiveState: "activating", SubState: "start-pre"}, nil
	}
	sharedVolumeScopeRegistrarsForStop = func(string) ([]sharedVolumeScopeRegistrar, error) { return nil, nil }
	if absent, err := sharedVolumePendingScopeAbsent("pt-svfuse-ptsv-deadbeef"); err != nil || absent {
		t.Fatalf("activating empty scope was treated as safe PID-zero cleanup: absent=%v err=%v", absent, err)
	}

	src := srcOf(t, "shared_volumes.go")
	recorded := funcBody(t, src, "func stopRecordedSharedVolumeProcess(")
	if !strings.Contains(recorded, "return stopPendingSharedVolumeScope(scope)") {
		t.Fatal("PID-zero recovery bypasses the stable registrar fence")
	}
}

func TestSharedVolumeProcessReapersRequireGroupAndScopeProof(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	fuse := funcBody(t, src, "func stopSharedVolumeFuse(")
	if wait := strings.Index(fuse, "case <-process.done:"); wait < 0 || strings.Index(fuse[wait:], "stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope)") < 0 {
		t.Fatal("rclone stop clears metadata after wrapper Wait without whole-group/scope proof")
	}
	unsupervised := funcBody(t, src, "func stopUnsupervisedSharedVirtiofsd(")
	if !strings.Contains(unsupervised, "return stopRecordedSharedVolumeProcess(pid, start, scope)") {
		t.Fatal("unsupervised virtiofsd returns success after wrapper Wait without whole-group/scope proof")
	}
	supervisor := funcBody(t, src, "func superviseSharedVolumeVirtiofsd(")
	wait := strings.Index(supervisor, "cmd.Wait()")
	proof := strings.Index(supervisor, "stopRecordedSharedVolumeProcess(pid, start, scope)")
	clear := strings.Index(supervisor, "m.VirtiofsPID, m.VirtiofsStart = 0, 0")
	if wait < 0 || proof < wait || clear < proof {
		t.Fatal("virtiofsd supervisor clears/restarts after wrapper Wait before whole-group/scope proof")
	}
	start := funcBody(t, src, "func startSharedVolumeFuse(")
	zero := strings.Index(start, "m.FusePID, m.FuseStart = 0, 0")
	intent := strings.Index(start, "writeSharedVolumeMeta(m)")
	spawn := strings.Index(start, "startSharedVolumeLoggedCommand(cmd, logFile)")
	if zero < 0 || intent < zero || spawn < intent {
		t.Fatal("rclone spawn intent does not atomically clear inherited PID/start before new scope spawn")
	}
	recorded := funcBody(t, src, "func stopRecordedSharedVolumeProcess(")
	dead := strings.Index(recorded, "if dead {")
	if dead < 0 {
		t.Fatal("recorded process cleanup no longer handles dead wrappers")
	}
	if scope := strings.Index(recorded[dead:], "return stopRecordedSharedVolumeScope(scope)"); scope < 0 {
		t.Fatal("a dead stale PID can still short-circuit cleanup of its persisted scope")
	}
}

func TestSharedVolumeDetachWaitsForAttachmentLifecycleLockBeforeRegistryLookup(t *testing.T) {
	attachmentID := "att_detach_lifecycle_gate"
	lock := sharedVolumeAttachmentLock(attachmentID)
	lock.Lock()
	result := make(chan error, 1)
	go func() {
		result <- detachSharedVolume(attachmentID, "sbx_detach_lifecycle_gate", "/mnt/project")
	}()
	select {
	case err := <-result:
		lock.Unlock()
		t.Fatalf("detach inspected the registry before taking the lifecycle lock: %v", err)
	case <-time.After(100 * time.Millisecond):
		// Expected: the nil-VM lookup is intentionally behind the attachment lock.
	}
	lock.Unlock()
	select {
	case err := <-result:
		if err == nil || !strings.Contains(err.Error(), "not running") {
			t.Fatalf("detach after lifecycle lock release error=%v, want not-running lookup", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("detach did not resume after lifecycle lock release")
	}
}

func TestSharedVolumeRemediationRefusesCleanupTombstoneGeneration(t *testing.T) {
	const sandboxID = "sbx_remediation_generation"
	m := &sharedVolumeMount{AttachmentID: "att_remediation_generation", SandboxID: sandboxID, Epoch: 41}
	vmsMu.Lock()
	saved := vms
	vms = map[string]*vmEntry{sandboxID: {epoch: m.Epoch, sharedVolumes: map[string]*sharedVolumeMount{m.AttachmentID: m}}}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		vms = saved
		vmsMu.Unlock()
	})
	if !sharedVolumeCurrentAndAttachedLocked(m) {
		t.Fatal("live attachment generation was not recognized")
	}
	m.cleanupMu.Lock()
	m.cleanupRequired = true // explicit detach persists this before touching guest state.
	m.cleanupMu.Unlock()
	if sharedVolumeCurrentAndAttachedLocked(m) {
		t.Fatal("supervisor remediation would recreate an explicitly-detaching generation")
	}
}

func TestSharedVolumeExplicitDetachFaultRollsBackBeforeReportingFailure(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeLocked(")
	failure := strings.Index(fn, "if err := detachSharedVolumeMountLocked(m, true); err != nil {")
	rollback := strings.Index(fn, "restoreSharedVolumeAfterFailedPauseLocked(m)")
	report := strings.Index(fn, "reportSharedVolumeCleanupError(m, \"explicit detach\", err)")
	if failure < 0 || rollback < failure || report < rollback {
		t.Fatal("explicit detach can report a failed VFS drain after removing the guest without first attempting the serialized guest rollback")
	}
}

func TestSharedVolumeDrainLifecycleNeverSignalsWaitedChild(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeMountLocked(")
	for _, want := range []string{"if m.drained", "m.draining = true", "m.drained = true"} {
		if !strings.Contains(fn, want) {
			t.Fatalf("attachment drain lifecycle lost %q", want)
		}
	}
	unmount := funcBody(t, srcOf(t, "shared_volumes.go"), "func unmountSharedVolumeHostAfterFlush(")
	if !strings.Contains(unmount, "stopSharedVolumeFuse(m)") {
		t.Fatal("host unmount must route rclone shutdown through its sole waiter")
	}
	supervisor := funcBody(t, srcOf(t, "shared_volumes.go"), "func superviseSharedVolumeVirtiofsd(")
	if !strings.Contains(supervisor, "m.VirtiofsCmd = nil") {
		t.Fatal("virtiofs supervisor must clear the completed Cmd before lifecycle teardown can see it")
	}
	signal := funcBody(t, srcOf(t, "shared_volumes.go"), "func signalRecordedSharedVolumeProcessGroup(")
	if !strings.Contains(signal, "sharedVolumeRecordedProcessAlive") || !strings.Contains(signal, "syscall.Kill(-pid, sig)") {
		t.Fatal("raw shared-volume PGID signals must verify PID start ticks first")
	}
}

func TestSharedVolumeRcloneHasOneWaitOwnerFromProcessStart(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	start := funcBody(t, src, "func startSharedVolumeFuse(")
	adopt := strings.Index(start, "process := adoptSharedVolumeFuseProcess(m, cmd, rcSocket)")
	probe := strings.Index(start, "deadline := time.Now().Add(sharedVolumeMountTimeout)")
	if adopt < 0 || probe < 0 || adopt > probe {
		t.Fatal("rclone must be attached to its mount record and sole waiter before readiness can fail")
	}
	if strings.Contains(start, "cmd.Wait()") {
		t.Fatal("readiness retry must not create a second rclone Wait owner")
	}
	owner := funcBody(t, src, "func adoptSharedVolumeFuseProcess(")
	if !strings.Contains(owner, "m.fuseGeneration++") || !strings.Contains(owner, "done := make(chan struct{})") || !strings.Contains(owner, "startSharedVolumeFuseWaiter(m, process)") {
		t.Fatal("every adopted rclone generation must receive a fresh done channel and sole Wait owner")
	}
	if strings.Contains(src, "fuseWaitOnce") {
		t.Fatal("mount-lifetime sync.Once would prevent a replacement rclone from receiving a Wait owner")
	}
	wait := funcBody(t, src, "func startSharedVolumeFuseWaiter(")
	if strings.Count(wait, "process.cmd.Wait()") != 1 || !strings.Contains(wait, "close(process.done)") || !strings.Contains(wait, "sharedVolumeFuseProcessMatchesLocked(m, process)") {
		t.Fatal("adopted rclone must have exactly one done-channel Wait owner")
	}
	stop := funcBody(t, src, "func stopSharedVolumeFuse(")
	if strings.Contains(stop, ".Wait()") || !strings.Contains(stop, "case <-process.done:") {
		t.Fatal("rclone cleanup retries must await fuseDone instead of calling Wait again")
	}
}

func TestSharedVolumeFuseReplacementGetsFreshWaitOwner(t *testing.T) {
	m := &sharedVolumeMount{}
	firstCmd := startSharedVolumeFuseTestChild(t, "exit", "", "", "")
	first := adoptSharedVolumeFuseProcess(m, firstCmd, "127.0.0.1:1")
	select {
	case <-first.done:
	case <-time.After(5 * time.Second):
		t.Fatal("first rclone generation was not reaped")
	}
	if firstCmd.ProcessState == nil || !firstCmd.ProcessState.Exited() {
		t.Fatal("first rclone generation did not exit through its Wait owner")
	}

	dir := t.TempDir()
	ready := filepath.Join(dir, "ready")
	signalled := filepath.Join(dir, "signalled")
	release := filepath.Join(dir, "release")
	secondCmd := startSharedVolumeFuseTestChild(t, "wait", ready, signalled, release)
	second := adoptSharedVolumeFuseProcess(m, secondCmd, "127.0.0.1:2")
	t.Cleanup(func() {
		if secondCmd.Process != nil {
			_ = secondCmd.Process.Kill()
		}
		select {
		case <-second.done:
		case <-time.After(5 * time.Second):
		}
	})
	if second.generation <= first.generation {
		t.Fatalf("replacement generation=%d want greater than %d", second.generation, first.generation)
	}
	if second.done == first.done {
		t.Fatal("replacement inherited the first rclone generation's done channel")
	}
	waitForSharedVolumeFuseTestFile(t, ready)

	stopResult := make(chan error, 1)
	go func() { stopResult <- stopSharedVolumeFuse(m) }()
	waitForSharedVolumeFuseTestFile(t, signalled)
	select {
	case err := <-stopResult:
		t.Fatalf("stop returned before the replacement child exited: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-stopResult:
		if err != nil {
			t.Fatalf("stop replacement rclone generation: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("stop did not wait for and reap the replacement rclone generation")
	}
	select {
	case <-second.done:
	default:
		t.Fatal("replacement Wait owner did not close its generation-specific done channel")
	}
	if secondCmd.ProcessState == nil || !secondCmd.ProcessState.Exited() {
		t.Fatal("replacement rclone generation was not reaped")
	}
	current := snapshotSharedVolumeFuseProcess(m)
	if current.generation != second.generation || current.cmd != nil || current.pid != 0 || current.start != 0 || current.done != nil {
		t.Fatalf("replacement waiter left stale process ownership: %+v", current)
	}
	if err := stopSharedVolumeFuse(m); err != nil {
		t.Fatalf("idempotent second stop: %v", err)
	}
}

func TestSharedVolumeOldFuseWaiterCannotClearReplacement(t *testing.T) {
	dir := t.TempDir()
	firstReady := filepath.Join(dir, "first-ready")
	firstSignalled := filepath.Join(dir, "first-signalled")
	firstRelease := filepath.Join(dir, "first-release")
	secondReady := filepath.Join(dir, "second-ready")
	secondSignalled := filepath.Join(dir, "second-signalled")
	secondRelease := filepath.Join(dir, "second-release")

	m := &sharedVolumeMount{}
	firstCmd := startSharedVolumeFuseTestChild(t, "wait", firstReady, firstSignalled, firstRelease)
	first := adoptSharedVolumeFuseProcess(m, firstCmd, "127.0.0.1:1")
	waitForSharedVolumeFuseTestFile(t, firstReady)
	secondCmd := startSharedVolumeFuseTestChild(t, "wait", secondReady, secondSignalled, secondRelease)
	second := adoptSharedVolumeFuseProcess(m, secondCmd, "127.0.0.1:2")
	waitForSharedVolumeFuseTestFile(t, secondReady)
	t.Cleanup(func() {
		if firstCmd.Process != nil {
			_ = firstCmd.Process.Kill()
		}
		if secondCmd.Process != nil {
			_ = secondCmd.Process.Kill()
		}
		select {
		case <-first.done:
		case <-time.After(5 * time.Second):
		}
		select {
		case <-second.done:
		case <-time.After(5 * time.Second):
		}
	})

	if err := firstCmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("signal old rclone generation: %v", err)
	}
	waitForSharedVolumeFuseTestFile(t, firstSignalled)
	if err := os.WriteFile(firstRelease, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-first.done:
	case <-time.After(5 * time.Second):
		t.Fatal("old rclone generation was not reaped")
	}
	current := snapshotSharedVolumeFuseProcess(m)
	if current.generation != second.generation || current.cmd != second.cmd || current.pid != second.pid || current.start != second.start || current.done != second.done {
		t.Fatalf("old waiter cleared replacement ownership: current=%+v replacement=%+v", current, second)
	}
	select {
	case <-second.done:
		t.Fatal("old waiter closed the replacement completion channel")
	default:
	}

	stopResult := make(chan error, 1)
	go func() { stopResult <- stopSharedVolumeFuse(m) }()
	waitForSharedVolumeFuseTestFile(t, secondSignalled)
	if err := os.WriteFile(secondRelease, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-stopResult:
		if err != nil {
			t.Fatalf("stop replacement after old waiter exit: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("replacement rclone generation was not reaped")
	}
}

func TestSharedVolumeRejectsUnverifiableChildrenBeforePublication(t *testing.T) {
	attach := funcBody(t, srcOf(t, "shared_volumes.go"), "func attachSharedVolumeLocked(")
	for _, want := range []string{
		"validateOwnedSharedVolumeFuseForPublication(m)",
		"verifiedSharedVolumeVirtiofsIdentity(virtiofsCmd)",
		"rollbackSharedVolumeAttach",
	} {
		if !strings.Contains(attach, want) {
			t.Fatalf("attach lost child-identity fail-closed invariant %q", want)
		}
	}
	publication := strings.Index(attach, "live.sharedVolumes[attachmentID] = m")
	virtioIdentity := strings.Index(attach, "verifiedSharedVolumeVirtiofsIdentity(virtiofsCmd)")
	rcloneIdentity := strings.Index(attach, "validateOwnedSharedVolumeFuseForPublication(m)")
	if publication < 0 || virtioIdentity < 0 || rcloneIdentity < 0 || virtioIdentity > publication || rcloneIdentity > publication {
		t.Fatal("an unverifiable rclone or virtiofsd child can reach shared-volume publication")
	}
}

func TestSharedVolumePersistsPartialAttachCleanupDebtBeforeChildren(t *testing.T) {
	attach := funcBody(t, srcOf(t, "shared_volumes.go"), "func attachSharedVolumeLocked(")
	meta := strings.Index(attach, "persist shared-volume assembling metadata")
	owner := strings.Index(attach, "publishSharedVolume(m)")
	rclone := strings.Index(attach, "startSharedVolumeFuse(")
	if meta < 0 || owner < 0 || rclone < 0 || meta > rclone || owner > rclone {
		t.Fatal("partial shared attach must persist cleanup_required metadata and owner before rclone starts")
	}
	for _, want := range []string{"m.deviceMayExist = true", "m.guestMountMayExist = true", "rollbackSharedVolumeAttach"} {
		if !strings.Contains(attach, want) {
			t.Fatalf("partial attach cleanup debt lost %q", want)
		}
	}
	recovery := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverSharedVolumeReservationLocked(")
	cleanupPredicate := funcBody(t, srcOf(t, "shared_volumes.go"), "func sharedVolumeRecoveryRequiresCleanup(")
	if !strings.Contains(recovery, "sharedVolumeRecoveryRequiresCleanup(meta)") || !strings.Contains(recovery, "recovery attach cleanup debt") || !strings.Contains(cleanupPredicate, "meta.CleanupRequired") {
		t.Fatal("recovery must drain assembling attachment debt instead of replaying it as a mount")
	}
}

func TestSharedVolumeRcloneDrainWaitsForVFSQueueAndFailsOnUploadError(t *testing.T) {
	original := sharedVolumeRCStatsFn
	t.Cleanup(func() { sharedVolumeRCStatsFn = original })
	stats := func(queued, inProgress, errored int64) sharedVolumeVFSStats {
		return sharedVolumeVFSStats{DiskCache: &struct {
			ErroredFiles      int64 `json:"erroredFiles"`
			UploadsInProgress int64 `json:"uploadsInProgress"`
			UploadsQueued     int64 `json:"uploadsQueued"`
		}{ErroredFiles: errored, UploadsInProgress: inProgress, UploadsQueued: queued}}
	}
	calls := 0
	sharedVolumeRCStatsFn = func(_ context.Context, socket string) (sharedVolumeVFSStats, error) {
		if socket != "/tmp/att_drain/rclone.rc.sock" {
			t.Fatalf("unexpected RC socket %q", socket)
		}
		calls++
		if calls == 1 {
			return stats(1, 0, 0), nil // the old syncfs path would incorrectly pass here
		}
		return stats(0, 0, 0), nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := waitForSharedVolumeRcloneDrain(ctx, "att_drain", "/tmp/att_drain/rclone.rc.sock"); err != nil {
		t.Fatal(err)
	}
	if calls < 2 {
		t.Fatalf("drain returned before queued upload reached zero (calls=%d)", calls)
	}
	sharedVolumeRCStatsFn = func(context.Context, string) (sharedVolumeVFSStats, error) { return stats(0, 0, 1), nil }
	if err := waitForSharedVolumeRcloneDrain(ctx, "att_drain", "/tmp/att_drain/rclone.rc.sock"); err == nil || !strings.Contains(err.Error(), "errored") {
		t.Fatalf("errored VFS file did not fail closed: %v", err)
	}
}

func TestSharedVolumeMetadataRetainsPerAttachmentRCSocket(t *testing.T) {
	writer := funcBody(t, srcOf(t, "shared_volumes.go"), "func writeSharedVolumeMeta(")
	if !strings.Contains(writer, "RCSocket: fuse.rcSocket") || !strings.Contains(writer, "snapshotSharedVolumeFuseProcess(m)") {
		t.Fatal("shared-volume metadata must retain the rclone RC socket across agent restart")
	}
	restored := funcBody(t, srcOf(t, "shared_volumes.go"), "func sharedVolumeMountFromMeta(")
	if !strings.Contains(restored, "RCSocket:") || !strings.Contains(restored, "meta.RCSocket") {
		t.Fatal("recovery must restore the persisted per-attachment rclone RC socket")
	}
}

func TestSharedVolumeMissingMountWithCacheFailsClosed(t *testing.T) {
	dir := t.TempDir()
	m := &sharedVolumeMount{AttachmentID: "att_dirty", HostMount: filepath.Join(dir, "mount")}
	if err := os.MkdirAll(sharedVolumeCacheDir(m.HostMount), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedVolumeCacheDir(m.HostMount), "unknown-writeback"), []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	if retained, err := sharedVolumeCacheRetained(m); err != nil || !retained {
		t.Fatalf("visible cache was not retained: retained=%v err=%v", retained, err)
	}
	if err := flushSharedVolumeHost(m); err == nil || !strings.Contains(err.Error(), "cache") {
		t.Fatalf("missing mount with local cache passed as clean: %v", err)
	}
}

func TestSharedVolumeConfirmedDeadRcloneMountRecoversOnlyAfterGuestFence(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	for key, value := range map[string]string{
		"PT_VOLUME_S3_ENDPOINT": "http://127.0.0.1:9000", "PT_VOLUME_S3_REGION": "us-east-1",
		"PT_VOLUME_S3_BUCKET": "shared-test", "PT_VOLUME_S3_PREFIX": "shared-volumes",
		"PT_VOLUME_S3_ACCESS_KEY": "access", "PT_VOLUME_S3_SECRET_KEY": "secret",
	} {
		t.Setenv(key, value)
	}
	t.Setenv("PT_S3_BUCKET", "")
	t.Setenv("PT_S3_PREFIX", "")

	oldState := sharedVolumeMountStateForDrain
	oldDetach := detachConfirmedDeadSharedVolumeFuseMountForDrain
	detached := 0
	sharedVolumeMountStateForDrain = func(string) (string, string, bool, error) {
		return "fuse.rclone", "platinum-volume:shared-test/shared-volumes/orgs/org_dead_rclone/volumes/vol_dead_rclone/data", true, nil
	}
	detachConfirmedDeadSharedVolumeFuseMountForDrain = func(string) error {
		detached++
		return nil
	}
	t.Cleanup(func() {
		sharedVolumeMountStateForDrain = oldState
		detachConfirmedDeadSharedVolumeFuseMountForDrain = oldDetach
	})

	m := &sharedVolumeMount{
		AttachmentID: "att_dead_rclone", VolumeID: "vol_dead_rclone", OrgID: "org_dead_rclone", SandboxID: "sbx_dead_rclone",
		HostMount: filepath.Join(sharedVolumeAttachmentDir("att_dead_rclone"), "mount"), ConfigPath: filepath.Join(sharedVolumeAttachmentDir("att_dead_rclone"), "rclone.conf"),
		FusePID: 99999999, FuseStart: 1, guestDetached: true, cleanupPhase: "guest-unmounted",
	}
	if err := os.MkdirAll(m.HostMount, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := recoverMissingSharedVolumeFuseForDrain(m); err != nil {
		t.Fatalf("confirmed-dead fenced rclone recovery: %v", err)
	}
	if detached != 1 || m.FusePID != 0 || m.FuseStart != 0 || m.cleanupPhase != "dead-rclone-detached" {
		t.Fatalf("dead rclone recovery detached=%d pid=%d/%d phase=%q", detached, m.FusePID, m.FuseStart, m.cleanupPhase)
	}

	liveGuest := &sharedVolumeMount{
		AttachmentID: "att_dead_rclone_live_guest", VolumeID: m.VolumeID, OrgID: m.OrgID, SandboxID: m.SandboxID,
		HostMount: filepath.Join(sharedVolumeAttachmentDir("att_dead_rclone_live_guest"), "mount"), FusePID: 99999998, FuseStart: 1,
		guestMountMayExist: true, deviceMayExist: true,
	}
	if err := recoverMissingSharedVolumeFuseForDrain(liveGuest); err == nil || !strings.Contains(err.Error(), "stop/start is required") {
		t.Fatalf("dead rclone beneath potentially live guest error=%v, want stop/start fence", err)
	}
	if detached != 1 {
		t.Fatal("dead FUSE mount was detached beneath a potentially live guest")
	}

	recover := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverMissingSharedVolumeFuseForDrain(")
	detach := strings.Index(recover, "detachConfirmedDeadSharedVolumeFuseMountForDrain")
	retained := strings.Index(recover, "sharedVolumeCacheRetained(m)")
	restart := strings.Index(recover, "restartRetainedSharedVolumeFuseForDrainFn(m, c)")
	if detach < 0 || retained < 0 || restart < 0 || !(detach < retained && retained < restart) {
		t.Fatal("drain-only dead-rclone recovery does not detach the exact dead mount before reopening retained cache")
	}
}

func TestSharedVolumeOwnedRcloneExitRetainsProofAndReopensDirtyCache(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	for key, value := range map[string]string{
		"PT_VOLUME_S3_ENDPOINT": "http://127.0.0.1:9000", "PT_VOLUME_S3_REGION": "us-east-1",
		"PT_VOLUME_S3_BUCKET": "shared-test", "PT_VOLUME_S3_PREFIX": "shared-volumes",
		"PT_VOLUME_S3_ACCESS_KEY": "access", "PT_VOLUME_S3_SECRET_KEY": "secret",
	} {
		t.Setenv(key, value)
	}
	t.Setenv("PT_S3_BUCKET", "")
	t.Setenv("PT_S3_PREFIX", "")

	m := &sharedVolumeMount{
		AttachmentID: "att_owned_rclone_exit", VolumeID: "vol_owned_rclone_exit", OrgID: "org_owned_rclone_exit", SandboxID: "sbx_owned_rclone_exit",
		HostMount: filepath.Join(sharedVolumeAttachmentDir("att_owned_rclone_exit"), "mount"), ConfigPath: filepath.Join(sharedVolumeAttachmentDir("att_owned_rclone_exit"), "rclone.conf"),
		guestDetached: true, cleanupPhase: "guest-unmounted",
	}
	if err := os.MkdirAll(sharedVolumeCacheDir(m.HostMount), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedVolumeCacheDir(m.HostMount), "acknowledged-write"), []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(filepath.Dir(m.HostMount), "ready")
	signalled := filepath.Join(filepath.Dir(m.HostMount), "signalled")
	release := filepath.Join(filepath.Dir(m.HostMount), "release")
	cmd := startSharedVolumeFuseTestChild(t, "wait", ready, signalled, release)
	waitForSharedVolumeFuseTestFile(t, ready)
	process := adoptSharedVolumeFuseProcess(m, cmd, filepath.Join(filepath.Dir(m.HostMount), "rclone.rc.sock"))
	if process.pid <= 0 || process.start == 0 {
		t.Fatal("owned rclone test process has no stable identity")
	}
	if err := writeSharedVolumeMeta(m); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	waitForSharedVolumeFuseTestFile(t, signalled)
	if err := os.WriteFile(release, []byte("release"), 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case <-process.done:
	case <-time.After(5 * time.Second):
		t.Fatal("owned rclone exit was not reaped")
	}
	reaped := snapshotSharedVolumeFuseProcess(m)
	if reaped.cmd != nil || reaped.done != nil || reaped.pid != process.pid || reaped.start != process.start || reaped.rcSocket != process.rcSocket {
		t.Fatalf("waiter discarded dead-generation proof needed for recovery: %+v", reaped)
	}

	oldState := sharedVolumeMountStateForDrain
	oldDetach := detachConfirmedDeadSharedVolumeFuseMountForDrain
	oldRestart := restartRetainedSharedVolumeFuseForDrainFn
	detached, restarted := 0, 0
	sharedVolumeMountStateForDrain = func(string) (string, string, bool, error) {
		return "fuse.rclone", "platinum-volume:shared-test/shared-volumes/orgs/org_owned_rclone_exit/volumes/vol_owned_rclone_exit/data", true, nil
	}
	detachConfirmedDeadSharedVolumeFuseMountForDrain = func(string) error { detached++; return nil }
	restartRetainedSharedVolumeFuseForDrainFn = func(m *sharedVolumeMount, _ sharedVolumeConfig) error {
		retained, err := sharedVolumeCacheRetained(m)
		if err != nil || !retained {
			return fmt.Errorf("dirty cache was not retained for restart: retained=%v err=%v", retained, err)
		}
		restarted++
		return nil
	}
	t.Cleanup(func() {
		sharedVolumeMountStateForDrain = oldState
		detachConfirmedDeadSharedVolumeFuseMountForDrain = oldDetach
		restartRetainedSharedVolumeFuseForDrainFn = oldRestart
	})
	if err := recoverMissingSharedVolumeFuseForDrain(m); err != nil {
		t.Fatalf("same-agent dead-rclone dirty-cache recovery: %v", err)
	}
	if detached != 1 || restarted != 1 {
		t.Fatalf("dead-rclone convergence detached=%d restarted=%d, want 1/1", detached, restarted)
	}
}

func TestSharedVolumeUnmountedCacheImageIsRecoveryDebt(t *testing.T) {
	dir := t.TempDir()
	m := &sharedVolumeMount{AttachmentID: "att_cache_image", HostMount: filepath.Join(dir, "mount")}
	if err := os.WriteFile(sharedVolumeCacheImage(m.HostMount), []byte("retained-loopback-cache"), 0o600); err != nil {
		t.Fatal(err)
	}
	if retained, err := sharedVolumeCacheRetained(m); err != nil || !retained {
		t.Fatalf("unmounted cache image was incorrectly treated as clean: retained=%v err=%v", retained, err)
	}
	recover := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverMissingSharedVolumeFuseForDrain(")
	restart := funcBody(t, srcOf(t, "shared_volumes.go"), "func restartRetainedSharedVolumeFuseForDrain(")
	if !strings.Contains(recover, "restartRetainedSharedVolumeFuseForDrainFn(m, c)") {
		t.Fatal("retained cache recovery no longer delegates to the drain-only rclone restart")
	}
	for _, want := range []string{"sharedVolumeCacheRetained(m)", "startSharedVolumeFuse(m,", "validateOwnedSharedVolumeFuseForPublication", "recovery-rclone-ready"} {
		if !strings.Contains(recover+restart, want) {
			t.Fatalf("retained cache recovery lost %q", want)
		}
	}
}

func TestSharedVolumeCacheAdmissionReservesHardQuotaAndFreeFloor(t *testing.T) {
	prevAvailable := sharedVolumeAvailableBytes
	sharedVolumeCacheQuotaMu.Lock()
	prevReservations := sharedVolumeCacheReservations
	prevInitialized := sharedVolumeCacheReservationsInitialized
	sharedVolumeCacheReservations = map[string]bool{}
	sharedVolumeCacheReservationsInitialized = true
	sharedVolumeCacheQuotaMu.Unlock()
	t.Cleanup(func() {
		sharedVolumeCacheQuotaMu.Lock()
		sharedVolumeCacheReservations = prevReservations
		sharedVolumeCacheReservationsInitialized = prevInitialized
		sharedVolumeCacheQuotaMu.Unlock()
		sharedVolumeAvailableBytes = prevAvailable
	})
	sharedVolumeAvailableBytes = func(string) (int64, error) {
		return sharedVolumeCacheMinFreeBytes + sharedVolumeCacheQuotaBytes, nil
	}
	if err := reserveSharedVolumeCacheBudget("att_quota_one"); err != nil {
		t.Fatalf("first full quota reservation rejected: %v", err)
	}
	if err := reserveSharedVolumeCacheBudget("att_quota_two"); err == nil || !strings.Contains(err.Error(), "admission denied") {
		t.Fatalf("second attachment was admitted without another full quota plus free floor: %v", err)
	}
	releaseSharedVolumeCacheBudget("att_quota_one")
	if err := reserveSharedVolumeCacheBudget("att_quota_two"); err != nil {
		t.Fatalf("released quota was not reusable: %v", err)
	}
}

func TestSharedVolumeCacheReservationRestartSkipsCleanStoppedMetadata(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })

	sharedVolumeCacheQuotaMu.Lock()
	oldReservations := sharedVolumeCacheReservations
	oldInitialized := sharedVolumeCacheReservationsInitialized
	sharedVolumeCacheReservations = map[string]bool{}
	sharedVolumeCacheReservationsInitialized = false
	sharedVolumeCacheQuotaMu.Unlock()
	t.Cleanup(func() {
		sharedVolumeCacheQuotaMu.Lock()
		sharedVolumeCacheReservations = oldReservations
		sharedVolumeCacheReservationsInitialized = oldInitialized
		sharedVolumeCacheQuotaMu.Unlock()
	})

	cleanID := "att_clean_stopped"
	cleanDir := sharedVolumeAttachmentDir(cleanID)
	if err := os.MkdirAll(cleanDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// A stopped attachment intentionally retains this metadata for the next VM
	// start, but successful quiesce removed its loopback cache allocation.
	if err := os.WriteFile(filepath.Join(cleanDir, "attachment.json"), []byte(`{"attachment_id":"att_clean_stopped"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	allocatedID := "att_cache_allocated"
	allocatedMount := filepath.Join(sharedVolumeAttachmentDir(allocatedID), "mount")
	if err := os.MkdirAll(filepath.Dir(allocatedMount), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedVolumeCacheImage(allocatedMount), []byte("quota-image"), 0o600); err != nil {
		t.Fatal(err)
	}

	sharedVolumeCacheQuotaMu.Lock()
	initializeSharedVolumeCacheReservationsLocked()
	_, cleanReserved := sharedVolumeCacheReservations[cleanID]
	_, allocatedReserved := sharedVolumeCacheReservations[allocatedID]
	sharedVolumeCacheQuotaMu.Unlock()
	if cleanReserved {
		t.Fatal("clean stopped attachment metadata consumed a new 10GiB cache reservation after restart")
	}
	if !allocatedReserved {
		t.Fatal("existing cache image was not reserved after restart")
	}
}

func TestSharedVolumeCacheQuotaIsLoopbackAndFailsClosed(t *testing.T) {
	start := funcBody(t, srcOf(t, "shared_volumes.go"), "func startSharedVolumeFuse(")
	if !strings.Contains(start, "prepareSharedVolumeCacheQuota(hostMount, allowLegacyCache)") {
		t.Fatal("rclone was started without attaching the hard cache quota")
	}
	quota := funcBody(t, srcOf(t, "shared_volumes.go"), "func prepareSharedVolumeCacheQuota(")
	for _, want := range []string{"mkfs.ext4", "loop,nosuid,nodev,noexec", "sharedVolumeCacheQuotaBytes", "mount shared-volume cache quota"} {
		if !strings.Contains(quota, want) {
			t.Fatalf("cache quota is not enforceable/fail-closed: missing %q", want)
		}
	}
}

func TestSharedVolumeLegacyCacheCanOnlyBeReopenedForDrain(t *testing.T) {
	dir := t.TempDir()
	hostMount := filepath.Join(dir, "mount")
	if err := os.MkdirAll(sharedVolumeCacheDir(hostMount), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sharedVolumeCacheDir(hostMount), "prior-writeback"), []byte("dirty"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := prepareSharedVolumeCacheQuota(hostMount, false); err == nil || !strings.Contains(err.Error(), "pre-quota") {
		t.Fatalf("new guest attach accepted retained unbounded cache: %v", err)
	}
	if err := prepareSharedVolumeCacheQuota(hostMount, true); err != nil {
		t.Fatalf("recovery drain refused the only retained legacy cache: %v", err)
	}
	restart := funcBody(t, srcOf(t, "shared_volumes.go"), "func restartRetainedSharedVolumeFuseForDrain(")
	if !strings.Contains(restart, "m.Mode == \"ro\", true") {
		t.Fatal("retained legacy cache recovery was not explicitly drain-only")
	}
}

func TestSharedVolumeActiveOwnerIsEpochScoped(t *testing.T) {
	m := &sharedVolumeMount{AttachmentID: "att_epoch", SandboxID: "sbx_epoch", Epoch: 7}
	owner := sharedVolumeOwner{mount: m, sandboxID: m.SandboxID, epoch: m.Epoch}
	if !activeSharedVolumeOwns(owner, "sbx_epoch", 7) {
		t.Fatal("current owner was not recognized")
	}
	if activeSharedVolumeOwns(owner, "sbx_epoch", 8) {
		t.Fatal("old attachment owner incorrectly covers replacement VM epoch")
	}
}

func TestSharedVolumeRecoveryTreatsRemovedHotplugAsIdempotent(t *testing.T) {
	for _, output := range []string{"device ptsv-abc not found", "No such device", "unknown device id"} {
		if !sharedVolumeFSDeviceAlreadyAbsent(output) {
			t.Fatalf("removed hotplug output %q was not idempotent", output)
		}
	}
	if sharedVolumeFSDeviceAlreadyAbsent("permission denied") {
		t.Fatal("real remove-device error was hidden")
	}
}

func TestSharedVolumeBucketContract(t *testing.T) {
	for _, name := range []string{"platinum-shared-volumes", "test.bucket-01", "abc"} {
		if !validSharedVolumeBucketName(name) {
			t.Fatalf("valid bucket %q rejected", name)
		}
	}
	for _, name := range []string{"bad/name", "BadBucket", "_hidden", "ab", "a..b", "127.0.0.1", "999.999.999.999", strings.Repeat("a", 64)} {
		if validSharedVolumeBucketName(name) {
			t.Fatalf("invalid bucket %q accepted", name)
		}
	}
}

func TestSharedVolumeRejectsCASNamespaceOverlap(t *testing.T) {
	for key, value := range map[string]string{
		"PT_VOLUME_S3_ENDPOINT":   "http://127.0.0.1:9000",
		"PT_VOLUME_S3_REGION":     "us-east-1",
		"PT_VOLUME_S3_BUCKET":     "shared-bucket",
		"PT_VOLUME_S3_PREFIX":     "cas/volumes",
		"PT_VOLUME_S3_ACCESS_KEY": "access",
		"PT_VOLUME_S3_SECRET_KEY": "secret",
		"PT_S3_BUCKET":            "shared-bucket",
		"PT_S3_PREFIX":            "cas",
	} {
		t.Setenv(key, value)
	}
	if _, err := sharedVolumeConfigFromEnv(); err == nil || !strings.Contains(err.Error(), "overlaps CAS") {
		t.Fatalf("CAS/volume namespace overlap was accepted: %v", err)
	}
	t.Setenv("PT_VOLUME_S3_PREFIX", "tenant-volumes")
	if _, err := sharedVolumeConfigFromEnv(); err != nil {
		t.Fatalf("disjoint same-bucket namespace rejected: %v", err)
	}
}

func sharedVolumeArgValue(args []string, flag string) string {
	for i := range args[:len(args)-1] {
		if args[i] == flag {
			return args[i+1]
		}
	}
	return ""
}

func TestSharedVolumePathValidation(t *testing.T) {
	for _, p := range []string{"", "users/alice", "deep/path/with-unicode-\u2603"} {
		if err := validateSharedSubpath(p); err != nil {
			t.Fatalf("subpath %q rejected: %v", p, err)
		}
	}
	for _, p := range []string{"/absolute", "../x", "a/../x", "a//b", "a/%2e%2e/x", "a\\b", "a/"} {
		if err := validateSharedSubpath(p); err == nil {
			t.Fatalf("unsafe subpath %q accepted", p)
		}
	}
	for _, p := range []string{"/mnt/project", "/workspace/data", "/home/oai/share"} {
		if err := validateSharedMountPath(p); err != nil {
			t.Fatalf("mount path %q rejected: %v", p, err)
		}
	}
	for _, p := range []string{"/", "mnt/data", "/mnt//data", "/proc/x", "/etc/hosts", "/boot/kernel", "/root/.ssh", "/var/lib/x", "/mnt/../etc", "/mnt/%2e%2e/etc"} {
		if err := validateSharedMountPath(p); err == nil {
			t.Fatalf("unsafe mount path %q accepted", p)
		}
	}
}

func TestSharedVolumeSourceIsStableIDScoped(t *testing.T) {
	c := sharedVolumeConfig{Prefix: "platinum-volumes"}
	got := sharedVolumeSource(c, "org_abc", "vol_stable_id", "users/alice")
	want := "platinum-volumes/orgs/org_abc/volumes/vol_stable_id/data/users/alice"
	if got != want {
		t.Fatalf("source=%q want %q", got, want)
	}
	if sharedVolumeTag("att_one") != sharedVolumeTag("att_one") || sharedVolumeTag("att_one") == sharedVolumeTag("att_two") {
		t.Fatal("attachment tags must be deterministic and attachment-specific")
	}
}

func TestSharedVolumeRejectsCredentialPayload(t *testing.T) {
	for _, payload := range [][]byte{
		[]byte(`{"attachmentId":"att_1","accessKey":"not-allowed"}`),
		[]byte(`{"nested":{"secret_key":"not-allowed"}}`),
		[]byte(`{"token":"not-allowed"}`),
	} {
		if err := rejectSharedVolumePayloadCredentials(payload); err == nil {
			t.Fatalf("credential payload accepted: %s", payload)
		}
	}
	if err := rejectSharedVolumePayloadCredentials([]byte(`{"attachmentId":"att_1","volumeId":"vol_1"}`)); err != nil {
		t.Fatalf("ordinary payload rejected: %v", err)
	}
}

func TestSharedVolumeConfigNeverLeaksIntoChildEnvironment(t *testing.T) {
	t.Setenv("PT_VOLUME_S3_ACCESS_KEY", "only-in-config")
	t.Setenv("PT_VOLUME_S3_SECRET_KEY", "never-in-child")
	t.Setenv("PT_VOLUME_S3_ENDPOINT", "http://minio.local")
	t.Setenv("PT_S3_SECRET_KEY", "cas-secret")
	t.Setenv("ADMIN_TOKEN", "control-plane-secret")
	t.Setenv("PT_VSOCK_RPC_TOKEN", "guest-rpc-secret")
	t.Setenv("UNRELATED_PROVIDER_CREDENTIAL", "provider-secret")
	t.Setenv("PATH", "/usr/bin")
	got := sharedVolumeProcessEnv()
	for _, entry := range got {
		key, _, _ := strings.Cut(entry, "=")
		switch key {
		case "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR":
		default:
			t.Fatalf("FUSE child inherited non-allowlisted host setting %q", entry)
		}
	}
	if !slices.Contains(got, "PATH=/usr/bin") {
		t.Fatalf("FUSE child lost the minimal executable path: %#v", got)
	}
}

func TestSharedVolumeRcloneConfigIsRootOnly(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rclone.conf")
	c := sharedVolumeConfig{Endpoint: "http://127.0.0.1:9000", Region: "us-east-1", Bucket: "volumes", Prefix: "pt", AccessKey: "access", SecretKey: "secret"}
	if err := writeSharedVolumeRcloneConfig(path, c); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("config mode=%#o want 0600", info.Mode().Perm())
	}
}

func TestSharedVolumeFuseArgsUseBoundDataRootCache(t *testing.T) {
	hostMount := "/var/platinum/data/shared-volumes/attachments/att_1/mount"
	cacheDir := sharedVolumeCacheDir(hostMount)
	args := sharedVolumeFuseArgs(
		sharedVolumeConfig{Bucket: "volume-bucket"},
		"isolated/orgs/org_1/volumes/vol_1/data", hostMount, "/root-only/rclone.conf", cacheDir, "/var/platinum/data/shared-volumes/attachments/att_1/rclone.rc.sock", true,
	)
	if got, want := cacheDir, "/var/platinum/data/shared-volumes/attachments/att_1/cache"; got != want {
		t.Fatalf("cache directory=%q want %q", got, want)
	}
	if got := sharedVolumeArgValue(args, "--cache-dir"); got != cacheDir {
		t.Fatalf("cache dir arg=%q want %q", got, cacheDir)
	}
	if got := sharedVolumeArgValue(args, "--vfs-cache-max-size"); got != sharedVolumeVFSCacheMaxSize {
		t.Fatalf("cache cap=%q want %q", got, sharedVolumeVFSCacheMaxSize)
	}
	if got := sharedVolumeArgValue(args, "--vfs-cache-max-age"); got != sharedVolumeVFSCacheMaxAge {
		t.Fatalf("cache max age=%q want %q", got, sharedVolumeVFSCacheMaxAge)
	}
	if got := sharedVolumeArgValue(args, "--vfs-cache-poll-interval"); got != sharedVolumeVFSCachePollInterval {
		t.Fatalf("cache poll interval=%q want %q", got, sharedVolumeVFSCachePollInterval)
	}
	if got := sharedVolumeArgValue(args, "--vfs-handle-caching"); got != sharedVolumeVFSHandleCaching {
		t.Fatalf("handle cache=%q want %q", got, sharedVolumeVFSHandleCaching)
	}
	if got := sharedVolumeArgValue(args, "--poll-interval"); got != "0" {
		t.Fatalf("remote poll interval=%q want 0", got)
	}
	joined := strings.Join(args, "\x00")
	if !strings.Contains(joined, "--exclude\x00/.platinum-dir") || !strings.Contains(joined, "--exclude\x00**/.platinum-dir") {
		t.Fatalf("direct-API directory markers are not hidden at the FUSE boundary: %#v", args)
	}
	if !strings.Contains(strings.Join(args, "\x00"), "--read-only") {
		t.Fatal("read-only attachment did not pass rclone's enforced read-only option")
	}
	if got := sharedVolumeArgValue(args, "--rc-addr"); got != "unix:///var/platinum/data/shared-volumes/attachments/att_1/rclone.rc.sock" {
		t.Fatalf("rclone RC socket=%q want per-attachment Unix socket", got)
	}
	if !slices.Contains(args, "--rc-no-auth") {
		t.Fatal("Unix-socket rclone RC cannot serve durability/identity probes without --rc-no-auth")
	}
}

func TestSharedVolumeRCSocketIsPrivateUnixTransport(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "rclone.rc.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if err := os.Chmod(socket, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := secureSharedVolumeRCSocket(socket); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(socket)
	if err != nil || info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o600 {
		t.Fatalf("secured RC socket=%v mode=%#o want socket mode 0600", err, info.Mode().Perm())
	}

	requests := make(chan string, 1)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"diskCache":{"erroredFiles":0,"uploadsInProgress":0,"uploadsQueued":0}}`))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := sharedVolumeRCStats(ctx, socket); err != nil {
		t.Fatalf("Unix-socket rclone RC request: %v", err)
	}
	select {
	case got := <-requests:
		if got != "/vfs/stats" {
			t.Fatalf("RC path=%q want /vfs/stats", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Unix-socket RC server received no request")
	}

	args := sharedVolumeFuseArgs(sharedVolumeConfig{Bucket: "bucket"}, "orgs/o/volumes/v/data", "/mnt/fuse", "/root/rclone.conf", "/cache", socket, false)
	if got := sharedVolumeArgValue(args, "--rc-addr"); got != "unix://"+socket || strings.Contains(got, "127.0.0.1") {
		t.Fatalf("rclone RC address=%q want Unix socket only", got)
	}
}

func TestSharedVolumeRCStatsAcceptsVFSOffAndDrainStillFailsClosed(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "rclone.rc.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"inUse":1,"metadataCache":{"dirs":1,"files":0}}`))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	stats, err := sharedVolumeRCStats(ctx, socket)
	if err != nil {
		t.Fatalf("VFS-off RC readiness: %v", err)
	}
	if stats.DiskCache != nil {
		t.Fatalf("VFS-off stats unexpectedly reported disk cache: %#v", stats.DiskCache)
	}

	original := sharedVolumeRCStatsFn
	sharedVolumeRCStatsFn = func(context.Context, string) (sharedVolumeVFSStats, error) { return stats, nil }
	t.Cleanup(func() { sharedVolumeRCStatsFn = original })
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer drainCancel()
	if err := waitForSharedVolumeRcloneDrain(drainCtx, "att_vfs_off", socket); err == nil || !strings.Contains(err.Error(), "omitted disk cache") {
		t.Fatalf("RO/direct-S3 drain accepted missing disk cache: %v", err)
	}
}

func TestSharedVolumeBackendReadinessUsesExactStatWithoutListing(t *testing.T) {
	dir := t.TempDir()
	socket := filepath.Join(dir, "rclone.rc.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })

	requests := make(chan struct {
		path string
		body map[string]any
	}, 1)
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		requests <- struct {
			path string
			body map[string]any
		}{path: r.URL.Path, body: body}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"item":null}`))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := sharedVolumeBackendReady(ctx, socket, "volume-bucket", "isolated/orgs/org_1/volumes/vol_1/data/users/alice", "att_1"); err != nil {
		t.Fatalf("exact backend readiness: %v", err)
	}
	select {
	case got := <-requests:
		if got.path != "/operations/stat" {
			t.Fatalf("backend readiness endpoint=%q want /operations/stat", got.path)
		}
		if gotFS, want := got.body["fs"], "platinum-volume:volume-bucket"; gotFS != want {
			t.Fatalf("readiness fs=%#v want %q", gotFS, want)
		}
		if gotRemote, want := got.body["remote"], "isolated/orgs/org_1/volumes/vol_1/data/users/alice/.platinum-volume-readiness-att_1"; gotRemote != want {
			t.Fatalf("readiness remote=%#v want %q", gotRemote, want)
		}
		if _, listed := got.body["recurse"]; listed {
			t.Fatalf("readiness must not request a recursive volume listing: %#v", got.body)
		}
	case <-time.After(time.Second):
		t.Fatal("backend readiness did not reach private RC socket")
	}
}

func TestSharedVolumeBackendReadinessFailsClosedForAuthOutageAndTimeout(t *testing.T) {
	startServer := func(t *testing.T, handler http.Handler) string {
		t.Helper()
		socket := filepath.Join(t.TempDir(), "rclone.rc.sock")
		listener, err := net.Listen("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		server := &http.Server{Handler: handler}
		go func() { _ = server.Serve(listener) }()
		t.Cleanup(func() {
			_ = server.Close()
			_ = listener.Close()
		})
		return socket
	}
	probe := func(ctx context.Context, socket string) error {
		return sharedVolumeBackendReady(ctx, socket, "volume-bucket", "isolated/orgs/org_1/volumes/vol_1/data", "att_1")
	}

	t.Run("auth", func(t *testing.T) {
		socket := startServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "access denied", http.StatusForbidden)
		}))
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := probe(ctx, socket); err == nil || !strings.Contains(err.Error(), "returned 403") {
			t.Fatalf("auth failure was accepted or leaked an unexpected error: %v", err)
		}
	})

	t.Run("outage", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		socket := filepath.Join(t.TempDir(), "missing.rc.sock")
		if err := probe(ctx, socket); err == nil || !strings.Contains(err.Error(), "probe exact shared-volume backend path") {
			t.Fatalf("outage was accepted: %v", err)
		}
	})

	t.Run("timeout", func(t *testing.T) {
		socket := startServer(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer cancel()
		if err := probe(ctx, socket); err == nil || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("backend timeout was accepted: %v", err)
		}
	})
}

func TestSharedVolumeBackendReadinessRejectsMalformedIdentityBeforeRC(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := sharedVolumeBackendReady(ctx, "/not/used.sock", "volume-bucket", "../escape", "att_1"); err == nil || !strings.Contains(err.Error(), "source is invalid") {
		t.Fatalf("malformed source reached the backend readiness path: %v", err)
	}
	if err := sharedVolumeBackendReady(ctx, "/not/used.sock", "volume-bucket", "isolated/orgs/org_1/volumes/vol_1/data", "bad/attachment"); err == nil || !strings.Contains(err.Error(), "attachment_id") {
		t.Fatalf("malformed attachment identity reached the backend readiness path: %v", err)
	}

	start := funcBody(t, srcOf(t, "shared_volumes.go"), "func startSharedVolumeFuse(")
	probeAt := strings.Index(start, "sharedVolumeBackendReadyFn(")
	readyAt := strings.Index(start, "return nil")
	if probeAt < 0 || readyAt < 0 || probeAt > readyAt {
		t.Fatal("backend readiness must pass before FUSE start reports an attachment ready")
	}
	attach := funcBody(t, srcOf(t, "shared_volumes.go"), "func attachSharedVolumeLocked(")
	if strings.Index(attach, "startSharedVolumeFuse(") > strings.Index(attach, "startSharedVolumeVirtiofsd(") {
		t.Fatal("virtiofsd may not start before the FUSE backend readiness gate")
	}
}

func TestSharedVolumeLoggedCommandClosesParentFD(t *testing.T) {
	logFile, err := os.OpenFile(filepath.Join(t.TempDir(), "child.log"), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", "printf child-log")
	cmd.Stdout, cmd.Stderr = logFile, logFile
	if err := startSharedVolumeLoggedCommand(cmd, logFile); err != nil {
		t.Fatal(err)
	}
	if _, err := logFile.Write([]byte("parent-leak")); err == nil {
		t.Fatal("parent log descriptor remained open after child start")
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}

	failedLog, err := os.OpenFile(filepath.Join(t.TempDir(), "failed.log"), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := startSharedVolumeLoggedCommand(exec.Command("/definitely/missing/shared-volume-child"), failedLog); err == nil {
		t.Fatal("missing child unexpectedly started")
	}
	if _, err := failedLog.Write([]byte("parent-leak")); err == nil {
		t.Fatal("parent log descriptor remained open after failed child start")
	}
}

func TestSharedVolumeFuseCommandUsesBoundedTransientScope(t *testing.T) {
	snapshotLaunchState(t)
	rcloneArgs := []string{"mount", "remote:bucket", "/mnt/attachment"}

	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	scoped := sharedVolumeFuseCommand("/usr/bin/rclone", rcloneArgs, "att_scope_1", "")
	if scoped.Args[0] != "systemd-run" {
		t.Fatalf("scoped FUSE command=%v, want systemd-run wrapper", scoped.Args)
	}
	joined := strings.Join(scoped.Args, "\x00")
	for _, want := range []string{
		"--scope", "--quiet", "--collect", "--slice=pt-vms.slice",
		"--property=CPUWeight=100", "--property=IOWeight=100",
		"--property=TasksMax=128", "--property=MemoryMax=512M",
		"--\x00/usr/bin/rclone\x00mount\x00remote:bucket\x00/mnt/attachment",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("scoped rclone command missing %q: %v", want, scoped.Args)
		}
	}
	if strings.Contains(joined, "--no-block") {
		t.Fatalf("scoped rclone wrapper must remain waitable by the sole Cmd.Wait owner: %v", scoped.Args)
	}

	setLaunchMode(launchMode{Reason: "pt-vms.slice not loaded"})
	stillScoped := sharedVolumeFuseCommand("/usr/bin/rclone", rcloneArgs, "att_scope_1", "pt-sv-fuse-att_scope_1-race.scope")
	if stillScoped.Args[0] != "systemd-run" || !strings.Contains(strings.Join(stillScoped.Args, "\x00"), "--property=MemoryMax=512M") {
		t.Fatalf("capability refresh turned Shared rclone into a bare process: %v", stillScoped.Args)
	}
}

func TestSharedVolumeNamespaceFingerprintValidationAndMetadata(t *testing.T) {
	snapshotLaunchState(t)
	cfg := sharedVolumeConfig{
		Endpoint: "https://s3.example.test", Region: "fr-par", Bucket: "shared-volumes", Prefix: "shared/volumes",
	}
	fingerprint, err := sharedVolumeConfigFingerprint(cfg)
	if err != nil {
		t.Fatal(err)
	}
	oldCapability := sharedVolumeCapabilityForAttach
	sharedVolumeCapabilityForAttach = func() (int, string) { return sharedVolumeHostWireVersion, fingerprint }
	t.Cleanup(func() { sharedVolumeCapabilityForAttach = oldCapability })
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	if err := validateSharedVolumeNamespaceFingerprint(fingerprint, cfg); err != nil {
		t.Fatalf("matching namespace fingerprint rejected: %v", err)
	}
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	if err := validateSharedVolumeNamespaceFingerprint(fingerprint, cfg); err == nil || !strings.Contains(err.Error(), "scoped runtime") {
		t.Fatalf("uncapped shared-volume attach was accepted: %v", err)
	}
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	if err := validateSharedVolumeNamespaceFingerprint(strings.Repeat("a", 64), cfg); err == nil {
		t.Fatal("mismatched namespace fingerprint was accepted")
	}
	if err := validateSharedVolumeNamespaceFingerprint("ABC", cfg); err == nil {
		t.Fatal("malformed namespace fingerprint was accepted")
	}

	meta := sharedVolumeAttachmentMeta{
		AttachmentID: "att_fingerprint", VolumeID: "vol_fingerprint", OrgID: "org_fingerprint",
		NamespaceFingerprint: fingerprint, SandboxID: "sbx_fingerprint", MountPath: "/mnt/project", Mode: "rw",
	}
	path := filepath.Join(t.TempDir(), "attachment.json")
	body, err := json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := readSharedVolumeMeta(path)
	if err != nil || loaded.NamespaceFingerprint != fingerprint {
		t.Fatalf("namespace fingerprint metadata=(%q,%v), want (%q,nil)", loaded.NamespaceFingerprint, err, fingerprint)
	}
	meta.NamespaceFingerprint = strings.Repeat("A", 64)
	body, err = json.Marshal(meta)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSharedVolumeMeta(path); err == nil {
		t.Fatal("malformed persisted namespace fingerprint was accepted")
	}
}

func TestSharedVolumeGuestMountIDFence(t *testing.T) {
	execFn := func(_ string, cmd []string, _ time.Duration) (any, error) {
		if got := strings.Join(cmd, " "); !strings.Contains(got, "/proc/self/mountinfo") || !strings.Contains(got, "virtiofs") {
			t.Fatalf("mount identity probe=%q", got)
		}
		return map[string]any{"stdout": "481\n", "stderr": "", "exit_code": 0}, nil
	}
	id, mounted, err := sharedVolumeGuestMountIDWith(execFn, "sbx_test", "/mnt/shared")
	if err != nil || !mounted || id != "481" {
		t.Fatalf("mount identity=(%q,%v,%v), want (481,true,nil)", id, mounted, err)
	}

	absentFn := func(_ string, _ []string, _ time.Duration) (any, error) {
		return map[string]any{"stdout": "absent\n", "stderr": "", "exit_code": 0}, nil
	}
	if id, mounted, err := sharedVolumeGuestMountIDWith(absentFn, "sbx_test", "/mnt/shared"); err != nil || mounted || id != "" {
		t.Fatalf("absent mount identity=(%q,%v,%v)", id, mounted, err)
	}

	malformedFn := func(_ string, _ []string, _ time.Duration) (any, error) {
		return map[string]any{"stdout": "481 extra\n", "stderr": "", "exit_code": 0}, nil
	}
	if _, _, err := sharedVolumeGuestMountIDWith(malformedFn, "sbx_test", "/mnt/shared"); err == nil {
		t.Fatal("malformed guest mount identity was accepted")
	}

	deviceFn := func(_ string, cmd []string, _ time.Duration) (any, error) {
		if got := strings.Join(cmd, " "); !strings.Contains(got, "stat -Lc '%d'") || !strings.Contains(got, "/mnt/shared") {
			t.Fatalf("device identity probe=%q", got)
		}
		return map[string]any{"stdout": "42\n", "stderr": "", "exit_code": 0}, nil
	}
	if deviceID, err := sharedVolumeGuestMountDeviceIDWith(deviceFn, "sbx_test", "/mnt/shared"); err != nil || deviceID != "42" {
		t.Fatalf("device identity=(%q,%v), want (42,nil)", deviceID, err)
	}
	if _, err := sharedVolumeGuestMountDeviceIDWith(func(_ string, _ []string, _ time.Duration) (any, error) {
		return map[string]any{"stdout": "42 nope\n", "stderr": "", "exit_code": 0}, nil
	}, "sbx_test", "/mnt/shared"); err == nil {
		t.Fatal("malformed guest device identity was accepted")
	}
}

func TestSharedVolumeOpenFileDrainUsesBoundedStableGuestDeviceIdentityAcrossNamespacesAndMappings(t *testing.T) {
	execFn := func(_ string, cmd []string, timeout time.Duration) (any, error) {
		script := strings.Join(cmd, " ")
		for _, want := range []string{"mktemp -d /tmp/pt-shared-ref-scan.XXXXXX", "find /proc -mindepth 3 -maxdepth 3", "find-status", "/proc/[0-9]*/fd/[0-9]*", "/proc/[0-9]*/map_files/*", "NR <= 65537", "find_status\" -ne 0", "stable=0; iteration=$((iteration + 1))", "stat -Lc '%d'", "device_id='42'", "mount_id='481'", "-L \"$reference\"", "stable=$((stable + 1))", "65536"} {
			if !strings.Contains(script, want) {
				t.Fatalf("guest fd fence missing %q: %s", want, script)
			}
		}
		if strings.Contains(script, "/proc/self/ns/mnt") || strings.Contains(script, "same_namespace") {
			t.Fatalf("guest fd fence still excludes child mount namespaces: %s", script)
		}
		if timeout < time.Second {
			t.Fatalf("guest fd fence timeout=%s", timeout)
		}
		return map[string]any{"stdout": "", "stderr": "", "exit_code": 0}, nil
	}
	if err := waitForSharedVolumeGuestOpenFilesWith(execFn, "sbx_test", "481", "42", time.Second); err != nil {
		t.Fatal(err)
	}

	busyFn := func(_ string, _ []string, _ time.Duration) (any, error) {
		return map[string]any{"stdout": "", "stderr": "guest still has live shared-volume filesystem references", "exit_code": 75}, nil
	}
	if err := waitForSharedVolumeGuestOpenFilesWith(busyFn, "sbx_test", "481", "42", time.Second); err == nil {
		t.Fatal("open guest descriptor did not fail closed")
	}
}

func TestSharedVolumeRetainedMountNamespaceFenceUsesExactVirtiofsTag(t *testing.T) {
	const attachmentID = "att_child_mount_namespace"
	tag := sharedVolumeTag(attachmentID)
	if !strings.HasPrefix(tag, "ptsv-") || len(tag) != len("ptsv-")+24 {
		t.Fatalf("shared volume tag %q is not the real guest-visible ptsv tag", tag)
	}
	execFn := func(_ string, cmd []string, timeout time.Duration) (any, error) {
		script := strings.Join(cmd, " ")
		syntax := exec.Command("sh", "-n")
		syntax.Stdin = strings.NewReader(script)
		if out, err := syntax.CombinedOutput(); err != nil {
			t.Fatalf("guest mount namespace fence generated invalid shell: %v: %s", err, out)
		}
		for _, want := range []string{
			"tag='" + tag + "'", "/proc/self/mountinfo", "/proc/[0-9]*/mountinfo", "-v tag=\"$tag\"",
			"$(sep + 1) == \"virtiofs\"", "$(sep + 2) == tag", "stable=$((stable + 1))",
			"self_result=", "self_count", "guest self mountinfo was empty", "guest mountinfo process scan observed no processes",
			"4096", "65536", "exit 74", "exit 76", "exit 77", "exit 78", "exit 80",
		} {
			if !strings.Contains(script, want) {
				t.Fatalf("guest mount namespace fence missing %q: %s", want, script)
			}
		}
		if strings.Contains(script, "/proc/self/ns/mnt") || strings.Contains(script, "same_namespace") {
			t.Fatalf("guest mount namespace fence excludes child namespaces: %s", script)
		}
		if timeout < time.Second {
			t.Fatalf("guest mount namespace fence timeout=%s", timeout)
		}
		return map[string]any{"stdout": "", "stderr": "", "exit_code": 0}, nil
	}
	if err := waitForSharedVolumeGuestMountNamespacesClearWith(execFn, "sbx_test", attachmentID, time.Second); err != nil {
		t.Fatal(err)
	}

	for name, result := range map[string]map[string]any{
		"retained mount":      {"stdout": "", "stderr": "guest still retains shared-volume mount in a mount namespace", "exit_code": 75},
		"empty proc":          {"stdout": "", "stderr": "guest self mountinfo was empty", "exit_code": 77},
		"no proc processes":   {"stdout": "", "stderr": "guest mountinfo process scan observed no processes", "exit_code": 77},
		"unreadable proc":     {"stdout": "", "stderr": "guest mountinfo became unreadable", "exit_code": 77},
		"malformed mountinfo": {"stdout": "", "stderr": "guest mountinfo is malformed", "exit_code": 78},
		"work cap":            {"stdout": "", "stderr": "guest mountinfo line limit exceeded", "exit_code": 74},
	} {
		t.Run(name, func(t *testing.T) {
			if err := waitForSharedVolumeGuestMountNamespacesClearWith(func(_ string, _ []string, _ time.Duration) (any, error) {
				return result, nil
			}, "sbx_test", attachmentID, time.Second); err == nil {
				t.Fatal("unsafe guest mount namespace result was accepted")
			}
		})
	}
	if err := waitForSharedVolumeGuestMountNamespacesClearWith(execFn, "sbx_test", "bad/id", time.Second); err == nil {
		t.Fatal("malformed attachment ID was accepted for mount namespace fence")
	}
}

func TestSharedVolumeMountNamespaceFenceRunsBeforeFDDrainAndDeviceRemoval(t *testing.T) {
	detach := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeMountLocked(")
	namespaceFence := strings.Index(detach, "waitForSharedVolumeGuestMountNamespacesClear(m.SandboxID, m.AttachmentID")
	fdDrain := strings.Index(detach, "waitForSharedVolumeGuestOpenFiles(m.SandboxID, m.guestMountID, m.guestDeviceID")
	remove := strings.Index(detach, "chRemoveSharedFS(apiSock, m)")
	if namespaceFence < 0 || fdDrain < namespaceFence || remove < fdDrain {
		t.Fatal("shared-volume detach does not prove every guest mount namespace clear before fd drain and remove-device")
	}
}

func TestSharedVolumeDeviceFenceIsPersistedBeforeGuestUnmount(t *testing.T) {
	detach := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeMountLocked(")
	capture := strings.Index(detach, "sharedVolumeGuestMountDeviceID(m.SandboxID, m.MountPath)")
	persist := strings.Index(detach, "persist shared-volume guest mount/device identity")
	unmount := strings.Index(detach, "guestDrain :=")
	wait := strings.Index(detach, "waitForSharedVolumeGuestOpenFiles(m.SandboxID, m.guestMountID, m.guestDeviceID")
	if capture < 0 || persist < capture || unmount < persist || wait < unmount {
		t.Fatal("shared-volume detach does not persist the filesystem device fence before umount and use it before remove-device")
	}
	meta := srcOf(t, "shared_volumes.go")
	if !strings.Contains(meta, "GuestDeviceID") || !strings.Contains(meta, "guest_device_id") {
		t.Fatal("shared-volume device identity is not persisted for crash recovery")
	}
}

func TestHostInstallerPinsRcloneHandleCachingCapability(t *testing.T) {
	installerBytes, err := os.ReadFile("../../../../infra/scripts/host-install.sh")
	if err != nil {
		t.Skipf("installer not reachable from here: %v", err)
	}
	runtimeBytes, err := os.ReadFile("../../../../infra/scripts/reconcile-shared-volume-runtime.sh")
	if err != nil {
		t.Skipf("runtime reconciler not reachable from here: %v", err)
	}
	if !strings.Contains(string(installerBytes), "reconcile-shared-volume-runtime.sh") {
		t.Fatal("host installer does not invoke the canonical Shared Volume runtime reconciler")
	}
	runtime := string(runtimeBytes)
	for _, required := range []string{
		`RCLONE_VERSION="1.75.0"`,
		"266598b5c66a42b821571332013cc85a88ffcff8939cf0643861c8d033dd3a4a",
		"081c605cbf47ade3114e78db2130766a23281a12b79cdd5774b11dad6c6c0931",
		"sha256sum -c -",
		"rclone mount --help",
		"--vfs-handle-caching",
	} {
		if !strings.Contains(runtime, required) {
			t.Fatalf("Shared Volume runtime reconciler does not enforce %q", required)
		}
	}
}

func TestSharedVolumeMountIdentityUsesKernelCommandMount(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mountinfo")
	target := "/var/platinum/data/shared-volumes/attachments/att_1/mount"
	source := "platinum-volume:bucket/prefix/orgs/org_1/volumes/vol_1/data"
	contents := "34 22 0:31 / / rw,relatime - ext4 /dev/md1 rw\n" +
		"441 34 0:57 / " + target + " rw,nosuid,nodev,relatime - fuse.rclone " + source + " rw,user_id=0,group_id=0\n"
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	fstype, gotSource, err := sharedVolumeMountIdentityFrom(path, target)
	if err != nil {
		t.Fatal(err)
	}
	if fstype != "fuse.rclone" || gotSource != source {
		t.Fatalf("identity=(%q,%q) want=(%q,%q)", fstype, gotSource, "fuse.rclone", source)
	}
	if _, _, err := sharedVolumeMountIdentityFrom(path, target+"-other"); err == nil {
		t.Fatal("missing mount unexpectedly acquired an identity")
	}
}

func TestSharedVolumeMountStateDistinguishesConfirmedAbsenceFromReadFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mountinfo")
	if err := os.WriteFile(path, []byte("34 22 0:31 / / rw,relatime - ext4 /dev/md1 rw\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, present, err := sharedVolumeMountStateFrom(path, "/missing")
	if err != nil || present {
		t.Fatalf("confirmed absent mount = present:%v err:%v, want false,nil", present, err)
	}
	_, _, _, err = sharedVolumeMountStateFrom(path+"-missing", "/missing")
	if err == nil {
		t.Fatal("unreadable mountinfo was treated as an absent mount")
	}
}

func TestSharedVolumeFUSEMountMatchRequiresExactFreshIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mountinfo")
	target := "/var/platinum/data/shared-volumes/attachments/att_1/mount"
	want := "platinum-volume:bucket/prefix/orgs/org_1/volumes/vol_1/data"
	if err := os.WriteFile(path, []byte("34 22 0:31 / / rw,relatime - ext4 /dev/md1 rw\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if matched, err := sharedVolumeFUSEMountMatchesFrom(path, target, want); err != nil || matched {
		t.Fatalf("absent mount matched=%v err=%v, want false,nil", matched, err)
	}
	contents := "441 34 0:57 / " + target + " rw,nosuid,nodev,relatime - fuse.rclone " + want + " rw,user_id=0,group_id=0\n"
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	if matched, err := sharedVolumeFUSEMountMatchesFrom(path, target, want); err != nil || !matched {
		t.Fatalf("exact mount matched=%v err=%v, want true,nil", matched, err)
	}
	if matched, err := sharedVolumeFUSEMountMatchesFrom(path, target, want+"-other"); err == nil || matched {
		t.Fatalf("wrong source matched=%v err=%v, want false,error", matched, err)
	}
}

func TestSharedVolumeVirtiofsdDisablesItsSecondCacheOnly(t *testing.T) {
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	shared := launchSharedVolumeVirtiofsd("sbx_1", 1, 512, "/jail/shared.sock", "/attachment/mount")
	if err := setSharedVolumeVirtiofsdCacheNever(shared); err != nil {
		t.Fatal(err)
	}
	cacheValue := ""
	for i := 0; i+1 < len(shared.Args); i++ {
		if shared.Args[i] == "--cache" {
			cacheValue = shared.Args[i+1]
			break
		}
	}
	if cacheValue != "never" {
		t.Fatalf("shared virtiofsd cache=%q want never; args=%q", cacheValue, shared.Args)
	}
	if !strings.Contains(strings.Join(shared.Args, "\x00"), "--property=MemoryMax=512M") {
		t.Fatalf("shared virtiofsd has no hard memory bound: %q", shared.Args)
	}
	setLaunchMode(launchMode{Reason: "pt-vms.slice capability refreshed to unavailable"})
	stillScoped := launchSharedVolumeVirtiofsdWithScope("sbx_1", 1, 512, "/jail/shared-race.sock", "/attachment/mount", "pt-sv-virtiofs-race.scope")
	if stillScoped.Args[0] != "systemd-run" || !strings.Contains(strings.Join(stillScoped.Args, "\x00"), "--property=MemoryMax=512M") {
		t.Fatalf("capability refresh turned Shared virtiofsd into a bare process: %q", stillScoped.Args)
	}
	legacy := launchVirtiofsd("sbx_1", 1, 512, "/jail/generic.sock", "/jail/share")
	legacyCache := ""
	for i := 0; i+1 < len(legacy.Args); i++ {
		if legacy.Args[i] == "--cache" {
			legacyCache = legacy.Args[i+1]
			break
		}
	}
	if legacyCache != "auto" {
		t.Fatalf("generic virtiofsd cache=%q want unchanged auto", legacyCache)
	}
	if strings.Contains(strings.Join(legacy.Args, "\x00"), "--property=MemoryMax=") {
		t.Fatalf("generic cache=auto virtiofsd unexpectedly inherited the Shared-only cap: %q", legacy.Args)
	}
}

func TestSharedVolumeVirtiofsdStartRequiresScopedRuntime(t *testing.T) {
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	_, _, _, err := startSharedVolumeVirtiofsd(&sharedVolumeMount{AttachmentID: "att_scope_required"}, 1, 512, "/unused/mount", "/unused/socket", t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "scoped runtime is unavailable") {
		t.Fatalf("uncapped Shared virtiofsd start error=%v, want scoped-runtime refusal", err)
	}
}

func TestSharedVolumeDisconnectFenceSuppressesOnlyIntentionalRemoval(t *testing.T) {
	m := &sharedVolumeMount{virtiofsStop: make(chan struct{})}
	if sharedVolumeStopping(m) {
		t.Fatal("fresh supervisor unexpectedly stopping")
	}
	markSharedVolumeVirtiofsdDisconnecting(m)
	if !sharedVolumeStopping(m) {
		t.Fatal("remove-device disconnect was not fenced from supervisor recovery")
	}
	restoreSharedVolumeVirtiofsdSupervision(m)
	if sharedVolumeStopping(m) {
		t.Fatal("rollback did not restore supervisor recovery semantics")
	}
	close(m.virtiofsStop)
	if !sharedVolumeStopping(m) {
		t.Fatal("explicit daemon stop no longer fences supervisor recovery")
	}
}

func TestSharedVolumeFencesVirtiofsdBeforeEveryGuestLiveDeviceRemoval(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	detach := funcBody(t, src, "func detachSharedVolumeMountLocked(")
	firstRemove := strings.Index(detach, "chRemoveSharedFS(apiSock, m)")
	if firstRemove < 0 || strings.LastIndex(detach[:firstRemove], "markSharedVolumeVirtiofsdDisconnecting(m)") < 0 {
		t.Fatal("guest-live detach can remove-device before fencing its virtiofsd supervisor")
	}
	restore := funcBody(t, src, "func restoreSharedVolumeAfterFailedPauseLocked(")
	staleRemove := strings.Index(restore, "chRemoveSharedFS(apiSock, m)")
	if staleRemove < 0 || strings.LastIndex(restore[:staleRemove], "markSharedVolumeVirtiofsdDisconnecting(m)") < 0 {
		t.Fatal("rollback stale-device removal can race an unexpected virtiofsd remediation")
	}
	if !strings.Contains(restore, "restoreSharedVolumeVirtiofsdSupervision(m)") || !strings.Contains(restore, "restartSharedVolumeVirtiofsdForRollbackLocked(m, cpu, ramMb)") {
		t.Fatal("rollback did not restore a fresh supervised virtiofsd generation")
	}
}

func TestMountSharedVolumeInGuestRetriesPCIProbeWithoutTouchingFusePath(t *testing.T) {
	calls := 0
	sleeps := 0
	execFn := func(sandboxID string, cmd []string, timeout time.Duration) (any, error) {
		calls++
		if sandboxID != "sbx_1" || timeout != 15*time.Second || len(cmd) != 3 {
			t.Fatalf("unexpected guest exec: sandbox=%q cmd=%v timeout=%s", sandboxID, cmd, timeout)
		}
		if !strings.Contains(cmd[2], "/proc/mounts") || strings.Contains(cmd[2], "mountpoint") || strings.Contains(cmd[2], "stat ") {
			t.Fatalf("mount readiness command touches the FUSE path: %q", cmd[2])
		}
		if !strings.Contains(cmd[2], "mount -t virtiofs -o ro 'tag_1' '/mnt/data'") {
			t.Fatalf("read-only mount command missing: %q", cmd[2])
		}
		if calls < 3 {
			return map[string]any{"exit_code": 32, "stderr": "tag not ready"}, nil
		}
		return map[string]any{"exit_code": 0}, nil
	}
	if err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { sleeps++ }, "sbx_1", "/mnt/data", "tag_1", "ro", 5, true); err != nil {
		t.Fatal(err)
	}
	if calls != 3 || sleeps != 2 {
		t.Fatalf("calls=%d sleeps=%d want calls=3 sleeps=2", calls, sleeps)
	}
}

func TestMountSharedVolumeInGuestDoesNotRetryTransportTimeout(t *testing.T) {
	calls := 0
	execFn := func(string, []string, time.Duration) (any, error) {
		calls++
		return nil, context.DeadlineExceeded
	}
	err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { t.Fatal("unexpected retry sleep") }, "sbx_1", "/mnt/data", "tag_1", "rw", 25, true)
	if !errors.Is(err, context.DeadlineExceeded) || calls != 1 {
		t.Fatalf("err=%v calls=%d want deadline error after one call", err, calls)
	}
}

func TestSharedVolumeCHDeviceIDIsExplicitAndStable(t *testing.T) {
	m := &sharedVolumeMount{AttachmentID: "att_1", Tag: sharedVolumeTag("att_1"), SocketPath: "/jail/shared.sock"}
	arg := sharedVolumeAddFSArg(m)
	if !strings.Contains(arg, "id="+m.Tag+",") {
		t.Fatalf("add-fs lacks explicit device id: %q", arg)
	}
	if !strings.Contains(arg, "tag="+m.Tag+",") {
		t.Fatalf("add-fs lacks guest tag: %q", arg)
	}
	if got := sharedVolumeFSDeviceID(m); got != m.Tag {
		t.Fatalf("remove-device id=%q want %q", got, m.Tag)
	}
}

func TestSharedVolumeVirtiofsSupervisorMatchesDurableShareContract(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func superviseSharedVolumeVirtiofsd(")
	for _, want := range []string{
		"cmd.Wait()",                           // exactly one supervisor owns reaping from start
		"case <-m.published:",                  // no attach publication/Wait race
		"v.sharedVolumes[m.AttachmentID] == m", // attachment + epoch liveness fence
		"v.epoch == m.Epoch",
		"startSharedVolumeVirtiofsd(",
		"m.SocketPath",                      // CH reconnects to the same socket path
		"remediateSharedVolumeGuestSession", // reconnect alone does not heal a guest mount
		"maxRespawns   = 5",
	} {
		if !strings.Contains(fn, want) {
			t.Fatalf("shared virtiofsd supervisor lost durable-share invariant %q", want)
		}
	}
	stop := funcBody(t, srcOf(t, "shared_volumes.go"), "func stopSharedVolumeVirtiofsd(")
	if !strings.Contains(stop, "<-m.virtiofsDone") || strings.Contains(stop, "cmd.Wait()") {
		t.Fatal("teardown must wait for the supervisor to reap virtiofsd, not race a second Wait")
	}
	persist := strings.Index(fn, "persist respawned virtiofsd identity")
	remountAfterPersist := -1
	if persist >= 0 {
		if offset := strings.Index(fn[persist:], "remediateSharedVolumeGuestSession(m)"); offset >= 0 {
			remountAfterPersist = persist + offset
		}
	}
	if persist < 0 || remountAfterPersist < 0 || !strings.Contains(fn[persist:remountAfterPersist], "close(m.virtiofsStop)") || !strings.Contains(fn[persist:remountAfterPersist], "cmd = newCmd") {
		t.Fatal("virtiofsd replacement persistence failure can leave an unowned daemon or schedule a false remount")
	}
}

func TestSharedVolumePauseQuiescesBeforeSnapshotAndReattachesOnFailure(t *testing.T) {
	pause := funcBody(t, srcOf(t, "pause.go"), "func pauseAndSave(")
	quiesce := strings.Index(pause, "quiesceSharedVolumesForPause(sandboxID, v)")
	pauseCH := strings.Index(pause, "chRemote(30*time.Second, \"pause\")")
	if quiesce < 0 || pauseCH < 0 || quiesce > pauseCH {
		t.Fatal("pause must quiesce shared virtio-fs before Cloud Hypervisor snapshots it")
	}
	if !strings.Contains(pause, "reattachQuiescedSharedVolumes") || !strings.Contains(pause, "restoreQuiescedVolumes") {
		t.Fatal("pause/snapshot failure must reattach quiesced shared-volume metadata")
	}
	shared := funcBody(t, srcOf(t, "shared_volumes.go"), "func quiesceSharedVolumesForPause(")
	if !strings.Contains(shared, "detachSharedVolumeMount(m, true)") || !strings.Contains(shared, "unregisterSharedVolume(m)") {
		t.Fatal("pause quiesce must detach guest + CH device while retaining attachment metadata")
	}
	sanitize := strings.Index(pause, "sanitizeSharedVolumeSnapshotConfig(filepath.Join(snapDir, \"config.json\"))")
	meta := strings.Index(pause, "stopSnapMeta{")
	if sanitize < 0 || meta < 0 || sanitize > meta {
		t.Fatal("stop snapshot must sanitize shared fs config before publishing stop metadata")
	}
}

func TestSharedVolumePausePartialQuiesceRestoresOrPersistsDegradedState(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	quiesce := funcBody(t, src, "func quiesceSharedVolumesForPause(")
	detach := strings.Index(quiesce, "err := detachSharedVolumeMount(m, true)")
	successUnregister := strings.Index(quiesce, "unregisterSharedVolume(m)")
	if detach < 0 || successUnregister < 0 || detach > successUnregister {
		t.Fatal("pause quiesce no longer distinguishes detach failure from full clean detach")
	}
	errBranch := quiesce[detach:successUnregister]
	if strings.Contains(errBranch, "unregisterSharedVolume") || !strings.Contains(errBranch, "Keep a partially-detached mount registered") {
		t.Fatal("partial pause detach unregisters its only live rollback backend")
	}
	restore := funcBody(t, src, "func restoreSharedVolumeAfterFailedPauseLocked(")
	for _, want := range []string{"verifySharedVolumeRCIdentity", "add-fs", "mount -t virtiofs", "pause-rollback-failed", "remains guest-detached and degraded"} {
		if !strings.Contains(restore, want) {
			t.Fatalf("pause rollback lacks restore/degraded-state guarantee %q", want)
		}
	}
	pause := funcBody(t, srcOf(t, "pause.go"), "func pauseAndSave(")
	if !strings.Contains(pause, "rollback left attachment degraded") {
		t.Fatal("stop failure would hide a guest-detached shared attachment")
	}
}

func TestPatchSnapshotConfigDropsSharedVolumeDeviceInsteadOfRebindingIt(t *testing.T) {
	cfg := []byte(`{"fs":[{"id":"pt-share","tag":"pt-share","socket":"/old/virtiofs.sock"},{"id":"ptsv-deadbeef","tag":"ptsv-deadbeef","socket":"/old/shared-volume-ptsv-deadbeef.sock"}],"memory":{"mergeable":true}}`)
	patched, err := patchSnapshotConfig(cfg, "", "", "", "", "", "/new/virtiofs.sock")
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(patched, &got); err != nil {
		t.Fatal(err)
	}
	fs, ok := got["fs"].([]any)
	if !ok || len(fs) != 1 {
		t.Fatalf("shared-volume fs device survived snapshot patch: %s", patched)
	}
	device, ok := fs[0].(map[string]any)
	if !ok || device["tag"] != "pt-share" || device["socket"] != "/new/virtiofs.sock" {
		t.Fatalf("generic fs device was not the sole rewritten entry: %#v", fs)
	}
}

func TestSharedVolumeUsesChrootVirtiofsdWithoutObjectStoreXattrs(t *testing.T) {
	shared := funcBody(t, srcOf(t, "cgroup.go"), "func launchSharedVolumeVirtiofsdWithScope(")
	if !strings.Contains(shared, `"chroot", false, false`) {
		t.Fatal("shared virtiofsd must chroot and drop xattr/posix ACL passthrough")
	}
	start := funcBody(t, srcOf(t, "shared_volumes.go"), "func startSharedVolumeVirtiofsd(")
	if !strings.Contains(start, "launchSharedVolumeVirtiofsdWithScope(") {
		t.Fatal("shared mount did not select the constrained virtiofsd launcher")
	}
}

func TestSharedVolumeWedgeReapReleasesIPExactlyOnce(t *testing.T) {
	fn := funcBody(t, srcOf(t, "main.go"), "func reapStaleVM(")
	i := strings.Index(fn, "forceKillWedgedCHFromDisk(sandboxID)")
	if i < 0 {
		t.Fatal("reapStaleVM no longer calls the verified wedge killer")
	}
	segment := fn[i:]
	if strings.Contains(segment, "releaseIP(p.ipOct)") {
		t.Fatal("reapStaleVM double-releases an IP already owned by forceKillWedgedCHFromDisk")
	}
}

func TestSharedVolumeDeathAndWedgePathsUseOneDrain(t *testing.T) {
	main := srcOf(t, "main.go")
	for _, decl := range []string{
		"func releaseDeadVM(",
		"func reapStaleVM(",
		"func teardownVM(sandboxID string, keepDisk bool) {",
	} {
		if !strings.Contains(funcBody(t, main, decl), "cleanupSharedVolumesForTeardown(") {
			t.Fatalf("%s bypasses shared-volume drain", decl)
		}
	}
	pause := funcBody(t, srcOf(t, "pause.go"), "func forceKillWedgedCHFromDisk(")
	if !strings.Contains(pause, "cleanupSharedVolumesForSandboxFromDisk(") {
		t.Fatal("wedged recovered VMM cleanup bypasses persisted shared-volume drain")
	}
}

func TestSharedVolumeDeletePreservesUndrainedMountState(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func removeSharedVolumeMetadataForSandbox(")
	active := strings.Index(fn, "claimSharedVolumePending")
	intent := strings.Index(fn, "markSharedVolumeCleanupRequired(stale)")
	drain := strings.Index(fn, "detachSharedVolumeMount(stale, false)")
	remove := strings.Index(fn, "removeSharedVolumeAttachmentDir")
	if active < 0 || intent < 0 || drain < 0 || remove < 0 || active > intent || intent > drain || drain > remove {
		t.Fatal("delete must preserve active/undrained mount state until its durable drain succeeds")
	}
}

func TestSharedVolumeStaleCleanupRetiresCleanAttachmentDirectory(t *testing.T) {
	cleanup := funcBody(t, srcOf(t, "shared_volumes.go"), "func cleanupSharedVolumesForSandboxFromDisk(")
	if !strings.Contains(cleanup, "strings.Contains(phase, \"stale\")") || !strings.Contains(cleanup, "removeSharedVolumeAttachmentDir(meta.AttachmentID)") {
		t.Fatal("clean stale-host drain leaves credential/cache attachment state behind")
	}
}

func TestSharedVolumeRestoreSupersessionDrainsBeforeReplacementBoot(t *testing.T) {
	helper := funcBody(t, srcOf(t, "shared_volumes.go"), "func cleanupSupersededSharedVolumeAttachments(")
	for _, want := range []string{"maxSupersededSharedVolumeAttachments", "findCHPidForSock", "cleanupSupersededSharedVolumeAttachment", "wg.Wait()"} {
		if !strings.Contains(helper, want) {
			t.Fatalf("restore supersession lost bounded safe cleanup step %q", want)
		}
	}
	attachment := funcBody(t, srcOf(t, "shared_volumes.go"), "func cleanupSupersededSharedVolumeAttachment(")
	drain := strings.Index(attachment, "detachSharedVolumeMountAfterGuestDeath(m)")
	remove := strings.Index(attachment, "removeSharedVolumeAttachmentDir(attachmentID)")
	if drain < 0 || remove < 0 || drain > remove {
		t.Fatal("superseded attachment removed config/cache before its durable drain")
	}
	restore := funcBody(t, srcOf(t, "snapshot.go"), "func restoreVM(")
	stop := strings.Index(restore, "stopVM(sandboxID)")
	retire := strings.Index(restore, "cleanupSupersededSharedVolumeAttachments")
	boot := strings.Index(restore, "os.MkdirAll(jailDir")
	if stop < 0 || retire < 0 || boot < 0 || stop > retire || retire > boot {
		t.Fatal("restore can boot a new VMM before it retires superseded host mounts")
	}
	main := srcOf(t, "main.go")
	start := strings.Index(main, `case "sandbox.restore":`)
	end := strings.Index(main[start:], `case "sandbox.clone":`)
	if start < 0 || end < 0 || !strings.Contains(main[start:start+end], "supersededAttachmentIds") || !strings.Contains(main[start:start+end], "p.SupersededAttachmentIDs") {
		t.Fatal("restore payload does not carry superseded attachment IDs into host cleanup")
	}
}

func TestSharedVolumeMetadataCommitIsAttachmentSerialized(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	writer := funcBody(t, src, "func writeSharedVolumeMeta(")
	for _, want := range []string{"sharedVolumeMetadataLock", "lock.Lock()", "snapshotSharedVolumeFuseProcess", "snapshotSharedVolumeVirtiofsProcess", "persistSharedVolumeMetaLocked"} {
		if !strings.Contains(writer, want) {
			t.Fatalf("metadata commit lost serialization/durability step %q", want)
		}
	}
	persist := funcBody(t, src, "func persistSharedVolumeMetaLocked(")
	for _, want := range []string{"f.Sync()", "os.Rename", "dir.Sync()"} {
		if !strings.Contains(persist, want) {
			t.Fatalf("metadata commit lost durability step %q", want)
		}
	}
	supervisor := funcBody(t, src, "func superviseSharedVolumeVirtiofsd(")
	if !strings.Contains(supervisor, "writeSharedVolumeVirtiofsProcessMeta(m)") || strings.Contains(supervisor, "writeSharedVolumeMeta(m)") {
		t.Fatal("async virtiofs supervisor must not read cleanupMu-owned lifecycle fields")
	}
}

func TestSharedVolumeTeardownWriterOnlyCoversRegistryRemoval(t *testing.T) {
	main := srcOf(t, "main.go")
	for _, decl := range []string{"func reapStaleVM(", "func releaseDeadVM(", "func teardownVM("} {
		fn := funcBody(t, main, decl)
		unlock := strings.Index(fn, "sharedVolumeTeardownMu.Unlock()")
		cleanup := strings.Index(fn, "cleanupSharedVolumesForTeardown(")
		if unlock < 0 || cleanup < 0 || unlock > cleanup {
			t.Fatalf("%s holds shared-volume admission writer through slow teardown", decl)
		}
	}
}

func TestSharedVolumeExplicitDetachDoesNotBecomeAbandonedAttachDebt(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeLocked(")
	if strings.Contains(fn, "markSharedVolumeCleanupRequired(") {
		t.Fatal("explicit detach marked a still-CP-attached published mount as destructive startup cleanup debt")
	}
	if !strings.Contains(fn, "detachSharedVolumeMountLocked(m, true)") || !strings.Contains(fn, "removeSharedVolumeAttachmentDir(attachmentID)") {
		t.Fatal("explicit detach lost its durable drain-before-metadata-removal sequence")
	}
	midDetach := sharedVolumeAttachmentMeta{CleanupPhase: "guest-unmounted", GuestDetached: true, GuestMountMayExist: false, CleanupRequired: false}
	if sharedVolumeRecoveryRequiresCleanup(midDetach) {
		t.Fatal("startup would destroy a published attachment whose explicit detach crashed before CP acknowledgement")
	}
	unpublished := sharedVolumeAttachmentMeta{CleanupPhase: "assembling", CleanupRequired: true}
	if !sharedVolumeRecoveryRequiresCleanup(unpublished) {
		t.Fatal("startup stopped recognizing an unpublished failed attach as cleanup debt")
	}
}

func TestSharedVolumeConfirmedDeadDrainClearsOldGuestIdentityForFreshEpoch(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: "att_dead_epoch", VolumeID: "vol_dead_epoch", OrgID: "org_dead_epoch",
		NamespaceFingerprint: strings.Repeat("e", 64), SandboxID: "sbx_dead_epoch", MountPath: "/mnt/project", Mode: "rw",
		CleanupPhase: "attached", GuestMountMayExist: true, DeviceMayExist: true, GuestMountID: "321", GuestDeviceID: "0:99",
	}
	dir := sharedVolumeAttachmentDir(meta.AttachmentID)
	if err := os.MkdirAll(filepath.Join(dir, "mount"), 0o700); err != nil {
		t.Fatal(err)
	}
	mount := sharedVolumeMountFromMeta(meta, dir, filepath.Join(dataRoot, "vms", meta.SandboxID), 41)
	if err := detachSharedVolumeMountAfterGuestDeath(mount); err != nil {
		t.Fatalf("confirmed-dead drain: %v", err)
	}
	persisted, err := readSharedVolumeMeta(sharedVolumeMetaPath(meta.AttachmentID))
	if err != nil {
		t.Fatal(err)
	}
	if persisted.GuestMountMayExist || persisted.DeviceMayExist || persisted.GuestMountID != "" || persisted.GuestDeviceID != "" || !persisted.GuestDetached {
		t.Fatalf("confirmed-dead drain retained stale guest identity: %+v", persisted)
	}
	if persisted.CleanupPhase != "drained" {
		t.Fatalf("confirmed-dead cleanup phase=%q, want drained", persisted.CleanupPhase)
	}
	fresh := sharedVolumeMountFromMeta(persisted, dir, filepath.Join(dataRoot, "vms", meta.SandboxID), 42)
	if fresh.guestMountMayExist || fresh.deviceMayExist || fresh.guestMountID != "" || fresh.guestDeviceID != "" {
		t.Fatalf("fresh epoch inherited old guest/device identity: %+v", fresh)
	}
}

func TestSharedVolumeLegacyDrainedMetadataNormalizesBeforeFreshEpochProbe(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	legacy := sharedVolumeAttachmentMeta{
		AttachmentID: "att_legacy_drained", VolumeID: "vol_legacy_drained", OrgID: "org_legacy_drained",
		NamespaceFingerprint: strings.Repeat("f", 64), SandboxID: "sbx_legacy_drained", MountPath: "/mnt/project", Mode: "ro",
		CleanupPhase: "drained", GuestMountMayExist: true, DeviceMayExist: true, GuestMountID: "654", GuestDeviceID: "0:88",
	}
	dir := sharedVolumeAttachmentDir(legacy.AttachmentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	metadataLock := sharedVolumeMetadataLock(legacy.AttachmentID)
	metadataLock.Lock()
	err := persistSharedVolumeMetaLocked(legacy)
	metadataLock.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	normalized, err := normalizeDrainedSharedVolumeMetaForRecovery(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if normalized.GuestMountMayExist || normalized.DeviceMayExist || normalized.GuestMountID != "" || normalized.GuestDeviceID != "" || !normalized.GuestDetached {
		t.Fatalf("legacy drained record was not fenced from the fresh guest: %+v", normalized)
	}
	recovery := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverSharedVolumeReservationLocked(")
	normalize := strings.Index(recovery, "normalizeDrainedSharedVolumeMetaForRecovery(meta)")
	staleCleanup := strings.Index(recovery, "detachSharedVolumeForRecoveryLocked(stale, true)")
	attach := strings.Index(recovery, "attachReservedSharedVolumeLocked(meta)")
	if normalize < 0 || staleCleanup < 0 || attach < 0 || !(normalize < staleCleanup && staleCleanup < attach) {
		t.Fatal("fresh-epoch recovery can probe stale drained guest identity or skip replacement attach")
	}
}

func TestSharedVolumeBootRecoveryIsAsynchronous(t *testing.T) {
	src := srcOf(t, "main.go")
	heartbeat := strings.Index(src, "go func() { defer guard(\"heartbeat\"); heartbeatLoop(ctx) }()")
	reservation := strings.Index(src, "sharedVolumeRecoveryReservations := reservePersistedSharedVolumeAttachments()")
	recovery := strings.Index(src, "recoverSharedVolumes(sharedVolumeRecoveryReservations)")
	poll := strings.Index(src, "\tpollLoop(ctx)")
	if heartbeat < 0 || reservation < 0 || recovery < 0 || poll < 0 {
		t.Fatal("main no longer starts heartbeat, reserves persisted attachments, starts async recovery, and polls commands")
	}
	if !(heartbeat < reservation && reservation < recovery && recovery < poll) {
		t.Fatal("heartbeat must start before the synchronous reservation scan, and reservation/recovery must precede command polling")
	}
}

func TestSharedVolumeStartupReservationFencesRedeliveryUntilRecoveryReleases(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	sharedVolumeMu.Lock()
	oldPending := sharedVolumePending
	sharedVolumePending = map[string]bool{}
	sharedVolumeMu.Unlock()
	t.Cleanup(func() {
		sharedVolumeMu.Lock()
		sharedVolumePending = oldPending
		sharedVolumeMu.Unlock()
	})

	const attachmentID = "att_startup_reservation"
	dir := sharedVolumeAttachmentDir(attachmentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	meta := `{"attachment_id":"att_startup_reservation","volume_id":"vol_startup","organization_id":"org_startup","sandbox_id":"sbx_startup_reservation","mount_path":"/mnt/project","subpath":"","mode":"rw"}`
	if err := os.WriteFile(filepath.Join(dir, "attachment.json"), []byte(meta), 0o600); err != nil {
		t.Fatal(err)
	}

	reservations := reservePersistedSharedVolumeAttachments()
	if len(reservations) != 1 || reservations[0].meta.AttachmentID != attachmentID {
		t.Fatalf("reservations=%v, want %s", reservations, attachmentID)
	}
	if claimSharedVolumePending(attachmentID) {
		t.Fatal("redelivered shared_attach acquired a startup-reserved attachment ID")
	}
	if err := requireNewSharedVolumeAttachmentState(attachmentID); err == nil {
		t.Fatal("normal attach accepted pre-existing persisted attachment state")
	}
	recoverSharedVolumes(reservations)
	if !claimSharedVolumePending(attachmentID) {
		t.Fatal("startup recovery did not release its attachment reservation")
	}
	releaseSharedVolumePending(attachmentID)
}

func TestSharedVolumeStartupRedeliveryWaitsForDelayedMatchingActiveRecovery(t *testing.T) {
	const attachmentID = "att_startup_success"
	fingerprint := strings.Repeat("a", 64)
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: attachmentID, VolumeID: "vol_startup_success", OrgID: "org_startup_success",
		NamespaceFingerprint: fingerprint, SandboxID: "sbx_startup_success", MountPath: "/mnt/project", Subpath: "users/alice", Mode: "ro",
	}
	mount := &sharedVolumeMount{
		AttachmentID: attachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID,
		NamespaceFingerprint: fingerprint, SandboxID: meta.SandboxID, MountPath: meta.MountPath, Subpath: meta.Subpath, Mode: meta.Mode, Epoch: 41,
	}
	flight := &sharedVolumeRecoveryFlight{meta: meta, done: make(chan struct{})}
	sharedVolumeRecoveryFlights.Store(attachmentID, flight)
	t.Cleanup(func() { sharedVolumeRecoveryFlights.Delete(attachmentID) })
	vmsMu.Lock()
	oldVM := vms[meta.SandboxID]
	vms[meta.SandboxID] = &vmEntry{apiSock: "/tmp/current.sock", epoch: mount.Epoch, sharedVolumes: map[string]*sharedVolumeMount{attachmentID: mount}}
	vmsMu.Unlock()
	publishSharedVolume(mount)
	t.Cleanup(func() {
		clearActiveSharedVolume(mount)
		vmsMu.Lock()
		if oldVM == nil {
			delete(vms, meta.SandboxID)
		} else {
			vms[meta.SandboxID] = oldVM
		}
		vmsMu.Unlock()
	})
	type attachResult struct {
		mount *sharedVolumeMount
		err   error
	}
	result := make(chan attachResult, 1)
	go func() {
		got, err := attachSharedVolume(attachmentID, meta.VolumeID, meta.OrgID, fingerprint, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode)
		result <- attachResult{mount: got, err: err}
	}()
	select {
	case early := <-result:
		t.Fatalf("redelivery returned before recovery completed: %+v", early)
	case <-time.After(10 * time.Millisecond):
	}
	flight.complete(mount, nil)
	completed := <-result
	got, err := completed.mount, completed.err
	if err != nil || got != mount {
		t.Fatalf("matching redelivery result=(%p,%v), want active recovered mount %p", got, err, mount)
	}
	if _, err := attachSharedVolume(attachmentID, meta.VolumeID, meta.OrgID, fingerprint, meta.SandboxID, meta.MountPath, "users/bob", meta.Mode); err == nil || !strings.Contains(err.Error(), "identity conflicts") {
		t.Fatalf("mismatched redelivery error=%v, want identity conflict", err)
	}
}

func TestSharedVolumeStartupRedeliveryReturnsRecoveryFailureWithoutSyntheticTimeout(t *testing.T) {
	fingerprint := strings.Repeat("b", 64)
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: "att_startup_failure", VolumeID: "vol_startup_failure", OrgID: "org_startup_failure",
		NamespaceFingerprint: fingerprint, SandboxID: "sbx_startup_failure", MountPath: "/mnt/project", Mode: "ro",
	}
	failed := &sharedVolumeRecoveryFlight{meta: meta, done: make(chan struct{})}
	failed.complete(nil, errors.New("measured recovery failure"))
	if _, err := waitForSharedVolumeRecoveryFlight(failed, meta.VolumeID, meta.OrgID, fingerprint, meta.SandboxID, meta.MountPath, meta.Subpath, meta.Mode); err == nil || !strings.Contains(err.Error(), "measured recovery failure") {
		t.Fatalf("failure result=%v, want underlying recovery error", err)
	}
	waiter := funcBody(t, srcOf(t, "shared_volumes.go"), "func waitForSharedVolumeRecoveryFlight(")
	if strings.Contains(waiter, "time.NewTimer") || strings.Contains(waiter, "timer.C") {
		t.Fatal("recovery join can return a terminal timeout while its owner may still publish a live mount")
	}
}

func TestSharedVolumeDetachDuringStartupRecoveryCannotRaceLateReattach(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })

	const attachmentID = "att_detach_startup_flight"
	fingerprint := strings.Repeat("c", 64)
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: attachmentID, VolumeID: "vol_detach_startup", OrgID: "org_detach_startup",
		NamespaceFingerprint: fingerprint, SandboxID: "sbx_detach_startup", MountPath: "/mnt/project", Mode: "rw",
	}
	attachmentDir := sharedVolumeAttachmentDir(attachmentID)
	hostMount := filepath.Join(attachmentDir, "mount")
	if err := os.MkdirAll(hostMount, 0o700); err != nil {
		t.Fatal(err)
	}
	mount := sharedVolumeMountFromMeta(meta, attachmentDir, filepath.Join(dataRoot, "vms", meta.SandboxID), 73)
	if err := writeSharedVolumeMeta(mount); err != nil {
		t.Fatal(err)
	}

	flight := &sharedVolumeRecoveryFlight{meta: meta, done: make(chan struct{})}
	sharedVolumeRecoveryFlights.Store(attachmentID, flight)
	t.Cleanup(func() { sharedVolumeRecoveryFlights.Delete(attachmentID) })
	vmsMu.Lock()
	savedVMs := vms
	vms = map[string]*vmEntry{
		meta.SandboxID: {apiSock: "/tmp/current.sock", epoch: mount.Epoch, sharedVolumes: map[string]*sharedVolumeMount{attachmentID: mount}},
	}
	vmsMu.Unlock()
	publishSharedVolume(mount)
	t.Cleanup(func() {
		clearActiveSharedVolume(mount)
		vmsMu.Lock()
		vms = savedVMs
		vmsMu.Unlock()
	})

	// This lock is the startup recovery owner: it publishes both the active
	// generation and the exact flight result before releasing lifecycle control.
	attachmentLock := sharedVolumeAttachmentLock(attachmentID)
	attachmentLock.Lock()
	result := make(chan error, 1)
	go func() { result <- detachSharedVolume(attachmentID, meta.SandboxID, meta.MountPath) }()
	select {
	case err := <-result:
		attachmentLock.Unlock()
		t.Fatalf("detach returned before startup recovery completed: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	flight.complete(mount, nil)
	select {
	case err := <-result:
		attachmentLock.Unlock()
		t.Fatalf("detach returned before the recovery owner released the lifecycle generation: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	attachmentLock.Unlock()

	select {
	case err := <-result:
		if err != nil {
			t.Fatalf("detach joined successful recovery but failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("detach did not finish after startup recovery released the lifecycle lock")
	}
	vmsMu.Lock()
	_, stillMounted := vms[meta.SandboxID].sharedVolumes[attachmentID]
	vmsMu.Unlock()
	if stillMounted {
		t.Fatal("startup recovery mount was still registered after detach success")
	}
	if _, active := activeSharedVolume(attachmentID); active {
		t.Fatal("startup recovery published a late active mount after detach success")
	}
	if _, exists := sharedVolumeRecoveryFlights.Load(attachmentID); exists {
		t.Fatal("completed startup recovery flight survived successful detach")
	}
}

func TestSharedVolumeRecoveryRegistrationRejectsRecordRemovedByDetach(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: "att_stale_recovery_registration", VolumeID: "vol_stale_recovery", OrgID: "org_stale_recovery",
		NamespaceFingerprint: strings.Repeat("d", 64), SandboxID: "sbx_stale_recovery", MountPath: "/mnt/project", Mode: "rw",
	}
	dir := sharedVolumeAttachmentDir(meta.AttachmentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	metadataLock := sharedVolumeMetadataLock(meta.AttachmentID)
	metadataLock.Lock()
	err := persistSharedVolumeMetaLocked(meta)
	metadataLock.Unlock()
	if err != nil {
		t.Fatal(err)
	}

	lock := sharedVolumeAttachmentLock(meta.AttachmentID)
	lock.Lock()
	result := make(chan error, 1)
	go func() {
		_, err := registerSharedVolumeRecoveryFlight(meta, dir)
		result <- err
	}()
	if err := os.RemoveAll(dir); err != nil {
		lock.Unlock()
		t.Fatal(err)
	}
	lock.Unlock()
	if err := <-result; err == nil || !strings.Contains(err.Error(), "revalidate") {
		t.Fatalf("stale recovery registration error=%v, want removed-record rejection", err)
	}
	if _, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); exists {
		sharedVolumeRecoveryFlights.Delete(meta.AttachmentID)
		t.Fatal("stale metadata registered a recovery flight after detach removed it")
	}
}

func TestSharedVolumeRecoveryFlightsRetireByExactLifecycleGeneration(t *testing.T) {
	oldDataRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldDataRoot })
	meta := sharedVolumeAttachmentMeta{
		AttachmentID: "att_recovery_generations", VolumeID: "vol_recovery_generations", OrgID: "org_recovery_generations",
		NamespaceFingerprint: strings.Repeat("9", 64), SandboxID: "sbx_recovery_generations", MountPath: "/mnt/project", Mode: "rw",
	}
	dir := sharedVolumeAttachmentDir(meta.AttachmentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	metadataLock := sharedVolumeMetadataLock(meta.AttachmentID)
	metadataLock.Lock()
	err := persistSharedVolumeMetaLocked(meta)
	metadataLock.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sharedVolumeRecoveryFlights.Delete(meta.AttachmentID) })

	failed, err := registerSharedVolumeRecoveryFlight(meta, dir)
	if err != nil {
		t.Fatal(err)
	}
	failure := errors.New("measured startup failure")
	failed.complete(nil, failure)
	retireSharedVolumeRecoveryFlightWithoutMount(failed, nil, failure)
	if _, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); exists {
		t.Fatal("failed recovery result blocked a retry")
	}

	stoppedAtBoot, err := registerSharedVolumeRecoveryFlight(meta, dir)
	if err != nil {
		t.Fatal(err)
	}
	stoppedAtBoot.complete(nil, nil)
	retireSharedVolumeRecoveryFlightWithoutMount(stoppedAtBoot, nil, nil)
	if _, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); exists {
		t.Fatal("stopped-at-boot nil recovery blocked a later sandbox start")
	}

	for cycle := uint64(1); cycle <= 2; cycle++ {
		flight, err := registerSharedVolumeRecoveryFlight(meta, dir)
		if err != nil {
			t.Fatalf("stop/start cycle %d registration: %v", cycle, err)
		}
		mount := &sharedVolumeMount{
			AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID, OrgID: meta.OrgID, NamespaceFingerprint: meta.NamespaceFingerprint,
			SandboxID: meta.SandboxID, MountPath: meta.MountPath, Mode: meta.Mode, Epoch: cycle,
		}
		publishSharedVolume(mount)
		flight.complete(mount, nil)
		if got, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); !exists || got != flight {
			t.Fatalf("successful cycle %d result was not retained for command redelivery", cycle)
		}
		clearActiveSharedVolume(mount) // pause/CH death/supervisor replacement
		if _, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); exists {
			t.Fatalf("successful cycle %d result survived exact mount retirement", cycle)
		}
	}

	current := &sharedVolumeMount{AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID, Epoch: 99}
	currentFlight := &sharedVolumeRecoveryFlight{meta: meta, done: make(chan struct{})}
	currentFlight.complete(current, nil)
	sharedVolumeRecoveryFlights.Store(meta.AttachmentID, currentFlight)
	retireSharedVolumeRecoveryFlightForMount(&sharedVolumeMount{AttachmentID: meta.AttachmentID, SandboxID: meta.SandboxID, Epoch: 98})
	if got, exists := sharedVolumeRecoveryFlights.Load(meta.AttachmentID); !exists || got != currentFlight {
		t.Fatal("old supervisor generation retired the replacement recovery result")
	}
}

func TestSharedVolumeStartupRecoveryPublishesResultBeforeReleasingClaim(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	owner := funcBody(t, src, "func recoverSharedVolumeReservation(")
	lock := strings.Index(owner, "attachmentLock.Lock()")
	recover := strings.Index(owner, "recoverSharedVolumeReservationLocked(reservation)")
	complete := strings.Index(owner, "reservation.flight.complete(mount, err)")
	if lock < 0 || recover < 0 || complete < 0 || !(lock < recover && recover < complete) {
		t.Fatal("startup recovery must hold the attachment lifecycle lock through stale cleanup, replacement publication, and result publication")
	}
	worker := funcBody(t, src, "func recoverSharedVolumes(")
	call := strings.Index(worker, "recoverSharedVolumeReservation(reservation)")
	release := strings.Index(worker, "releaseSharedVolumePending(reservation.meta.AttachmentID)")
	if call < 0 || release < 0 || call > release {
		t.Fatal("startup recovery must publish its exact result before releasing attachment ownership")
	}
	if !strings.Contains(worker, "sharedVolumeStartupRecoveryWorkers") || !strings.Contains(worker, "go func()") {
		t.Fatal("startup recovery regressed to one serial worker for every attachment")
	}
}

func TestSharedVolumeLifecycleOrdersLegacyNestedMountsDeepestFirst(t *testing.T) {
	mounts := []*sharedVolumeMount{
		{AttachmentID: "parent", MountPath: "/mnt/project"},
		{AttachmentID: "sibling", MountPath: "/workspace"},
		{AttachmentID: "child", MountPath: "/mnt/project/cache"},
	}
	sortSharedVolumeMountsDeepestFirst(mounts)
	if mounts[0].AttachmentID != "child" {
		t.Fatalf("first mount=%s, want deepest child", mounts[0].AttachmentID)
	}
	parent, child := -1, -1
	for i, mount := range mounts {
		if mount.AttachmentID == "parent" {
			parent = i
		}
		if mount.AttachmentID == "child" {
			child = i
		}
	}
	if child < 0 || parent < 0 || child >= parent {
		t.Fatalf("nested order=%v, child must precede parent", mounts)
	}
}
