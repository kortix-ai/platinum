package main

// The /start fence: a resume must not overtake the stop-snapshot clone that is
// still being taken, and must not wait one millisecond for the upload that
// follows it.
//
// WHY THE CLONE ALONE WAS NOT THE FIX. Handing the uploader a reflink clone
// closes the 30-minute half of the race outright — the uploader reads an
// immutable tree, so a /start during the UPLOAD cannot tear anything. It leaves
// the seconds during which cp is reading the live inode, and cp can be QUEUED
// behind cloneGate for far longer than it runs. A /start in that window boots
// the guest on the same rootfs, and the clone then captures a post-restart disk
// which the uploader pairs with pause-time RAM. Same silent corruption, smaller
// window — and reachable on purpose, not by luck: a starved clone blows
// sandbox.stop's visibility deadline, the reconciler converges the row to
// 'stopped', and the control plane dispatches that /start itself.
//
// THE TWO PROPERTIES, tested separately because the wrong one is the easy one to
// implement. A start MUST wait for the clone. A start MUST NOT wait for the
// upload — making loadAndResume take snapUploadLock would satisfy the first
// property, break the second, and put an S3 push on the path of a user sitting
// in front of a starting sandbox. That is why the fence is a second, shorter
// lock, and why one of these tests holds the upload lock and demands the resume
// ignores it.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// resumeAsync runs the REAL loadAndResume and reports when it returns.
//
// It is driven against a jaildir with NO stop-meta.json, so the function fences,
// then fails at its first read — no CH, no TAP, no root. What is under test here
// is WHEN it gets to that read, and that is exactly what the fence decides: with
// the barrier as loadAndResume's first statement, a held staging lock stops it
// before it can do anything at all, and the missing stop-meta error is the proof
// it really ran the production function body afterwards.
func resumeAsync(t *testing.T, id string) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() { _, err := loadAndResume(id, nil); done <- err }()
	return done
}

func expectStopMetaErr(t *testing.T, err error) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), "read stop-meta") {
		t.Fatalf("loadAndResume returned %v — expected it to run on and fail at its stop-meta read; "+
			"the test is no longer driving the function it thinks it is", err)
	}
}

// TestResumeWaitsForAnInFlightStagingClone is the fence itself, driven through
// the real loadAndResume.
//
// Held staging lock = a stop is mid-capture on this sandbox. Nothing else on the
// host serialises the two: commands are dispatched into their own goroutines
// (main.go's `go func(c hostCommand)`) and markSandboxBusy is a refcount for the
// reap guards, not a mutex — it makes nobody wait.
//
// Kills the mutation "drop the acquire in loadAndResume", and every placement of
// it below the first statement.
func TestResumeWaitsForAnInFlightStagingClone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_fence_waits"
	mustMkFile(t, filepath.Join(dataRoot, "vms", id, "rootfs.ext4"), "PAUSE-TIME ROOTFS")

	staging := getSnapStagingLock(id)
	staging.Lock()
	unlocked := false
	release := func() {
		if !unlocked {
			unlocked = true
			staging.Unlock()
		}
	}
	defer release()

	done := resumeAsync(t, id)
	select {
	case err := <-done:
		t.Fatalf("loadAndResume ran while this sandbox's stop-snapshot clone was still being taken "+
			"(returned %v). The resume rewrites stop-snap/config.json, renames rootfs.ext4 aside on the "+
			"disk-only path, and hands the disk to a guest that writes it — all of which the clone is "+
			"reading. The published manifest is then a post-restart disk paired with pause-time RAM, and "+
			"nothing on this host ever says so; it surfaces on a cross-host resume days later", err)
	case <-time.After(300 * time.Millisecond):
	}

	release()
	select {
	case err := <-done:
		expectStopMetaErr(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("loadAndResume never returned after the staging clone finished — the fence is a HOLD, " +
			"not a barrier, and a start is now blocked by something other than the clone")
	}
}

