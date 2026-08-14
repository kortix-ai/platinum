package main

// The backup clone must stay gated — and gated by the SAME gate as every other
// rootfs reflink on this host.
//
// This gate was built to bound a FREEZE. Strict reflink (#593) removed the
// silent full copy; #596 removed the pause, so the guest now runs through its
// own backup. What survived is the half that was never about pausing: a reflink
// is O(extents), and concurrent ones contend on the same filesystem.
//
// WHAT CHANGED 2026-08-14. That surviving bound lived on a PRIVATE one-slot
// channel (backupPauseGate), disjoint from cloneGate(4). So the host's real
// limit on concurrent rootfs reflinks was 4 + 1 = 5 against one XFS: each class
// bounded, the filesystem not. Prod ams-3, 03:00, gate wait EXCLUDED from both
// numbers so these are pure work:
//
//	backup reflink, 20 GiB live rootfs   idle  n=20  p50 37.5 s
//	                                     burst 200.8 / 161.9 / 128.2 / 128.0
//	                                           / 115.8 / 97.3 s
//
// — a 3-5x collapse of the primitive itself, and all six ran inside stretches
// where queued sandbox.create clones were completing at zero per second. The
// backup now takes cloneGate as BACKGROUND, so the aggregate is 4 and heavyGate
// rule 2 ("a waiting foreground blocks new background acquisitions") finally
// covers backups: a customer's queued create stops the next backup reflink from
// starting. It could not before, and on 2026-08-14 six of them started anyway.

import (
	"fmt"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func backupGateSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, "cloneGate.acquire(true)\n\t\tt0 := time.Now()")
	if i < 0 {
		t.Fatal("the backup clone takes no clone slot at all — concurrent reflinks are unbounded")
	}
	var out strings.Builder
	for _, line := range strings.Split(s[i:minInt(i+2600, len(s))], "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

// THE FIX ITSELF. A backup reflink is a rootfs reflink; it must be admitted by
// the gate that bounds rootfs reflinks, as background work, because the thing
// being protected is one filesystem and not one op.
func TestBackupCloneIsAdmittedByTheHostWideCloneGate(t *testing.T) {
	src := backupCaseSrc(t)
	acq := strings.Index(src, "cloneGate.acquire(true)")
	if acq < 0 {
		t.Fatal("sandbox.backup's reflink is not on cloneGate as background — the host is back to " +
			"bounding each class separately while the filesystem, which is what collapses, is unbounded")
	}
	rel := strings.Index(src, "cloneGate.release(true)")
	if rel < acq {
		t.Fatal("the clone slot is released before it is taken")
	}
	clone := strings.Index(src, `"--reflink=always"`)
	if clone < acq || clone > rel {
		t.Fatal("the reflink runs OUTSIDE the clone slot — the gate bounds nothing")
	}
	if strings.Contains(src, "cloneGate.acquire(false)") {
		t.Fatal("the backup takes a FOREGROUND clone slot — an hourly maintenance job would then " +
			"compete on equal terms with a customer waiting on a spawn, and rule 2 would stop " +
			"protecting creates from it")
	}
}

// The mutant this kills is the revert: re-introduce a private semaphore for the
// backup and every number above comes straight back, while all the other tests
// in this file still pass.
func TestNoSecondPrivateReflinkSemaphore(t *testing.T) {
	for _, f := range []string{"main.go", "buildio.go", "snapupload_stage.go", "pause.go"} {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), "backupPauseGate") {
			t.Fatalf("%s still references backupPauseGate — the backup reflink is bounded apart from "+
				"cloneGate again, so the host's aggregate is 5 reflinks on one XFS, not 4", f)
		}
	}
}

// Same lesson as stormbudget_test.go, applied to the number this change adds:
// the fold's justification is an arithmetic claim about how many reflinks this
// host can have in flight, and prose does not compile. Retune cloneGate and the
// sentence keeps asserting the old aggregate.
func TestStatedAggregateReflinkBoundMatchesTheGate(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("the aggregate falls 5 → %d", cloneGate.cap)
	if !strings.Contains(string(b), want) {
		t.Fatalf("the backup fold claims an aggregate reflink bound that cloneGate no longer "+
			"enforces — main.go must state %q", want)
	}
}

