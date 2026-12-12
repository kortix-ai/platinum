package main

// The stop must not wait for the clone, and the clone must still happen before
// the guest runs again.
//
// WHAT THIS COSTS TODAY, measured on prod and split at the 2026-08-12 13:20-13:31
// roll that made stageSnapForUpload synchronous inside pauseAndSave:
//
//   sandbox.stop   p50 1,514 ms → 28,959 ms (19x), max 104,223 ms
//   sandbox.start  p50 1,471 ms →    978 ms (unchanged)
//
// reproduced independently on all three hosts (1.6→23.1 s, 1.6→16.8 s,
// 1.3→29.5 s). Nothing FAILED — the per-row stop deadline had ~5x headroom — the
// whole of it was latency handed to whoever called /stop.
//
// THE FIX, AND THE ONE THING THAT MAKES IT SAFE. The guarantee #617 needs is that
// the clone is taken before the guest RUNS AGAIN, not before the stop returns, and
// #617 itself shipped the fence that provides it (awaitSnapStaging, taken by
// loadAndResume and sandbox.resize_boot). So the clone moves to a background
// goroutine — but the FENCE IS ACQUIRED ON THE STOP'S OWN GOROUTINE. If the
// goroutine acquired it there would be a window, between the stop returning and
// that goroutine being scheduled, in which the CP marks the row 'stopped',
// dispatches a /start, and awaitSnapStaging finds the lock free: guest running on
// the live rootfs, cp about to clone it, torn manifest — exactly what #617 exists
// to prevent, reached through the scheduler instead of through the upload.
//
// These tests drive the REAL startSnapUploadInBackground, which is why it is a
// function: pauseAndSave itself needs a live cloud-hypervisor and cannot be.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// s3Refusing points s3Client at a server that fails every request, so the upload
// half of the goroutine always errors. Every test here is about what happens
// AROUND the upload — the fence, the clone, the cleanup, the refs — and a real
// push would only add flakiness.
func s3Refusing(t *testing.T) { s3RefusingHeld(t, nil) }