// TestResumeDoesNotWaitForTheUpload is the other half, and the half an earlier
// round of this fix got wrong by fencing on snapUploadLock.
//
// The scenario is pauseAndSave's, reproduced with its real parts: the staging
// clone is taken synchronously and RETURNS, and the upload then runs in a
// goroutine holding the per-sandbox snapUploadLock for as long as S3 takes (a
// 30-minute deadline; large images really do take minutes). A /start arriving
// now must go straight through.
//
// Two mutations die here:
//   - moving stageSnapForUpload's unlock into the returned cleanup closure —
//     which pause.go defers inside the upload goroutine, so the fence would be
//     held for the whole push;
//   - implementing awaitSnapStaging (or loadAndResume) on snapUploadLock.
func TestResumeDoesNotWaitForTheUpload(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)

	id := "sbx_fence_no_upload_wait"
	// A real pause-time jaildir minus stop-meta.json: the clone takes the whole
	// stop-snap dir whatever is in it, and its absence is what lets the resume
	// below stop after the fence instead of reaching for a TAP.
	jail := filepath.Join(dataRoot, "vms", id)
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "PAUSE-TIME ROOTFS")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "memory-ranges"), "PAUSE-TIME MEMORY")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "config.json"), `{"memory":{"mergeable":true}}`)

	_, cleanup, err := stageSnapForUpload(id, jail)
	if err != nil {
		t.Fatalf("stageSnapForUpload: %v", err)
	}
	defer cleanup()

	// The upload goroutine, as pause.go spawns it: it owns the upload lock until
	// the push finishes.
	uploading, finish := make(chan struct{}), make(chan struct{})
	go func() {
		mu := getSnapUploadLock(id)
		mu.Lock()
		defer mu.Unlock()
		close(uploading)
		<-finish
	}()
	<-uploading
	defer close(finish)

	done := resumeAsync(t, id)
	select {
	case err := <-done:
		expectStopMetaErr(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("loadAndResume is blocked while only the S3 UPLOAD is in flight. The clone it needed to " +
			"wait for is already on disk; what it is waiting for is the network. On a real host that is a " +
			"user's /start sitting behind a multi-GiB push under a 30-minute deadline — the latency " +
			"regression this fence was shaped to avoid, not the race it was meant to close")
	}
}

// TestTheStartFenceIsNotTheUploadLock pins the two apart at the source. Same
// mutation as above from a different angle, and the cheap one: a
// getSnapStagingLock that returns the upload mutex passes every liveness test in
// this file until an upload is actually slow.
func TestTheStartFenceIsNotTheUploadLock(t *testing.T) {
	id := "sbx_fence_identity"
	if getSnapStagingLock(id) == getSnapUploadLock(id) {
		t.Fatal("the /start fence and the upload lock are the same mutex — the upload lock is held for " +
			"the whole S3 push, so every start on a stopped sandbox now waits for the network")
	}
	// Distinct per sandbox, or one host-wide clone serialises every unrelated start.
	if getSnapStagingLock(id) == getSnapStagingLock(id+"_other") {
		t.Fatal("the /start fence is shared between sandboxes — one sandbox's clone would block another " +
			"sandbox's start for no reason")
	}
}

