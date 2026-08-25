package main

import (
	"context"
	"encoding/json"
	"errors"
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
	process := sharedVolumeFuseProcess{generation: 1, cmd: cmd, done: done, rcAddr: "127.0.0.1:1"}
	m.fuseGeneration = process.generation
	m.FuseCmd, m.fuseDone, m.RCAddr = cmd, done, process.rcAddr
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
	if meta.FusePID != 0 || meta.FuseStart != 0 || meta.RCAddr != "" {
		t.Fatalf("reaped identity persisted as pid=%d start=%d rc=%q", meta.FusePID, meta.FuseStart, meta.RCAddr)
	}
}

func TestSharedVolumeAttachRejectsReadWriteBeforeProviderOrGuestWork(t *testing.T) {
	_, err := attachSharedVolume("vatt_rw_gate", "vol_rw_gate", "org_rw_gate", "sbx_rw_gate", "/mnt/project", "", "rw")
	if err == nil || !strings.Contains(err.Error(), "quota-aware mounted-write accounting") {
		t.Fatalf("attach rw error=%v, want hard mounted-write quota gate", err)
	}
}

func TestSharedVolumeRecoveryPermanentlyDrainsLegacyReadWriteAttachments(t *testing.T) {
	src := srcOf(t, "shared_volumes.go")
	recovery := funcBody(t, src, "func recoverSharedVolumesForSandbox(")
	rwGate := strings.Index(recovery, `if meta.Mode == "rw"`)
	missingVMSkip := strings.Index(recovery, `if v == nil || v.apiSock == ""`)
	currentOwnerShortcut := strings.Index(recovery, "if owner, active := activeSharedVolume(meta.AttachmentID); active {")
	replay := strings.Index(recovery, "attachSharedVolume(meta.AttachmentID")
	if rwGate < 0 || missingVMSkip < 0 || currentOwnerShortcut < 0 || replay < 0 || rwGate > missingVMSkip || rwGate > currentOwnerShortcut || rwGate > replay {
		t.Fatal("persisted RW recovery must drain before missing-VM skip, active-owner reuse, or replay")
	}
	rwBranch := recovery[rwGate:missingVMSkip]
	if !strings.Contains(rwBranch, "drainLegacyReadWriteSharedVolumeLocked") || strings.Contains(rwBranch, "attachSharedVolumeLocked") {
		t.Fatal("persisted RW recovery must use the permanent drain and never internal reattach")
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
	adopt := strings.Index(start, "process := adoptSharedVolumeFuseProcess(m, cmd, rcAddr)")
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
	recovery := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverSharedVolumesForSandbox(")
	if !strings.Contains(recovery, "meta.CleanupRequired") || !strings.Contains(recovery, "recovery attach cleanup debt") {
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
	sharedVolumeRCStatsFn = func(_ context.Context, addr string) (sharedVolumeVFSStats, error) {
		if addr != "127.0.0.1:43123" {
			t.Fatalf("unexpected RC endpoint %q", addr)
		}
		calls++
		if calls == 1 {
			return stats(1, 0, 0), nil // the old syncfs path would incorrectly pass here
		}
		return stats(0, 0, 0), nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := waitForSharedVolumeRcloneDrain(ctx, "att_drain", "127.0.0.1:43123"); err != nil {
		t.Fatal(err)
	}
	if calls < 2 {
		t.Fatalf("drain returned before queued upload reached zero (calls=%d)", calls)
	}
	sharedVolumeRCStatsFn = func(context.Context, string) (sharedVolumeVFSStats, error) { return stats(0, 0, 1), nil }
	if err := waitForSharedVolumeRcloneDrain(ctx, "att_drain", "127.0.0.1:43123"); err == nil || !strings.Contains(err.Error(), "errored") {
		t.Fatalf("errored VFS file did not fail closed: %v", err)
	}
}

func TestSharedVolumeMetadataRetainsPerAttachmentRCEndpoint(t *testing.T) {
	writer := funcBody(t, srcOf(t, "shared_volumes.go"), "func writeSharedVolumeMeta(")
	if !strings.Contains(writer, "RCAddr: fuse.rcAddr") || !strings.Contains(writer, "snapshotSharedVolumeFuseProcess(m)") {
		t.Fatal("shared-volume metadata must retain the rclone RC endpoint across agent restart")
	}
	restored := funcBody(t, srcOf(t, "shared_volumes.go"), "func sharedVolumeMountFromMeta(")
	if !strings.Contains(restored, "RCAddr:") || !strings.Contains(restored, "meta.RCAddr") {
		t.Fatal("recovery must restore the persisted per-attachment rclone RC endpoint")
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
	for _, want := range []string{"sharedVolumeCacheRetained(m)", "startSharedVolumeFuse(m,", "validateOwnedSharedVolumeFuseForPublication", "recovery-rclone-ready"} {
		if !strings.Contains(recover, want) {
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
	recover := funcBody(t, srcOf(t, "shared_volumes.go"), "func recoverMissingSharedVolumeFuseForDrain(")
	if !strings.Contains(recover, "m.Mode == \"ro\", true") {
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
		"isolated/orgs/org_1/volumes/vol_1/data", hostMount, "/root-only/rclone.conf", cacheDir, "127.0.0.1:43123", true,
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
	if !strings.Contains(strings.Join(args, "\x00"), "--read-only") {
		t.Fatal("read-only attachment did not pass rclone's enforced read-only option")
	}
	if got := sharedVolumeArgValue(args, "--rc-addr"); got != "127.0.0.1:43123" {
		t.Fatalf("rclone RC endpoint=%q want per-attachment loopback", got)
	}
	if !slices.Contains(args, "--rc-no-auth") {
		t.Fatal("loopback-only rclone RC endpoint cannot serve durability/identity probes without --rc-no-auth")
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

func TestSharedVolumeOpenFileDrainUsesGuestDeviceIdentityAcrossNamespaces(t *testing.T) {
	execFn := func(_ string, cmd []string, timeout time.Duration) (any, error) {
		script := strings.Join(cmd, " ")
		for _, want := range []string{"/proc/[0-9]*/fd/[0-9]*", "stat -Lc '%d'", "device_id='42'", "mount_id='481'", "-L \"$fd\"", "65536"} {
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
		return map[string]any{"stdout": "", "stderr": "guest still has open shared-volume file descriptors", "exit_code": 75}, nil
	}
	if err := waitForSharedVolumeGuestOpenFilesWith(busyFn, "sbx_test", "481", "42", time.Second); err == nil {
		t.Fatal("open guest descriptor did not fail closed")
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
	b, err := os.ReadFile("../../../../infra/scripts/host-install.sh")
	if err != nil {
		t.Skipf("installer not reachable from here: %v", err)
	}
	installer := string(b)
	for _, required := range []string{
		"RCLONE_VERSION=1.75.0",
		"RCLONE_DEB_SHA256=",
		"sha256sum -c -",
		"rclone mount --help",
		"--vfs-handle-caching",
	} {
		if !strings.Contains(installer, required) {
			t.Fatalf("host installer does not enforce %q", required)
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
	if err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { sleeps++ }, "sbx_1", "/mnt/data", "tag_1", "ro", 5); err != nil {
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
	err := mountSharedVolumeInGuestWith(execFn, func(time.Duration) { t.Fatal("unexpected retry sleep") }, "sbx_1", "/mnt/data", "tag_1", "rw", 25)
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
	shared := funcBody(t, srcOf(t, "cgroup.go"), "func launchSharedVolumeVirtiofsd(")
	if !strings.Contains(shared, `"chroot", false, false`) {
		t.Fatal("shared virtiofsd must chroot and drop xattr/posix ACL passthrough")
	}
	start := funcBody(t, srcOf(t, "shared_volumes.go"), "func startSharedVolumeVirtiofsd(")
	if !strings.Contains(start, "launchSharedVolumeVirtiofsd(") {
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
	drain := strings.Index(attachment, "detachSharedVolumeMount(m, false)")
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

func TestSharedVolumeExplicitDetachPersistsCleanupDebtBeforeDrain(t *testing.T) {
	fn := funcBody(t, srcOf(t, "shared_volumes.go"), "func detachSharedVolumeLocked(")
	intent := strings.Index(fn, "markSharedVolumeCleanupRequired(m)")
	drain := strings.Index(fn, "detachSharedVolumeMountLocked(m, true)")
	if intent < 0 || drain < 0 || intent > drain {
		t.Fatal("explicit detach must persist cleanup debt before unmount/drain")
	}
	debt := funcBody(t, srcOf(t, "shared_volumes.go"), "func markSharedVolumeCleanupRequired(")
	if !strings.Contains(debt, "m.cleanupRequired = true") || !strings.Contains(debt, "writeSharedVolumeMeta(m)") {
		t.Fatal("cleanup debt marker must be durable, not in-memory only")
	}
}

func TestSharedVolumeBootRecoveryIsAsynchronous(t *testing.T) {
	src := srcOf(t, "main.go")
	heartbeat := strings.Index(src, "go func() { defer guard(\"heartbeat\"); heartbeatLoop(ctx) }()")
	recovery := strings.Index(src, "go func() { defer guard(\"sharedVolumeRecovery\"); recoverSharedVolumes() }()")
	poll := strings.Index(src, "\tpollLoop(ctx)")
	if heartbeat < 0 || recovery < 0 || poll < 0 {
		t.Fatal("main no longer starts the heartbeat, asynchronous shared-volume recovery, and command poll loop")
	}
	if recovery < heartbeat || recovery > poll {
		t.Fatal("shared-volume recovery must start after heartbeat and before command polling blocks main")
	}
}
