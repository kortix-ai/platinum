package main

// The warm fork's rootfs clone: strict, refusing, and inside the clone gate.
//
// It was the last `cp --reflink=auto` on the SPAWN path, and the last rootfs
// clone on the host that no gate counted. Both halves are established elsewhere
// in this package and neither had reached restoreClone:
//
//   #593  --reflink=auto → =always     `auto` is permission for cp to fall back
//                                      to a full byte copy with no error and no
//                                      log (backuppause_test.go).
//   #596  FICLONE is atomic            which is why a clone needs no pause
//                                      (snapupload_stage_test.go).
//   cloneGate                          clone cost is driven by CONCURRENT I/O:
//                                      1612 → 5218 ms as concurrency rose 1→4
//                                      on prod 2026-08-10 (clonegate_test.go).
//
// WHAT IS AND IS NOT CLAIMED HERE. On the current fleet the fallback has never
// fired and cannot: all three prod data roots are XFS reflink=1 (verified with
// xfs_info on ams-1/2/3), the cold arm's `--reflink=always` has never once been
// REFUSED in any host journal, and a live warm-fork rootfs on node-1 maps 401
// extents of which 354 are FIEMAP-flagged shared — a real reflink, taken by this
// very code path under `auto`. So this is latent hardening, not an active
// incident. The clone durations that made restore_clone look broken (ch= of
// 111,891 to 512,091 ms on node-1) are slow REFLINKS of a 50 GiB rootfs, not
// byte copies; #619 (the unbudgeted deadline) is what failed those commands.
//
// It is NOT the last `--reflink=auto` in this file. snapshotVM, restoreVM and
// snapshotTemplate still carry one each, and two of those copy a rootfs while a
// VM is PAUSED — a fallback there is #593's freeze on a different path. They are
// left alone deliberately: each needs its own blast-radius work, and refusing
// where a pause is already held is a different trade from refusing here.
//
// The gate half is not latent. Host commands each run in their own goroutine,
// and within host_commands' 7-day retention 4 same-host restore_clone pairs
// overlapped on distinct sandboxes and 7 overlapped a gated sandbox.create or
// sandbox.stop — minutes of unbounded rootfs I/O beside the ops cloneGate bounds.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// ficloneWorks is the bool twin of ficloneOrSkip (snapupload_stage_test.go): the
// refusal below is only meaningful on a filesystem that CANNOT clone, so this
// question has to be answerable without terminating the test.
func ficloneWorks(t *testing.T, dir string) bool {
	t.Helper()
	sp := filepath.Join(dir, ".ficlone-probe")
	if err := os.WriteFile(sp, make([]byte, 4096), 0o600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(sp)
	src, err := os.Open(sp)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	dst, err := os.Create(sp + ".clone")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(sp + ".clone")
	defer dst.Close()
	return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd())) == nil
}

// noCloneDir finds a directory on this machine whose filesystem cannot FICLONE,
// so the refusal can be exercised for real. TMPDIR is not reliably one — the
// alpine container this suite runs in clones happily under /tmp — while
// /dev/shm is tmpfs, where the ioctl is Not supported.
func noCloneDir(t *testing.T) string {
	t.Helper()
	for _, base := range []string{t.TempDir(), "/dev/shm"} {
		dir, err := os.MkdirTemp(base, "noclone")
		if err != nil {
			continue
		}
		t.Cleanup(func() { os.RemoveAll(dir) })
		if !ficloneWorks(t, dir) {
			return dir
		}
	}
	return ""
}