// TestStartCannotOvertakeAQueuedStagingClone is the corruption itself, end to
// end, through the real cloneGate.
//
// This is the chain the review of the previous round traced and the reason a
// clone alone is not enough: the staging clone is BACKGROUND (it must be — a
// burst of auto-stops would otherwise hold every slot from a user's create), so
// a full background allowance leaves it queued with the live rootfs untouched.
// Everything after that is what production does — the stop overruns, the row
// converges to 'stopped', a /start lands and the guest writes the disk — and the
// assertion is on the bytes the uploader would ship.
//
// Without the fence this test fails twice over: the start proceeds immediately,
// and the staged rootfs then holds post-restart bytes.
func TestStartCannotOvertakeAQueuedStagingClone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)

	id := "sbx_fence_queued_clone"
	jail := stagedJail(t, id)

	// Saturate the background allowance, as concurrent stops do.
	for i := 0; i < cloneGate.bgCap; i++ {
		cloneGate.acquire(true)
	}
	drained := false
	drainBg := func() {
		if drained {
			return
		}
		drained = true
		for i := 0; i < cloneGate.bgCap; i++ {
			cloneGate.release(true)
		}
	}
	defer drainBg()

	type stageResult struct {
		cleanup func()
		err     error
	}
	staged := make(chan stageResult, 1)
	go func() {
		_, cleanup, err := stageSnapForUpload(id, jail)
		staged <- stageResult{cleanup, err}
	}()

	// Wait until the stop really holds the fence before the start goes anywhere
	// near it. Without this the test measures goroutine start order — it would
	// pass a build whose fence is taken AFTER cloneGate (where the wait actually
	// is) simply because the stop got there first. The probe is the fence's own
	// state, so a build that never takes it fails here, loudly, instead of
	// flaking downstream.
	deadline := time.Now().Add(5 * time.Second)
	for {
		fence := getSnapStagingLock(id)
		if !fence.TryLock() {
			break
		}
		fence.Unlock()
		if time.Now().After(deadline) {
			t.Fatal("the queued staging clone is not holding this sandbox's start fence. It is waiting " +
				"for a cloneGate slot with the live rootfs unguarded, so a /start is free to boot the " +
				"guest and the clone will capture the post-restart disk — the fence has to be held from " +
				"BEFORE the queue, not from the moment cp runs")
		}
		time.Sleep(time.Millisecond)
	}

	// The /start: the real fence, then the writes a resume really makes.
	started := make(chan struct{})
	go func() {
		awaitSnapStaging(id)
		_ = os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("GUEST WROTE THIS AFTER RESTART"), 0o600)
		_ = rewriteSnapConfigForRestore(filepath.Join(jail, "stop-snap", "config.json"), vmRateLimitsFromEnv())
		close(started)
	}()

	select {
	case <-started:
		t.Fatal("the /start ran while the stop's clone was still QUEUED behind cloneGate. cp has not " +
			"opened the rootfs yet, so it will clone what the restarted guest is writing and the uploader " +
			"will pair that disk with pause-time RAM. This is the path a starved background clone takes " +
			"every time: stop overruns its deadline, reconciler converges the row to 'stopped', CP " +
			"dispatches the start")
	case <-time.After(300 * time.Millisecond):
	}

	drainBg()
	select {
	case res := <-staged:
		if res.err != nil {
			t.Fatalf("stageSnapForUpload: %v", res.err)
		}
		defer res.cleanup()
	case <-time.After(20 * time.Second):
		t.Fatal("the staging clone never ran after the background allowance drained")
	}
	select {
	case <-started:
	case <-time.After(20 * time.Second):
		t.Fatal("the /start never got through after the clone finished — the fence outlives the clone")
	}

	got, err := os.ReadFile(filepath.Join(snapUploadStagingDir(id), "rootfs.ext4"))
	if err != nil {
		t.Fatalf("read staged rootfs: %v", err)
	}
	if string(got) != "PAUSE-TIME ROOTFS" {
		t.Fatalf("the uploader would ship %q — the clone captured the disk AFTER the restart and the "+
			"manifest pairs it with pause-time RAM. Nothing on this host reports it; it surfaces on a "+
			"cross-host resume", got)
	}
}

// ───────────────────── source guards ─────────────────────

// TestTheUploadGoroutineDoesNotHoldTheStartFence. The behavioural tests drive
// stageSnapForUpload directly, so a fence acquired in pause.go's upload
// goroutine instead would slip past them — and it is precisely the shape that
// puts S3 on the start path.
func TestTheUploadGoroutineDoesNotHoldTheStartFence(t *testing.T) {
	src := strippedSrc(t, "pause.go")
	spawn := strings.Index(src, "go func() {\n\t\t\tdefer mu.Unlock()")
	if spawn < 0 {
		t.Fatal("could not locate the upload goroutine")
	}
	end := strings.Index(src[spawn:], "\n\t\t}()")
	if end < 0 {
		t.Fatal("could not locate the end of the upload goroutine")
	}
	body := src[spawn : spawn+end]
	for _, bad := range []string{"getSnapStagingLock", "snapStagingLocks", "awaitSnapStaging"} {
		if strings.Contains(body, bad) {
			t.Fatalf("the upload goroutine touches %s — the start fence would then be held for the whole "+
				"S3 push and every /start on this sandbox waits on the network", bad)
		}
	}
}