func TestGateIsReleasedOnEveryExit(t *testing.T) {
	// The paused version had THREE exits (pause fails, copy fails, success) and
	// leaked the slot on one of them — mutation testing caught it, review did
	// not. Removing the pause collapsed that to ONE exit: the release now sits
	// unconditionally after the copy, before the error is even examined, so
	// there is no path out that skips it. A slot lost on any path permanently
	// narrows cloneGate — which now means it narrows every SPAWN on this host,
	// not just every later backup.
	src := backupGateSrc(t)
	acquire := strings.Count(src, "cloneGate.acquire(true)")
	release := strings.Count(src, "cloneGate.release(true)")
	if acquire != release {
		t.Fatalf("%d acquire(s) but %d release(s) — the gate leaks on some path", acquire, release)
	}
	held := src[strings.Index(src, "cloneGate.acquire(true)"):strings.Index(src, "cloneGate.release(true)")]
	for _, esc := range []string{"break", "return", "continue"} {
		if strings.Contains(held, esc) {
			t.Fatalf("a %q escapes the held window — that path leaks the slot", esc)
		}
	}
}

func TestGateDoesNotCoverTheUpload(t *testing.T) {
	// tar+zstd+S3 runs for MINUTES. Holding a clone slot across it would now
	// serialize every SPAWN on the host behind a backup's upload — the failure
	// this whole change exists to remove, inverted.
	src := backupGateSrc(t)
	rel := strings.Index(src, "cloneGate.release(true)")
	tar := strings.Index(src, "tar")
	if tar > 0 && rel > tar {
		t.Fatal("a clone slot is still held when the tar/upload begins — spawn throughput would collapse")
	}
}