// s3RefusingHeld is s3Refusing with a gate: every request blocks until `hold` is
// closed. That makes "the upload is in flight" a state a test can stand still in,
// instead of a race against the goroutine's cleanup.
func s3RefusingHeld(t *testing.T, hold <-chan struct{}) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hold != nil {
			<-hold
		}
		// AccessDenied rather than a 5xx: minio-go retries 5xx on its own, on top
		// of cas.upload's three attempts, and these tests would then spend a minute
		// each waiting for a failure they already know is coming.
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(403)
		_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code>` +
			`<Message>refused by the test stub</Message></Error>`))
	}))
	t.Cleanup(srv.Close)
	c, err := s3.New(s3.Config{
		Endpoint: trimScheme(srv.URL), Region: "fr-par", Bucket: "test",
		AccessKey: "k", SecretKey: "s", UseSSL: false,
	})
	if err != nil {
		t.Fatalf("s3 client: %v", err)
	}
	prev := s3Client
	t.Cleanup(func() { s3Client = prev })
	s3Client = c
}

func trimScheme(u string) string {
	if len(u) > 7 && u[:7] == "http://" {
		return u[7:]
	}
	return u
}

// cpRecorder stands in for the control plane and records what the host posts to
// the snap-refs endpoint. `cleared` counts the {"cleared":true} bodies — the POST
// that says "this stop published nothing; do not keep pointing at the previous
// one's image".
type cpRecorder struct {
	cleared atomic.Int32
	refs    atomic.Int32
}

func cpStub(t *testing.T) *cpRecorder {
	t.Helper()
	rec := &cpRecorder{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		if cleared, _ := body["cleared"].(bool); cleared {
			rec.cleared.Add(1)
		} else {
			rec.refs.Add(1)
		}
		w.WriteHeader(200)
	}))
	t.Cleanup(srv.Close)
	prevURL, prevHost := cpURL, hostID
	t.Cleanup(func() { cpURL, hostID = prevURL, prevHost })
	cpURL, hostID = srv.URL, "host_test"
	return rec
}

// startAndJoin runs the production hand-off exactly as pauseAndSave does — take
// the per-sandbox upload lock, hand it to the background uploader — and returns a
// join function that blocks until that goroutine has finished (it releases the
// upload lock last, which is what a following pause would wait on).
//
// The hand-off itself is BOUNDED. A build that clones inside the stop blocks here
// for as long as cloneGate makes it, and every test in this file saturates that
// gate on purpose; without the bound the regression would present as a wedged test
// binary at go test's global timeout instead of as a named failure.
func startAndJoin(t *testing.T, id, jail string) func() {
	t.Helper()
	mu := getSnapUploadLock(id)
	mu.Lock()
	handed := make(chan bool, 1)
	go func() { handed <- startSnapUploadInBackground(id, jail, mu) }()
	select {
	case ok := <-handed:
		if !ok {
			mu.Unlock()
			t.Fatal("startSnapUploadInBackground declined to run with s3Client configured — " +
				"no stop on this host would ever upload its snapshot")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the snap-upload hand-off has not returned. The clone is being taken inside the stop " +
			"again — that is prod's 19x stop-latency regression (p50 1,514 ms → 28,959 ms), reproduced")
	}
	return func() { mu.Lock(); mu.Unlock() }
}

// TestTheStopDoesNotWaitForTheClone is requirement one, stated as a property
// rather than as a stopwatch: with every background clone slot already taken, the
// clone provably cannot have run, and the hand-off must return anyway.
//
// Before this change the same situation blocked pauseAndSave until a slot freed
// AND the cp finished — the 19x regression, in its worst form.
func TestTheStopDoesNotWaitForTheClone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	s3Refusing(t)
	cpStub(t)

	id := "sbx_async_no_wait"
	jail := stagedJail(t, id)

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

	// startAndJoin bounds the hand-off itself: a build that clones inside the stop
	// cannot get past this line while the gate is full, and fails there by name.
	join := startAndJoin(t, id, jail)

	// …and it really had not cloned: the staging tree does not exist yet.
	if _, err := os.Stat(filepath.Join(snapUploadStagingDir(id), "rootfs.ext4")); !os.IsNotExist(err) {
		t.Fatalf("the clone ran after all (err=%v) — this test proved nothing about waiting", err)
	}
	drainBg()
	join()
}

// TestTheStopReturnsHOLDINGTheFence is the correctness detail the whole change
// turns on: the acquire happens on the caller's goroutine, so there is no instant
// at which the stop has returned and the fence is free.
//
// Kills the mutation "acquire inside the goroutine" (in either form — taking the
// lock there, or calling stageSnapForUpload, which takes it itself). A goroutine
// that has only just been spawned has almost never been scheduled by the time the
// spawner reaches its next statement, so the probe below finds the fence FREE and
// the test fails; the loop makes "almost never" into "never in practice", and it
// cannot false-fail, because correct code holds the lock unconditionally.
func TestTheStopReturnsHOLDINGTheFence(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	s3Refusing(t)
	cpStub(t)

	joins := make([]func(), 0, 25)
	defer func() {
		for _, j := range joins {
			j()
		}
	}()
	for i := 0; i < 25; i++ {
		id := fmt.Sprintf("sbx_async_fence_%d", i)
		jail := stagedJail(t, id)
		joins = append(joins, startAndJoin(t, id, jail))
		// The instant the stop returns, the control plane is free to mark the row
		// 'stopped' and dispatch a /start. A free fence here is that start walking
		// straight past awaitSnapStaging onto a rootfs the clone has not read yet.
		fence := getSnapStagingLock(id)
		if fence.TryLock() {
			fence.Unlock()
			t.Fatalf("iteration %d: the stop returned with this sandbox's staging fence FREE. "+
				"The fence is being acquired by the background goroutine instead of by the stop, so "+
				"between the stop returning and that goroutine running, a /start passes awaitSnapStaging, "+
				"boots the guest on the live rootfs, and the clone captures a post-restart disk to pair "+
				"with pause-time RAM — the torn manifest #617 exists to prevent", i)
		}
	}
}

// TestAStartRacingTheBackgroundCloneStillGetsPauseTimeBytes is #617's guarantee,
// re-proven through the asynchronous path and against the staged BYTES.
//
// The clone is queued behind a full background allowance — the state a burst of
// auto-stops produces — while a /start does what a resume really does to the
// jaildir. Without the hand-off being correct this fails twice over: the start
// proceeds immediately, and the staged rootfs then holds post-restart bytes.
func TestAStartRacingTheBackgroundCloneStillGetsPauseTimeBytes(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	// The upload is held open, so the staged tree is still on disk when the
	// assertion reads it — the goroutine reclaims it as soon as the push ends, and
	// racing that would make this test about timing rather than about ordering.
	release := make(chan struct{})
	s3RefusingHeld(t, release)
	cpStub(t)

	id := "sbx_async_race"
	jail := stagedJail(t, id)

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

	join := startAndJoin(t, id, jail)

	started := make(chan struct{})
	go func() {
		awaitSnapStaging(id)
		_ = os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("GUEST WROTE THIS AFTER RESTART"), 0o600)
		_ = rewriteSnapConfigForRestore(filepath.Join(jail, "stop-snap", "config.json"), vmRateLimitsFromEnv())
		close(started)
	}()

	select {
	case <-started:
		t.Fatal("the /start ran while the stop's clone was still QUEUED behind cloneGate. Moving the " +
			"clone off the stop path is only safe because the stop hands over a HELD fence; this build " +
			"lets the guest write the rootfs before cp has read it")
	case <-time.After(300 * time.Millisecond):
	}

	drainBg()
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
	close(release)
	join()
}

// TestAFailedCloneClearsTheStaleRefsAndLeavesNothingBehind is requirement five.
//
// The stop has already returned 200 and the CP has recorded 'stopped'. If the
// clone then fails, the snap_refs columns still point at the PREVIOUS stop's
// rootfs+memory pair — self-consistent bytes from a session ago — and a
// cross-host resume that trusted them hands the user an older machine. So the
// goroutine clears them, on the same reasoning stopDiskOnly clears them for a
// stop that produced no memory image.
//
// The staging dir must be gone too: a failed clone that leaves a tree behind is a
// slow, invisible ratchet on a host disk nobody is watching.
func TestAFailedCloneClearsTheStaleRefsAndLeavesNothingBehind(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	s3Refusing(t)
	rec := cpStub(t)

	id := "sbx_async_clone_fail"
	jail := filepath.Join(dataRoot, "vms", id)
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "PAUSE-TIME ROOTFS") // no stop-snap → cp fails

	startAndJoin(t, id, jail)()

	if rec.cleared.Load() != 1 {
		t.Fatalf("a failed staging clone posted %d snap-ref clears, want 1 — the control plane is left "+
			"pointing at the PREVIOUS stop's image for a sandbox whose disk has moved on, and the stop "+
			"that caused it already reported success", rec.cleared.Load())
	}
	if rec.refs.Load() != 0 {
		t.Fatalf("a failed staging clone published %d snap-refs", rec.refs.Load())
	}
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("failed staging left %s on disk (err=%v)", snapUploadStagingDir(id), err)
	}
	// The fence must be free again, or this sandbox can never be started here.
	fence := getSnapStagingLock(id)
	if !fence.TryLock() {
		t.Fatal("the staging fence is still held after a FAILED clone — every /start and every resize " +
			"of this sandbox now blocks for ever on a clone that will never happen")
	}
	fence.Unlock()
}

// TestAFailedUploadClearsTheStaleRefsAndReclaimsTheClone is the same contract one
// step later: the clone succeeded, S3 refused. Nothing fresh was published, so the
// stale pointers go, and the clone — which shares extents at birth and diverges
// block by block — is reclaimed by the goroutine's defer.
func TestAFailedUploadClearsTheStaleRefsAndReclaimsTheClone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	s3Refusing(t)
	rec := cpStub(t)

	id := "sbx_async_upload_fail"
	jail := stagedJail(t, id)

	startAndJoin(t, id, jail)()

	if rec.cleared.Load() != 1 {
		t.Fatalf("a failed upload posted %d snap-ref clears, want 1", rec.cleared.Load())
	}
	if rec.refs.Load() != 0 {
		t.Fatalf("a failed upload published %d snap-refs", rec.refs.Load())
	}
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("the staging clone %s survived a failed upload (err=%v)", snapUploadStagingDir(id), err)
	}
	fence := getSnapStagingLock(id)
	if !fence.TryLock() {
		t.Fatal("the staging fence is still held after the upload finished — a start would now wait " +
			"for S3, which is the regression the second lock exists to avoid")
	}
	fence.Unlock()
}

// TestTheHandOffKeepsThePauseLockUntilTheUploadIsDone. The upload lock serialises
// pause N+1 against pause N's uploader — it is what stops the next stop wiping the
// staging tree this one is reading, and what keeps refs published in pause order.
// Moving the clone into the goroutine must not have handed it over early.
func TestTheHandOffKeepsThePauseLockUntilTheUploadIsDone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	s3Refusing(t)
	cpStub(t)

	id := "sbx_async_upload_lock"
	jail := stagedJail(t, id)

	mu := getSnapUploadLock(id)
	mu.Lock()
	if !startSnapUploadInBackground(id, jail, mu) {
		mu.Unlock()
		t.Fatal("startSnapUploadInBackground declined to run with s3Client configured")
	}
	// A second pause on this sandbox must not be able to take the lock the moment
	// the first one returned: it would RemoveAll the stop-snap under a live clone.
	if mu.TryLock() {
		mu.Unlock()
		t.Fatal("the upload lock was free the instant the stop returned — the next pause on this " +
			"sandbox can wipe the stop-snap while this one is still staging or uploading it")
	}
	mu.Lock() // joins the goroutine
	mu.Unlock()
}

// ───────────────────── source guards ─────────────────────

// TestPauseTakesTheFenceThenSpawns is the textual half of
// TestTheStopReturnsHOLDINGTheFence, and it is not redundant: the behavioural test
// drives startSnapUploadInBackground, so a future pauseAndSave that stopped
// calling it — or called it before it had a fence to hand over — would slip past.
//
// Comments stripped, because this fix's own comment names the thing it replaced.
func TestPauseTakesTheFenceThenSpawns(t *testing.T) {
	src := strippedSrc(t, "pause.go")
	lock := strings.Index(src, "fence.Lock()")
	spawn := strings.Index(src, "go func() {\n\t\t\tdefer mu.Unlock()")
	stage := strings.Index(src, "stageSnapUnderFence(sandboxID, jailDirSnap, fence)")
	if lock < 0 || spawn < 0 || stage < 0 {
		t.Fatal("could not locate the fence acquire, the upload goroutine and the fenced staging call")
	}
	if lock > spawn {
		t.Fatal("the staging fence is acquired at or after the `go` statement. Between the stop " +
			"returning and that goroutine being scheduled the row is 'stopped', a /start is legal, and " +
			"awaitSnapStaging finds the fence FREE — the guest runs on the rootfs the clone is about to " +
			"read. Acquire on the caller; hand the unlock to the worker")
	}
	if stage < spawn {
		t.Fatal("the clone is taken before the goroutine is spawned — that is the synchronous stop " +
			"again (prod p50 1,514 ms → 28,959 ms)")
	}
	if strings.Contains(src, "stageSnapForUpload(sandboxID") {
		t.Fatal("the stop path calls stageSnapForUpload, which takes the fence ITSELF. Called from the " +
			"goroutine that is the acquire-in-the-worker bug; called from the stop it is the 19x latency " +
			"regression. It must call stageSnapUnderFence with a fence the stop already holds")
	}
}

// TestTheStagerReleasesTheFenceItWasHanded. The hand-off only works if the worker
// really is the releaser — a stageSnapUnderFence that returned without unlocking
// would wedge every future start and resize of that sandbox, and no upload test
// would notice.
func TestTheStagerReleasesTheFenceItWasHanded(t *testing.T) {
	src := strippedSrc(t, "snapupload_stage.go")
	fn := strings.Index(src, "func stageSnapUnderFence(")
	if fn < 0 {
		t.Fatal("stageSnapUnderFence is gone — the stop has nothing to hand a held fence to")
	}
	body := src[fn:]
	if !strings.HasPrefix(strings.TrimSpace(body[strings.Index(body, "\n"):]), "defer mu.Unlock()") {
		t.Fatal("stageSnapUnderFence does not release the handed-over fence FIRST THING by defer. " +
			"Every early return below (stale-staging wipe, mkdir, cp failure) then leaks it, and this " +
			"sandbox can never be started on this host again")
	}
}

// THE THIRD DOOR — sandbox.restore and sandbox.restore_from_backup.
//
// Moving staging off the stop path is what makes these dangerous. Under #617 the
// clone completed before the stop returned, so reaching restoreVM mid-clone
// required a client that ignored the state machine. With staging in the
// background, "stop, then restore" is the NORMAL sequence.
//
// The residual audit that preceded this change called sandbox.restore safe
// because restoreVM opens with stopVM(sandboxID) "safe even if not running",
// assumed to RemoveAll the jaildir. It does not. teardownVM does
// `v, ok := vms[id]; delete(vms, id); if !ok { return }` — and a STOPPED sandbox
// is already out of vms[] (stopVMKeepDisk removed it), so stopVM returns having
// touched nothing and the restore overwrites the rootfs under the live clone.

func fencedCaseBody(t *testing.T, caseLabel string) string {
	t.Helper()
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
	i := strings.Index(src, caseLabel)
	if i < 0 {
		t.Fatalf("handler %s not found", caseLabel)
	}
	seg := src[i:]
	// Bound to THIS case, so a fence in a neighbouring handler cannot satisfy it.
	if j := strings.Index(seg[len(caseLabel):], "\n\tcase \""); j >= 0 {
		seg = seg[:j+len(caseLabel)]
	}
	return seg
}

func TestRestoreIsFencedAgainstTheStagingClone(t *testing.T) {
	seg := fencedCaseBody(t, `case "sandbox.restore":`)
	fence := strings.Index(seg, "lockSnapLifecycle(p.SandboxID)")
	work := strings.Index(seg, "restoreVM(p.SandboxID")
	if fence < 0 {
		t.Fatal("sandbox.restore does not wait for an in-flight staging clone — restoreVM " +
			"overwrites the rootfs the background clone is still reading")
	}
	if work < 0 {
		t.Fatal("could not locate restoreVM in the handler")
	}
	if fence > work {
		t.Fatal("the fence happens AFTER restoreVM — the rootfs is already overwritten")
	}
}

func TestRestoreFromBackupIsFencedAgainstTheStagingClone(t *testing.T) {
	seg := fencedCaseBody(t, `case "sandbox.restore_from_backup":`)
	lifecycle := strings.Index(seg, "lockSnapLifecycle(p.SandboxID)")
	heavy := strings.Index(seg, "acquireHeavyOp()")
	if lifecycle < 0 {
		t.Fatal("sandbox.restore_from_backup does not wait for an in-flight staging clone")
	}
	if heavy < 0 || lifecycle > heavy {
		t.Fatal("sandbox.restore_from_backup acquires the transfer gate before lifecycle; a staged fetch can hold the gate waiting on lifecycle and deadlock both")
	}
}

func TestEveryDoorIntoAStoppedRootfsIsFenced(t *testing.T) {
	// The fence set is a LIST, and a list is how one gets forgotten. #617 fenced
	// two doors; the third was found only by adversarial review. Assert the whole
	// set together so adding a fourth entry point without a fence fails here.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(raw), "lockSnapLifecycle(p.SandboxID)"); n < 3 {
		t.Fatalf("only %d fenced door(s) in main.go, want at least 3 "+
			"(resize_boot, restore, restore_from_backup); loadAndResume fences separately", n)
	}
}

// ───────────────── a second stop supersedes the first stop's upload ──────────
//
// Prod 2026-09-15 18:04-18:35 UTC, node-4. S3 PUTs were timing out, so pushes
// ran toward their 30-minute deadline. Four sandboxes were stopped, resumed by
// their user, and stopped again; every second stop sat at mu.Lock() behind the
// first stop's upload. cloud-hypervisor never received a pause; the CP timed the
// command out with no message, re-enqueued it every five minutes, and the user's
// /start answered 409 "state stopping" for half an hour. The image being pushed
// was already a session out of date the moment the VM ran again.

// TestASecondStopCancelsTheUploadItWouldHaveWaitedFor is the hand-off with no
// filesystem in the way: a registered upload is holding the lock and releases it
// only when cancelled. The stop must return with the lock in hand in the time
// the uploader takes to unwind, not in the time S3 takes.
func TestASecondStopCancelsTheUploadItWouldHaveWaitedFor(t *testing.T) {
	id := "sbx_supersede_unit"
	mu := getSnapUploadLock(id)
	mu.Lock() // the first stop's uploader owns it
	cancelled := make(chan struct{})
	snapUploadCancels.Store(id, context.CancelFunc(func() {
		close(cancelled)
		go func() { // the uploader unwinding: deregister, then release — that order
			time.Sleep(50 * time.Millisecond)
			snapUploadCancels.Delete(id)
			mu.Unlock()
		}()
	}))
	t0 := time.Now()
	if err := acquireSnapUploadLockForStop(id, mu); err != nil {
		t.Fatalf("the second stop failed instead of superseding the upload: %v", err)
	}
	defer mu.Unlock()
	select {
	case <-cancelled:
	default:
		t.Fatal("the second stop took the lock without cancelling the upload that held it")
	}
	if d := time.Since(t0); d > 5*time.Second {
		t.Fatalf("the second stop waited %s for a cancelled upload — it is still waiting on S3", d)
	}
	if _, ok := snapUploadCancels.Load(id); ok {
		t.Fatal("the cancelled upload's registration survived — the NEXT stop would cancel a dead context and wait forever")
	}
}

// TestAStopThatCannotGetTheLockFailsByNameInsteadOfVanishing is the contingency
// for whatever holds the lock next time and does not answer a cancel: the stop
// must come back as a named failure inside the bound, the sandbox must be
// reported still running, and the lock must not be leaked by the timed-out
// waiter — or that sandbox could never be stopped on this host again.
func TestAStopThatCannotGetTheLockFailsByNameInsteadOfVanishing(t *testing.T) {
	prevWait := stopLockWait
	stopLockWait = 200 * time.Millisecond
	defer func() { stopLockWait = prevWait }()

	id := "sbx_supersede_stuck"
	mu := getSnapUploadLock(id)
	mu.Lock() // held by something that registered no cancel and will not yield
	t0 := time.Now()
	err := acquireSnapUploadLockForStop(id, mu)
	if err == nil {
		mu.Unlock()
		t.Fatal("a stop acquired a lock nobody released")
	}
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("the bounded wait took %s — it is not bounded", d)
	}
	if !strings.Contains(err.Error(), "still running") || !strings.Contains(err.Error(), "retry the stop") {
		t.Fatalf("the failure must tell the operator the VM is still running and what to do; got: %v", err)
	}
	// The original holder finishes. The timed-out waiter's helper must then take
	// and RELEASE the lock, not keep it.
	mu.Unlock()
	deadline := time.Now().Add(3 * time.Second)
	for !mu.TryLock() {
		if time.Now().After(deadline) {
			t.Fatal("after the holder released, the lock stayed held — the timed-out waiter leaked it")
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Unlock()
}

// TestASecondStopSupersedesARealInFlightUpload drives the production goroutine:
// the S3 stub holds every request open, so the push is provably in flight, and
// the second stop must still get the lock, the abandoned push must publish
// nothing and clear the stale refs, and its registration must be gone.
func TestASecondStopSupersedesARealInFlightUpload(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	hold := make(chan struct{})
	s3RefusingHeld(t, hold)
	t.Cleanup(func() { close(hold) }) // registered after the server's Close, so it runs first
	rec := cpStub(t)

	id := "sbx_async_upload_superseded"
	jail := stagedJail(t, id)

	mu := getSnapUploadLock(id)
	mu.Lock()
	if !startSnapUploadInBackground(id, jail, mu) {
		mu.Unlock()
		t.Fatal("startSnapUploadInBackground declined to run with s3Client configured")
	}
	// The push registers its cancel once the clone is on disk and the upload
	// context exists. Until then there is nothing to cancel, only a clone to
	// wait for, and the stop's bounded wait covers that.
	regDeadline := time.Now().Add(30 * time.Second)
	for {
		if _, ok := snapUploadCancels.Load(id); ok {
			break
		}
		if time.Now().After(regDeadline) {
			t.Fatal("the upload never registered a cancel — a later stop could not supersede it")
		}
		time.Sleep(20 * time.Millisecond)
	}
	t0 := time.Now()
	if err := acquireSnapUploadLockForStop(id, mu); err != nil {
		t.Fatalf("the second stop failed: %v", err)
	}
	if d := time.Since(t0); d > 15*time.Second {
		t.Fatalf("the second stop waited %s behind a cancelled push", d)
	}
	mu.Unlock()
	if rec.refs.Load() != 0 {
		t.Fatalf("the superseded push published %d snap-refs", rec.refs.Load())
	}
	if rec.cleared.Load() != 1 {
		t.Fatalf("the superseded push posted %d snap-ref clears, want 1 — the CP would keep pointing at the previous image", rec.cleared.Load())
	}
	if _, ok := snapUploadCancels.Load(id); ok {
		t.Fatal("the superseded push left its cancel registered")
	}
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("the staging clone survived a superseded push (err=%v)", err)
	}
}

// sandbox.delete removes the staging clone a push reads. Cancelled first
// (cancelSnapUploadForDelete), the push publishes nothing, posts no snap-ref
// clear for the tombstoned row, schedules no retry, and lets go of its lock.
func TestADeleteCancelsTheInFlightUploadWithoutAClearOrARetry(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)
	hold := make(chan struct{})
	s3RefusingHeld(t, hold)
	t.Cleanup(func() { close(hold) }) // registered after the server's Close, so it runs first
	rec := cpStub(t)

	id := "sbx_async_upload_deleted"
	jail := stagedJail(t, id)

	if cancelSnapUploadForDelete(id) {
		t.Fatal("a delete with no push running reported one cancelled")
	}
	mu := getSnapUploadLock(id)
	mu.Lock()
	if !startSnapUploadInBackground(id, jail, mu) {
		mu.Unlock()
		t.Fatal("startSnapUploadInBackground declined to run with s3Client configured")
	}
	regDeadline := time.Now().Add(30 * time.Second)
	for {
		if _, ok := snapUploadCauses.Load(id); ok {
			break
		}
		if time.Now().After(regDeadline) {
			t.Fatal("the upload never registered a cause — a delete could not cancel it")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !cancelSnapUploadForDelete(id) {
		t.Fatal("the delete found no push to cancel")
	}
	// The push ends: it releases the upload lock on its way out.
	released := make(chan struct{})
	go func() { mu.Lock(); mu.Unlock(); close(released) }()
	select {
	case <-released:
	case <-time.After(15 * time.Second):
		t.Fatal("the cancelled push kept the upload lock — a later stop or retry would wait on it")
	}
	if rec.refs.Load() != 0 {
		t.Fatalf("the cancelled push published %d snap-refs for a deleted sandbox", rec.refs.Load())
	}
	if rec.cleared.Load() != 0 {
		t.Fatalf("the cancelled push posted %d snap-ref clears for a tombstoned row, want 0", rec.cleared.Load())
	}
	snapPushRetryMu.Lock()
	_, retried := snapPushRetries[id]
	snapPushRetryMu.Unlock()
	if retried {
		t.Fatal("the cancelled push scheduled a retry for a deleted sandbox")
	}
	if _, ok := snapUploadCauses.Load(id); ok {
		t.Fatal("the cancelled push left its cause registered")
	}
	if _, ok := snapUploadCancels.Load(id); ok {
		t.Fatal("the cancelled push left its cancel registered")
	}
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("the staging clone survived a cancelled push (err=%v)", err)
	}
}

// ───────────────── the host-wide cap on concurrent pushes ────────────────────
//
// node-4, 2026-09-15 18:4x UTC: 109 pushes in flight against 64 PUT slots, and
// every PUT deadline blown. The cap is a channel; these pin its two properties.

func TestPushSlotsAreBoundedAndReleased(t *testing.T) {
	prev := snapPushSlots
	snapPushSlots = make(chan struct{}, 2)
	defer func() { snapPushSlots = prev }()

	ctx := context.Background()
	r1, err := acquireSnapPushSlot(ctx, "sbx_cap_1")
	if err != nil {
		t.Fatal(err)
	}
	r2, err := acquireSnapPushSlot(ctx, "sbx_cap_2")
	if err != nil {
		t.Fatal(err)
	}
	// A third must queue, not proceed.
	tctx, tcancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer tcancel()
	if _, err := acquireSnapPushSlot(tctx, "sbx_cap_3"); err == nil {
		t.Fatal("a third push got a slot with only two configured — the cap is not a cap")
	}
	r1()
	if _, err := acquireSnapPushSlot(ctx, "sbx_cap_4"); err != nil {
		t.Fatalf("a released slot was not reusable: %v", err)
	}
	r2()
}

func TestAQueuedPushLeavesTheQueueWhenSuperseded(t *testing.T) {
	prev := snapPushSlots
	snapPushSlots = make(chan struct{}, 1)
	defer func() { snapPushSlots = prev }()

	hold, err := acquireSnapPushSlot(context.Background(), "sbx_cap_holder")
	if err != nil {
		t.Fatal(err)
	}
	defer hold()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, e := acquireSnapPushSlot(ctx, "sbx_cap_queued"); done <- e }()
	time.Sleep(50 * time.Millisecond)
	cancel() // the newer stop
	select {
	case e := <-done:
		if e == nil {
			t.Fatal("the queued push proceeded after its stop was superseded")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a cancelled push stayed in the queue — a superseding stop would wait on it")
	}
}