// TestTheDeadlineNoteNamesTheFence is a guard on PROSE, and deliberately so.
//
// cloneGate's note explains why a queued stop clone is an acceptable cost, and
// the explanation it used to give — a spurious 'failed' command, a row that
// converges to 'stopped', nothing worse — was true about the control plane and
// silent about the host. 'stopped' is what makes a /start legal, so before the
// fence that convergence handed the clone a post-restart disk to capture. The
// paragraph is only honest while it names the thing that closes it, and reading
// it un-stripped is the point: the claim IS the comment.
//
// Same reason the previous round pinned the cb993764 citation in
// hostCommandPolicy.ts. A wrongly-stated consequence chain is what sank this
// change twice.
func TestTheDeadlineNoteNamesTheFence(t *testing.T) {
	for file, marker := range map[string]string{
		"buildio.go":          "var cloneGate = newHeavyGate",
		"snapupload_stage.go": "func stageSnapForUpload(",
	} {
		b, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		end := strings.Index(string(b), marker)
		if end < 0 {
			t.Fatalf("could not locate %q in %s", marker, file)
		}
		if !strings.Contains(string(b)[:end], "awaitSnapStaging") {
			t.Fatalf("%s explains what a missed stop deadline costs without naming the /start fence "+
				"(awaitSnapStaging) that makes the explanation true. Once the row converges to 'stopped' "+
				"the CP dispatches a start, and unfenced that start pairs a post-restart disk with "+
				"pause-time RAM — a consequence chain stated to stop one step early", file)
		}
	}
}

// TestTheStagingClonesFenceCoversItsQueueWait. Taking the fence AFTER
// cloneGate.acquire looks equivalent and is not: the guarantee is not "nobody
// writes while cp runs", it is "the clone is taken before the guest runs again".
// A start let through while the clone is merely queued produces exactly the torn
// pairing, and the queue is where the wait actually is.
func TestTheStagingClonesFenceCoversItsQueueWait(t *testing.T) {
	src := strippedSrc(t, "snapupload_stage.go")
	fn := strings.Index(src, "func stageSnapForUpload(")
	if fn < 0 {
		t.Fatal("could not locate stageSnapForUpload")
	}
	body := src[fn:]
	lock := strings.Index(body, "getSnapStagingLock(sandboxID)")
	unlock := strings.Index(body, "defer mu.Unlock()")
	gate := strings.Index(body, "cloneGate.acquire(true)")
	if lock < 0 || unlock < 0 {
		t.Fatal("stageSnapForUpload no longer takes the per-sandbox start fence — a /start can run the " +
			"guest while this clone is being taken, and the clone captures the post-restart disk")
	}
	if gate < 0 {
		t.Fatal("could not locate the clone gate acquire")
	}
	if lock > gate || unlock > gate {
		t.Fatal("the start fence is taken after cloneGate — a /start is then free to boot the guest " +
			"while this clone sits in the gate's queue, which is where the wait actually is")
	}
}

// THE SECOND DOOR: a resize must wait for the staging clone too.
//
// The fourth review of this fix found it. loadAndResume fences because a /start
// makes the guest run again — but sandbox.resize_boot does the same thing and
// worse: resize2fs REWRITES the rootfs. If a stop's clone is still queued behind
// cloneGate when the resize runs, cp clones the rewritten disk against the
// pause-time memory image, both HasRootfs and HasMemory are true, and
// postSnapRefs publishes the pairing. Nothing clears snap_refs on a resize —
// only stopDiskOnly calls postSnapRefsCleared — so that torn manifest is what a
// cross-host resume gets days later, silently. Same corruption class as the
// /start door, same window.

func TestResizeIsFencedAgainstTheStagingClone(t *testing.T) {
	// Source guard: the behavioural fence tests drive loadAndResume, so they
	// would all pass while resize_boot remained open. Comments stripped — the
	// fix's own comment names the call it adds.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	src := code.String()
	i := strings.Index(src, `case "sandbox.resize_boot":`)
	if i < 0 {
		t.Fatal("resize_boot handler not found")
	}
	// Bound to this case only, so a fence in a NEIGHBOURING handler cannot
	// satisfy the assertion.
	seg := src[i:]
	if j := strings.Index(seg[10:], "\tcase \""); j >= 0 {
		seg = seg[:j+10]
	}
	fence := strings.Index(seg, "lockSnapLifecycle(p.SandboxID)")
	overlay := strings.Index(seg, `overlay := filepath.Join(jailDir, "rootfs.ext4")`)
	if fence < 0 {
		t.Fatal("sandbox.resize_boot does not wait for an in-flight staging clone — " +
			"resize2fs can rewrite the rootfs while the stop's clone is queued, and the " +
			"published snap_refs pair a rewritten disk with a pause-time memory image")
	}
	if overlay < 0 {
		t.Fatal("could not locate the overlay path in resize_boot")
	}
	if fence > overlay {
		t.Fatal("the fence happens AFTER the rootfs is addressed — it must precede any use of the disk")
	}
}