// backupCaseSrc returns the WHOLE sandbox.backup case with comments stripped —
// case label to the next one. backupGateSrc above starts at the reflink and so
// cannot see the gates taken before it.
func backupCaseSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	i := strings.Index(s, `case "sandbox.backup":`)
	if i < 0 {
		t.Fatal("sandbox.backup case not found")
	}
	j := strings.Index(s[i:], `case "sandbox.restore_from_backup":`)
	if j < 0 {
		t.Fatal("cannot find the end of the sandbox.backup case")
	}
	var out strings.Builder
	for _, line := range strings.Split(s[i:i+j], "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

// THE MISREADING THIS EXISTS TO KILL (2026-08-13). The clone gate wraps only the
// reflink, and TestGateDoesNotCoverTheUpload above requires exactly that. Read
// alone, those two facts say the tar+zstd+multi-GB-S3-upload that follows is
// unbounded — and on 2026-08-13 that reading drove an incident diagnosis and a
// proposal to gate the upload a SECOND time.
//
// It is not unbounded. acquireArchiveSlot() is taken BEFORE the reflink and
// released by defer, so archiveGate(2) covers the clone, the tar and the upload
// end-to-end. archiveGate's own comment says so ("archive + backup ... tar+zstd
// of a multi-GB rootfs FOLLOWED BY a multi-GB S3 upload"), and it has since the
// 2026-07-21 storm fix (#169).
//
// So this asserts the coverage the other test's phrasing hides, at the only
// place a reader of the backup path will look.
func TestBackupUploadIsBoundedByTheArchiveGate(t *testing.T) {
	src := backupCaseSrc(t)
	acq := strings.Index(src, "acquireArchiveSlot()")
	if acq < 0 {
		t.Fatal("sandbox.backup takes NO archive slot — clone, tar and a multi-GB " +
			"upload would run unbounded, which is the 2026-07-21 storm")
	}
	if !strings.Contains(src, "defer releaseArchiveSlot()") {
		t.Fatal("archive slot is not released by defer — an early break would leak it, " +
			"and a leaked slot stops every later backup AND archive on this host")
	}
	// Order is the whole point: acquired before the reflink, still held at the
	// upload. Anything else and the bound covers the cheap part only.
	for _, after := range []string{
		"cp\", \"--reflink=always\"", // the clone
		"stageBackupTarball(",        // tar+zstd
		"s3Client.Upload(",           // the multi-GB PUT
	} {
		k := strings.Index(src, after)
		if k < 0 {
			t.Fatalf("backup path no longer contains %q — this guard has gone blind", after)
		}
		if k < acq {
			t.Fatalf("%q runs BEFORE acquireArchiveSlot() — it escapes the storm bound", after)
		}
	}
}

// ── the property the fold buys ───────────────────────────────────────────────
//
// A customer's create WAITING for a clone slot must stop the next background
// reflink — which now includes a backup's — from starting. On 2026-08-14 six
// backup reflinks of 97-201 s each started on ams-3 while creates were queued
// and not completing, because the backup was on its own semaphore and could not
// see them. This is heavyGate rule 2, exercised on the real gate.
//
// 200 ROUNDS, because the thing under test is a WAKEUP RACE and one round does
// not decide it. release() broadcasts; every waiter re-checks its own predicate,
// and rule 2 is the only reason the background one loses. Deleting
// `|| g.fgWaiting > 0` from heavyGate.acquire passes a single round about half
// the time and fails round 0 of this loop — verified by running exactly that
// mutant against this test.
func TestAWaitingCreateStopsTheNextBackupReflink(t *testing.T) {
	for round := 0; round < 200; round++ {
		// Fill every slot with foreground work, the way a burst does.
		for i := 0; i < cloneGate.cap; i++ {
			cloneGate.acquire(false)
		}

		// One more create arrives and queues. fgWaiting is now 1.
		gotFg := make(chan struct{})
		go func() { cloneGate.acquire(false); close(gotFg) }()
		awaitCond(t, "the queued create never registered as waiting — rule 2 cannot fire", func() bool {
			_, _, fgWaiting := cloneGate.stats()
			return fgWaiting > 0
		})

		// Background reflinks pile up behind it — a backup's clone (as main.go now
		// takes it) and the stop-snap staging clones it shares the class with.
		var backupsIn atomic.Int32
		gotBg := make(chan struct{}, cloneGate.bgCap)
		for i := 0; i < cloneGate.bgCap; i++ {
			go func() { cloneGate.acquire(true); backupsIn.Add(1); gotBg <- struct{}{} }()
		}
		time.Sleep(time.Millisecond) // let them all reach the wait

		// Free exactly one slot. It must go to the waiting CREATE, never to a
		// backup — a create is a customer sitting in front of a spawn, a backup is
		// hourly maintenance whose queueing costs nobody anything (#596 removed the
		// pause, so the guest runs throughout).
		cloneGate.release(false)
		select {
		case <-gotFg:
		case <-time.After(2 * time.Second):
			t.Fatalf("round %d: the freed slot did not go to the waiting create", round)
		}
		if n := backupsIn.Load(); n != 0 {
			t.Fatalf("round %d: %d background reflink(s) started while a create was queued for a "+
				"clone slot — this is exactly what the private backupPauseGate allowed, and it is "+
				"what produced 97-201 s reflinks beside creates completing at zero per second", round, n)
		}

		// Teardown: hand every slot back, including the one the waiting create took
		// and the ones the backups finally get, so later tests in this package see
		// an empty gate. A slot leaked here would narrow every spawn in the suite.
		for i := 0; i < cloneGate.cap; i++ {
			cloneGate.release(false)
		}
		for i := 0; i < cloneGate.bgCap; i++ {
			select {
			case <-gotBg:
			case <-time.After(2 * time.Second):
				t.Fatalf("round %d: a backup never got a slot once the burst drained — "+
					"background work must queue, not starve", round)
			}
		}
		for i := 0; i < cloneGate.bgCap; i++ {
			cloneGate.release(true)
		}
		if inUse, bgInUse, fgWaiting := cloneGate.stats(); inUse != 0 || bgInUse != 0 || fgWaiting != 0 {
			t.Fatalf("round %d: gate not restored: inUse=%d bgInUse=%d fgWaiting=%d",
				round, inUse, bgInUse, fgWaiting)
		}
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func awaitCond(t *testing.T, msg string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal(msg)
		}
		time.Sleep(time.Millisecond)
	}
}