func TestForkCloneRefusesToByteCopyWhenReflinkIsUnavailable(t *testing.T) {
	dir := noCloneDir(t)
	if dir == "" {
		t.Skip("every writable filesystem here CAN clone — the refusal has nothing to refuse")
	}
	src := filepath.Join(dir, "rootfs-template.ext4")
	payload := make([]byte, 1<<20)
	for i := range payload {
		payload[i] = byte(i)
	}
	if err := os.WriteFile(src, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	// Prove the OLD behaviour is available on this filesystem before asserting
	// the new one refuses it. Without this the test passes for the wrong reason
	// on any box whose cp does not understand --reflink at all: the refusal
	// would fire on a usage error rather than on a missing clone.
	probe := filepath.Join(dir, "auto-probe")
	if out, err := exec.Command("cp", "--reflink=auto", src, probe).CombinedOutput(); err != nil {
		t.Skipf("`cp --reflink=auto` does not run here (%v: %s) — the silent fallback this refuses cannot be staged",
			err, strings.TrimSpace(string(out)))
	}
	os.Remove(probe)

	dst := filepath.Join(dir, "rootfs.ext4")
	ms, err := cloneForkRootfs(src, dst)
	if err == nil {
		t.Fatal("cloneForkRootfs SUCCEEDED on a filesystem that cannot reflink — it byte-copied the " +
			"snapshot rootfs, which is the silent O(size) spawn #593 removed from every other clone path")
	}
	if ms != 0 {
		t.Fatalf("a refused clone reported %dms of work — the caller logs that as a clone duration", ms)
	}
	// The wording has to name the filesystem requirement: this error is what an
	// operator sees on a failed-start, and "cp: failed to clone" alone does not
	// tell them the host must be taken off the warm path.
	if !strings.Contains(err.Error(), "reflink-capable filesystem (XFS reflink=1)") {
		t.Fatalf("refusal does not say what the host is missing: %v", err)
	}
	// And nothing may have landed. A partial or full copy left behind is the
	// byte copy happening anyway, one layer down.
	if fi, statErr := os.Stat(dst); statErr == nil && fi.Size() == int64(len(payload)) {
		t.Fatal("a full byte copy of the rootfs landed at the destination despite the refusal")
	}
}

func TestForkCloneClonesWhereTheFilesystemCan(t *testing.T) {
	dir := t.TempDir()
	if !ficloneWorks(t, dir) {
		t.Skipf("FICLONE is unsupported under %s — prod data roots are XFS reflink=1 (infra/01-bootstrap.sh); "+
			"the success path cannot be exercised here", dir)
	}
	src := filepath.Join(dir, "rootfs-template.ext4")
	payload := make([]byte, 1<<20)
	if err := os.WriteFile(src, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(dir, "rootfs.ext4")
	if _, err := cloneForkRootfs(src, dst); err != nil {
		t.Fatalf("strict reflink failed on a filesystem that clones: %v — every warm fork on this host would fail-start", err)
	}
	fi, err := os.Stat(dst)
	if err != nil || fi.Size() != int64(len(payload)) {
		t.Fatalf("clone did not produce a full-size rootfs (%v, %+v)", err, fi)
	}
}

func TestForkCloneWaitsForACloneSlot(t *testing.T) {
	// The property: a warm fork's clone is admitted by cloneGate like every other
	// rootfs clone on the host. Before this it was invisible to the gate, so N
	// concurrent restore_clones ran N concurrent 50 GiB reflinks — and inflated
	// the very clones the gate was measured to bound.
	held := 0
	defer func() {
		for ; held > 0; held-- {
			cloneGate.release(false)
		}
	}()
	for held < cloneGate.cap {
		cloneGate.acquire(false)
		held++
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "rootfs-template.ext4")
	if err := os.WriteFile(src, []byte("rootfs"), 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		// Succeeds or refuses depending on the filesystem; either way it must not
		// touch the disk until a slot is free.
		_, _ = cloneForkRootfs(src, filepath.Join(dir, "rootfs.ext4"))
		close(done)
	}()
	select {
	case <-done:
		t.Fatalf("the warm fork's clone ran with all %d clone slots taken — it is not on the gate", cloneGate.cap)
	case <-time.After(200 * time.Millisecond):
	}
	cloneGate.release(false)
	held--
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the warm fork's clone never ran after a slot freed — it is queued on something else")
	}
}

func TestForkCloneTakesTheLastSlotAheadOfBackgroundStops(t *testing.T) {
	// Being ON the gate is not enough — the fork has to be on it as FOREGROUND.
	// bgCap is what reserves a slot for a user, and the taker it is reserved
	// against is the stop-snapshot staging clone (snapupload_stage.go), which
	// fans out with no per-cycle cap. Classify the fork as background and a burst
	// of stops queues a spawn somebody is sitting in front of — the failure
	// heavyOpsGate was reshaped for (creates p50 12.1 s → 248.7 s).
	held := 0
	defer func() {
		for ; held > 0; held-- {
			cloneGate.release(true)
		}
	}()
	for held < cloneGate.bgCap {
		cloneGate.acquire(true)
		held++
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "rootfs-template.ext4")
	if err := os.WriteFile(src, []byte("rootfs"), 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		_, _ = cloneForkRootfs(src, filepath.Join(dir, "rootfs.ext4"))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatalf("a user's warm fork queued behind %d background clones — it is not classified foreground, "+
			"so the slot bgCap reserves for a waiting user is not reserved for it", cloneGate.bgCap)
	}
}

func TestSourceGuardWarmForkCloneIsStrictGatedAndTimed(t *testing.T) {
	// A SOURCE guard because the production call cannot be reached in a test —
	// restoreClone needs a snapshot, cloud-hypervisor and a bridge. Comments are
	// stripped first: this fix's own comments name `--reflink=auto` and the
	// fallback it replaced, and a guard that matches prose is not a guard.
	src := stripComments(srcOf(t, "snapshot.go"))
	fork := funcBody(t, src, "func cloneForkRootfs(")
	if !strings.Contains(fork, `"--reflink=always"`) {
		t.Fatal("the warm fork no longer demands a strict reflink — `auto` lets cp byte-copy a 50 GiB rootfs silently (#593)")
	}
	if strings.Contains(fork, "--reflink=auto") {
		t.Fatal("the warm fork clones with --reflink=auto — that is permission for a silent full byte copy")
	}
	// The clone is issued through runReflink since 2026-08-14, so this counts the
	// gated call rather than a bare cp — and forbids the bare cp outright, since
	// one here would be a reflink outside the host's aggregate bound.
	if countOf(fork, "runReflink(") != 1 {
		t.Fatal("the warm fork has a second clone — a fallback here is the byte copy this path refuses; " +
			"the control plane's fallback is a COLD boot, and it can only take it if this fails loudly")
	}
	if strings.Contains(fork, "exec.Command(\"cp\"") {
		t.Fatal("the warm fork shells out to cp directly — that reflink is outside reflinkGate, " +
			"which is the host's only bound on the one XFS every clone on it mutates")
	}
	i := jailIdx(fork, "cloneGate.acquire(false)")
	if i < 0 {
		t.Fatal("the warm fork's clone is not admitted by cloneGate as foreground work — a user waits on this spawn")
	}
	if !strings.Contains(fork[i:], "defer cloneGate.release(false)") {
		t.Fatal("the clone slot is not released by defer — a refused clone leaks it and throttles the host to zero")
	}

	restore := funcBody(t, src, "func restoreCloneFrom(")
	if !strings.Contains(restore, "cloneForkRootfs(") {
		t.Fatal("restoreClone no longer clones through cloneForkRootfs — the strict reflink and the gate are both in it")
	}
	if strings.Contains(restore, "--reflink") {
		t.Fatal("restoreClone shells out to cp directly again, bypassing the gated strict clone")
	}
	if !strings.Contains(restore, "clone=%dms") {
		t.Fatal("restoreClone stopped reporting its clone separately — folded back into ch=, " +
			"a slow clone and a slow CH spawn are indistinguishable in the journal (#619 was diagnosed against that ambiguity)")
	}
}
