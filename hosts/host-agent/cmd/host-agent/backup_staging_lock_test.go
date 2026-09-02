package main

// Two sandbox.backup commands for the SAME sandbox must never share the staging
// directory at the same time.
//
// PROD node-1 (host_64C819JXWMPWYE3FKG4AESPMMQ), 2026-08-29: the control plane
// queued two of them 69 seconds apart. Backup N's cleanup defer unlinked
// backups/<id>.meta.json while backup N+1 was mid-tar on the identical path:
//
//	tar: <sbx>.meta.json: Cannot stat: No such file or directory
//
// Only meta.json failed because tar stats its members lazily — the rootfs and
// the output archive were already-open fds and survived the unlink. The staging
// paths are keyed on the sandbox id alone; inflightCmds, the only duplicate
// guard the agent had, is keyed on the COMMAND id and therefore sees two
// distinct keys.

import (
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBackupStagingLockIsPerSandboxAndStable(t *testing.T) {
	if a, b := getBackupStagingLock("sbx_STABLEA"), getBackupStagingLock("sbx_STABLEA"); a != b {
		t.Fatal("the same sandbox got two different staging mutexes — two backups would each hold their own " +
			"lock and collide on the same files anyway")
	}
	if a, b := getBackupStagingLock("sbx_STABLEA"), getBackupStagingLock("sbx_STABLEB"); a == b {
		t.Fatal("two sandboxes share one staging mutex — every backup on the host would serialize")
	}
}

// THE ORDERING THAT IS THE FIX. handle()'s defers unwind LIFO, and the unlock is
// registered FIRST, so it runs LAST: cleanup → releaseArchiveSlot → unlock.
// Backup N+1 therefore cannot reach backups/<id>.* until backup N's cleanup has
// finished — including when that cleanup only fires after the completion POST's
// retry loop (4 attempts, 30s deadline each), which is the window the incident
// fell into.
func TestNextBackupWaitsUntilTheCleanupDeferHasRun(t *testing.T) {
	const id = "sbx_STAGINGORDER"
	var mu sync.Mutex
	var order []string
	rec := func(step string) {
		mu.Lock()
		order = append(order, step)
		mu.Unlock()
	}

	locked := make(chan struct{})
	finish := make(chan struct{})
	nDone := make(chan struct{})
	go func() { // backup N — same defer stack shape as the handler
		lk := getBackupStagingLock(id)
		lk.Lock()
		defer func() { rec("unlock"); lk.Unlock(); close(nDone) }()
		defer func() { rec("cleanup") }() // registered later → unwinds first
		close(locked)
		<-finish
	}()
	<-locked

	acquired := make(chan struct{})
	go func() { // backup N+1 — the duplicate command
		lk := getBackupStagingLock(id)
		lk.Lock()
		rec("next-backup-staging")
		lk.Unlock()
		close(acquired)
	}()

	// Give the duplicate a real chance to barge in. Without the lock it would
	// have been tarring against N's staging files by now.
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	barged := len(order)
	mu.Unlock()
	if barged != 0 {
		t.Fatalf("backup N+1 touched the staging paths while backup N still held them: %v", order)
	}

	close(finish)
	<-nDone
	select {
	case <-acquired:
	case <-time.After(5 * time.Second):
		t.Fatal("backup N+1 never acquired the staging lock after backup N released it — a duplicate command " +
			"would hang for the agent's lifetime")
	}

	mu.Lock()
	got := strings.Join(order, ",")
	mu.Unlock()
	if got != "cleanup,unlock,next-backup-staging" {
		t.Fatalf("defer order is wrong (%s); the cleanup that unlinks backups/<id>.meta.json must complete "+
			"BEFORE the next backup is admitted, or 2026-08-29 repeats", got)
	}
}

func TestBackupStagingLockDoesNotSerialiseDifferentSandboxes(t *testing.T) {
	// One sandbox's slow backup (or a duplicate queued behind it) must not stall
	// the other 20-30 boxes this host is backing up on the same tick.
	held := getBackupStagingLock("sbx_INDEPENDENTA")
	held.Lock()
	defer held.Unlock()

	other := make(chan struct{})
	go func() {
		lk := getBackupStagingLock("sbx_INDEPENDENTB")
		lk.Lock()
		lk.Unlock()
		close(other)
	}()
	select {
	case <-other:
	case <-time.After(5 * time.Second):
		t.Fatal("a backup for a DIFFERENT sandbox blocked on another sandbox's staging lock — the whole host " +
			"would serialize behind one slow box")
	}
}

func TestBackupStagingLockIsReleasedOnEveryExitPath(t *testing.T) {
	const id = "sbx_STAGINGEXITS"
	// Every failure inside the case is a `break`, and a panic is possible too;
	// only a defer covers both. Prove it for both shapes.
	func() {
		lk := getBackupStagingLock(id)
		lk.Lock()
		defer lk.Unlock()
		_ = lk // early return, the shape a `break` out of the case produces
	}()
	func() {
		defer func() { _ = recover() }()
		lk := getBackupStagingLock(id)
		lk.Lock()
		defer lk.Unlock()
		panic("boom")
	}()
	if !getBackupStagingLock(id).TryLock() {
		t.Fatal("the staging lock survived an early exit — every later backup for that sandbox blocks for the " +
			"agent's lifetime, and the CP sees the box go backup_stale")
	}
	getBackupStagingLock(id).Unlock()
}

// The source-order guards. The behaviour above is only correct because the
// handler takes the lock in exactly one place and registers its defer in exactly
// one position; both are easy to move by accident.
func TestBackupHandlerTakesTheStagingLockInTheRightOrder(t *testing.T) {
	src := backupCaseSrc(t) // comments stripped — see backupgate_test.go

	lock := strings.Index(src, "getBackupStagingLock(p.SandboxID)")
	if lock < 0 {
		t.Fatal("sandbox.backup takes NO per-sandbox staging lock — two commands for one sandbox share " +
			"backups/<id>.rootfs.ext4, <id>.meta.json and <id>.tar.zst")
	}
	unlock := strings.Index(src, "defer stagingLock.Unlock()")
	if unlock < 0 {
		t.Fatal("the staging lock is not released by defer — an early break would strand it for ever")
	}
	acquireSlot := strings.Index(src, "acquireArchiveSlot()")
	releaseSlot := strings.Index(src, "defer releaseArchiveSlot()")
	cleanup := strings.Index(src, "defer func() { os.Remove(stagingRootfs)")
	if acquireSlot < 0 || releaseSlot < 0 || cleanup < 0 {
		t.Fatal("the archive gate or the staging cleanup defer moved — this guard has gone blind")
	}

	if lock > acquireSlot {
		t.Fatal("the staging lock is taken while an archive slot is HELD — one sandbox's duplicate command " +
			"would queue holding one of the host's two slots and stall every other backup and archive")
	}
	// Registration order decides unwind order. unlock first → unlock last.
	if !(unlock < releaseSlot && releaseSlot < cleanup) {
		t.Fatal("defers are registered in the wrong order; LIFO must unwind cleanup → releaseArchiveSlot → " +
			"unlock, so the next backup cannot touch backups/<id>.* until this one's cleanup has finished")
	}
}
