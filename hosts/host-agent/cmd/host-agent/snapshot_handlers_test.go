package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// sourceCase returns the stripped source of one `case "<op>":` block of
// handle() in main.go.
func sourceCase(t *testing.T, op string) string {
	t.Helper()
	src := strippedSrc(t, "main.go")
	start := strings.Index(src, `case "`+op+`":`)
	if start < 0 {
		t.Fatalf("could not locate %s handler", op)
	}
	body := src[start+1:]
	end := strings.Index(body, "\n\tcase \"")
	if end < 0 {
		t.Fatalf("could not locate the end of the %s handler", op)
	}
	return body[:end]
}

func TestStartReleasesLifecycleLockBeforePostResumeSteps(t *testing.T) {
	// Behaviour: releasing the lifecycle explicitly frees the lock at once, and
	// the handler's deferred safety-net release is then a no-op.
	const id = "sbx-release-before-post-resume"
	jail := t.TempDir()
	writeRestoreTestGeneration(t, jail, "local")
	result, err := runSnapshotStartLifecycle(id, jail, nil, nil, func() (string, error) { return "10.42.0.30", nil })
	if err != nil {
		t.Fatal(err)
	}
	if getSnapStagingLock(id).TryLock() {
		t.Fatal("the lifecycle lock is not held when the start lifecycle returns")
	}
	result.releaseLifecycle()
	if !getSnapStagingLock(id).TryLock() {
		t.Fatal("the lifecycle lock is still held after releaseLifecycle")
	}
	getSnapStagingLock(id).Unlock()
	result.releaseLifecycle() // the deferred release must not double-unlock

	// Wiring: the handler releases before the CA sync and volume replays, and
	// only reports the resumed identity on a running completion.
	start := sourceCase(t, "sandbox.start")
	resumed := strings.Index(start, "ip := startLifecycle.IP")
	caSync := strings.Index(start, "syncGuestCA(p.SandboxID)")
	if resumed < 0 || caSync < resumed {
		t.Fatalf("could not locate the resume branch (resumed=%d caSync=%d)", resumed, caSync)
	}
	if !strings.HasSuffix(strings.TrimRight(start[:resumed], "\t"), "startLifecycle.releaseLifecycle()\n") {
		t.Fatal("sandbox.start holds the snapshot lifecycle lock through the post-resume steps again")
	}
	if !strings.Contains(start, "result = snapshotStartCompletionResult(startLifecycle)") {
		t.Fatal("sandbox.start no longer reports the resumed capture identity")
	}
}

func TestStartCompletionResultCarriesResumedIdentity(t *testing.T) {
	got := snapshotStartCompletionResult(snapshotStartLifecycleResult{
		IP: "10.42.0.31", ResumedCaptureToken: restoreTestToken(4),
		ResumedGeneration: restoreTestGeneration, ResumedFrom: resumedFromLocal,
	})
	b, _ := json.Marshal(got)
	var wire map[string]any
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	// Field names are what the control plane reads (resumedSnapshotIdentity).
	want := map[string]any{
		"ok": true, "ip": "10.42.0.31", "resumedCaptureToken": restoreTestToken(4),
		"resumedGeneration": restoreTestGeneration, "resumedFrom": "local",
	}
	if len(wire) != len(want) {
		t.Fatalf("result=%v want %v", wire, want)
	}
	for key, value := range want {
		if wire[key] != value {
			t.Fatalf("result[%s]=%v want %v (result=%v)", key, wire[key], value, wire)
		}
	}

	legacy := snapshotStartCompletionResult(snapshotStartLifecycleResult{IP: "10.42.0.32", ResumedFrom: resumedFromLegacy})
	if _, ok := legacy["resumedCaptureToken"]; ok || legacy["resumedFrom"] != "legacy" {
		t.Fatalf("a legacy resume must omit the empty identity: %v", legacy)
	}
	running := snapshotStartCompletionResult(snapshotStartLifecycleResult{IP: "10.42.0.33", AlreadyRunning: true})
	if running["alreadyRunning"] != true || running["ok"] != true || len(running) != 3 {
		t.Fatalf("an already-running start makes no identity claim: %v", running)
	}
}

func TestWarmChunksCarriesCaptureTokenIntoMarker(t *testing.T) {
	token := restoreTestToken(5)
	payload := json.RawMessage(`{"sandboxId":"sbx-warm","snapVersion":3,"refs":{"rootfsManifestKey":"r","rootfsSizeBytes":10,` +
		`"memManifestKey":"m","memSizeBytes":12,"descriptorKey":"d","descriptorETag":"e","generation":"` + restoreTestGeneration +
		`","captureToken":"` + token + `"}}`)
	p := parseWarmChunksPayload(payload)
	refs := p.snapRefs()
	if refs.CaptureToken != token || refs.Generation != restoreTestGeneration || refs.RootfsManifestKey != "r" || refs.MemSizeBytes != 12 {
		t.Fatalf("warm refs lost fields: %+v", refs)
	}
	// The replica's marker is written from these refs once it is staged.
	snapDir := filepath.Join(t.TempDir(), "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := writeStopSnapIncarnation(snapDir, refs); err != nil {
		t.Fatal(err)
	}
	marker, err := readStopSnapMarker(snapDir)
	if err != nil || marker.CaptureToken != token || marker.Generation != restoreTestGeneration {
		t.Fatalf("replica marker=%+v err=%v", marker, err)
	}

	// An older control plane sends no token: generation alone still identifies.
	old := parseWarmChunksPayload(json.RawMessage(`{"sandboxId":"sbx-warm","refs":{"rootfsManifestKey":"r","generation":"` + restoreTestGeneration + `"}}`))
	if old.snapRefs().CaptureToken != "" || old.snapRefs().Generation != restoreTestGeneration {
		t.Fatalf("older payload decoded wrongly: %+v", old.snapRefs())
	}
	// A malformed payload yields empty refs, as the handler always treated it.
	if bad := parseWarmChunksPayload(json.RawMessage(`{"refs":`)); bad.Refs.RootfsManifestKey != "" || bad.Refs.MemManifestKey != "" {
		t.Fatalf("malformed payload produced refs: %+v", bad)
	}
}

func TestEvictSkipsSandboxWithCommandInFlight(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	prevFn := evictableStopSnaps
	defer func() { evictableStopSnaps = prevFn }()
	const id = "sbx_ev_busy"
	snap := stagedStopped(t, id, true)
	evictableStopSnaps = func(time.Duration, int, bool) ([]string, error) { return []string{id}, nil }

	// A sandbox.start past its resume has released the lifecycle lock but is
	// still in flight: eviction must leave the snapshot alone.
	markSandboxBusy(id)
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 0 {
		t.Fatalf("evicted %d images of a sandbox with a command in flight", n)
	}
	if _, err := os.Stat(filepath.Join(snap, "memory-ranges")); err != nil {
		t.Fatal("the memory image of a busy sandbox was removed")
	}
	// Not starved: once the command finishes, the next sweep evicts it.
	clearSandboxBusy(id)
	if n, _ := evictPushedStopSnaps(time.Hour, "test"); n != 1 {
		t.Fatalf("evicted %d once the command finished, want 1", n)
	}

	// The busy check is repeated under both locks, after the TryLocks.
	src := strippedSrc(t, "stopsnap_evict.go")
	// evictPushedStopSnaps and evictSteadyStateStopSnaps are thin entry points;
	// the locking and the busy re-check live in evictStopSnaps.
	fn := src[strings.Index(src, "func evictStopSnaps("):]
	fn = fn[:strings.Index(fn, "\n}")]
	lifecycleLock := strings.Index(fn, "lifecycle.TryLock()")
	recheck := strings.LastIndex(fn, "sandboxBusy(id)")
	remove := strings.Index(fn, "os.RemoveAll(snapDir)")
	if lifecycleLock < 0 || recheck < lifecycleLock || recheck > remove {
		t.Fatalf("eviction does not re-check in-flight commands under the lifecycle lock (lock=%d recheck=%d remove=%d)", lifecycleLock, recheck, remove)
	}
}

func TestPeriodicRestoreSweepRunsHourlyFromTheEvictionLoop(t *testing.T) {
	withSweepTestDataRoot(t)
	jail := sweepTestJail(t, "sbx-restore-sweep-hourly")
	now := time.Now()

	first := sweepTestCandidate(t, jail, 4*time.Hour, false)
	last := sweepSnapshotRestoreLeftoversIfDue(now, time.Time{})
	if !last.Equal(now) {
		t.Fatal("the first loop tick did not sweep")
	}
	assertSweepTestExists(t, first, false)

	second := sweepTestCandidate(t, jail, 4*time.Hour, false)
	if got := sweepSnapshotRestoreLeftoversIfDue(now.Add(10*time.Minute), last); !got.Equal(last) {
		t.Fatal("swept again before the interval passed")
	}
	assertSweepTestExists(t, second, true)
	if got := sweepSnapshotRestoreLeftoversIfDue(now.Add(snapshotRestoreSweepInterval), last); got.Equal(last) {
		t.Fatal("did not sweep once the interval passed")
	}
	assertSweepTestExists(t, second, false)

	loop := strippedSrc(t, "stopsnap_evict.go")
	loop = loop[strings.Index(loop, "func stopSnapSweepLoop("):]
	loop = loop[:strings.Index(loop, "\n}")]
	if !strings.Contains(loop, "sweepSnapshotRestoreLeftoversIfDue(") {
		t.Fatal("the steady-state loop no longer sweeps orphaned restore candidates")
	}
}

func TestJailCopyPreparationClearsCandidatesAndKeepsQuarantine(t *testing.T) {
	withSweepTestDataRoot(t)

	t.Run("orphans removed, quarantine and live pair kept", func(t *testing.T) {
		const id = "sbx-copy-prep"
		jail := sweepTestJail(t, id)
		writeRestoreTestGeneration(t, jail, "live")
		young := sweepTestCandidate(t, jail, time.Minute, false)
		old := sweepTestCandidate(t, jail, 5*time.Hour, false)
		broken := sweepTestBroken(t, jail, 30*24*time.Hour)
		excludes, err := prepareJailForCopy(id, jail)
		if err != nil || len(excludes) != 0 {
			t.Fatalf("excludes=%v err=%v", excludes, err)
		}
		assertSweepTestExists(t, young, false)
		assertSweepTestExists(t, old, false)
		assertSweepTestExists(t, broken, true)
		if root, mem, _ := restoreTestContents(t, jail); root != "live-root" || mem != "live-memory" {
			t.Fatalf("live pair changed: %q %q", root, mem)
		}
	})

	t.Run("a candidate holding an old generation is quarantined, not deleted", func(t *testing.T) {
		const id = "sbx-copy-prep-backup"
		jail := sweepTestJail(t, id)
		candidate := sweepTestCandidate(t, jail, time.Minute, true)
		if _, err := prepareJailForCopy(id, jail); err != nil {
			t.Fatal(err)
		}
		assertSweepTestExists(t, candidate, false)
		if findRestoreTestContent(t, jail, "sole-old-root") != 1 {
			t.Fatal("the only copy of the old generation was lost")
		}
	})

	t.Run("another command in flight keeps candidates and excludes them", func(t *testing.T) {
		const id = "sbx-copy-prep-busy"
		jail := sweepTestJail(t, id)
		candidate := sweepTestCandidate(t, jail, time.Minute, false)
		markSandboxBusy(id) // the copy command itself
		markSandboxBusy(id) // a standalone fetch materializing without the lock
		defer func() { clearSandboxBusy(id); clearSandboxBusy(id) }()
		excludes, err := prepareJailForCopy(id, jail)
		if err != nil {
			t.Fatal(err)
		}
		assertSweepTestExists(t, candidate, true)
		if len(excludes) != 1 || excludes[0] != filepath.Base(candidate) {
			t.Fatalf("excludes=%v want [%s]", excludes, filepath.Base(candidate))
		}
	})

	t.Run("a poisoned journal converges before the copy", func(t *testing.T) {
		const id = "sbx-copy-prep-poisoned"
		jail := sweepTestJail(t, id)
		writeRestoreTestGeneration(t, jail, "live")
		writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
		if _, err := prepareJailForCopy(id, jail); err != nil {
			t.Fatal(err)
		}
		assertSweepTestExists(t, snapshotRestoreJournalPath(jail), false)
		if onlyBrokenDir(t, jail) == "" || findRestoreTestContent(t, jail, "live-root") != 1 {
			t.Fatal("the quarantined pair is not preserved for the copy")
		}
	})

	t.Run("a running sandbox with a journal fails the command", func(t *testing.T) {
		const id = "sbx-copy-prep-running"
		jail := sweepTestJail(t, id)
		writeRestoreTestFile(t, snapshotRestoreJournalPath(jail), "not-json")
		vmsMu.Lock()
		vms[id] = &vmEntry{}
		vmsMu.Unlock()
		defer func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() }()
		if _, err := prepareJailForCopy(id, jail); err == nil {
			t.Fatal("recovery ran against a running sandbox")
		}
		assertSweepTestExists(t, snapshotRestoreJournalPath(jail), true)
	})

	t.Run("a missing jail is not created", func(t *testing.T) {
		jail := filepath.Join(dataRoot, "vms", "sbx-copy-prep-gone")
		if excludes, err := prepareJailForCopy("sbx-copy-prep-gone", jail); err != nil || excludes != nil {
			t.Fatalf("excludes=%v err=%v", excludes, err)
		}
		assertSweepTestExists(t, jail, false)
	})
}

func TestCopyHandlersPrepareTheJailUnderTheLifecycleLock(t *testing.T) {
	for _, op := range []string{"sandbox.archive", "sandbox.transfer"} {
		body := sourceCase(t, op)
		lock := strings.Index(body, "lockSnapLifecycle(p.SandboxID)")
		prep := strings.Index(body, "prepareJailForCopy(p.SandboxID, src)")
		if lock < 0 || prep < lock {
			t.Fatalf("%s does not converge the snapshot state under the lifecycle lock (lock=%d prep=%d)", op, lock, prep)
		}
	}
	if !strings.Contains(sourceCase(t, "sandbox.archive"), "archiveTarArgs(") {
		t.Fatal("sandbox.archive does not apply the candidate excludes")
	}
	if !strings.Contains(sourceCase(t, "sandbox.transfer"), "transferRsyncArgs(") {
		t.Fatal("sandbox.transfer does not apply the candidate excludes")
	}
}

// Regression guard for the restore/extract I/O-priority story, both chapters.
//
// 2026-10-13: the COMPRESS side (archiveTarArgs) was ioniced to the idle class
// so archiving a STOPPED box could not CPU/disk-starve serving VMs. The EXTRACT
// side (sandbox.unarchive, sandbox.restore_from_backup) was then pulled into the
// SAME idle discipline — `nice -n 19 ionice -c 3` + 2-thread decompress.
//
// 2026-10-14 (slow-load incident): that was wrong for the extract side, because
// a USER is waiting on a restore. The idle I/O class only gets disk when nothing
// best-effort wants it, so a single co-resident guest cold-boot's virtio-blk
// reads starved the extract — a multi-GB rootfs that extracts in ~10s took ~100s.
//
// The fix threads a `background` flag through restoreTarArgs: both current
// callers are user-facing and MUST pass background=false (best-effort I/O at
// normal priority + all-core decompress + only a light nice), while background=
// true keeps the idle throttle for any future extract nobody is waiting on. This
// guard asserts BOTH the call sites and BOTH modes of the function.
func TestRestoreAndUnarchiveExtractAtUserFacingSpeed(t *testing.T) {
	// Both current callers are user-facing: the extract must go through
	// restoreTarArgs AND ask for the foreground (background=false) profile.
	for op, call := range map[string]string{
		"sandbox.unarchive":           `restoreTarArgs(archPath, filepath.Join(dataRoot, "vms"), false)`,
		"sandbox.restore_from_backup": `restoreTarArgs(bkPath, stageDir, false)`,
	} {
		body := sourceCase(t, op)
		if !strings.Contains(body, "restoreTarArgs(") {
			t.Fatalf("%s extracts without restoreTarArgs — a bare extract starves co-resident guest boots", op)
		}
		if !strings.Contains(body, call) {
			t.Fatalf("%s must extract at user-facing speed via %s — a user is waiting on this restore, "+
				"it must not be idle-throttled (2026-10-14 ~100s-vs-10s slow load)", op, call)
		}
	}

	// background=false: full speed for the waiting user — best-effort (not idle)
	// I/O, all-core decompress, no heavy nice.
	fg := strings.Join(restoreTarArgs("/x.tar.zst", "/dst", false), " ")
	for _, want := range []string{"ionice -c 2", "zstd -T0", "-xf /x.tar.zst", "-C /dst"} {
		if !strings.Contains(fg, want) {
			t.Fatalf("foreground restoreTarArgs missing %q: got %q", want, fg)
		}
	}
	for _, banned := range []string{"-c 3", "zstd -T2", "-n 19"} {
		if strings.Contains(fg, banned) {
			t.Fatalf("foreground restoreTarArgs must not idle-throttle, found %q: got %q", banned, fg)
		}
	}

	// background=true: the idle throttle is preserved for any future extract
	// nobody is waiting on (mirror of archiveTarArgs).
	bg := strings.Join(restoreTarArgs("/x.tar.zst", "/dst", true), " ")
	for _, want := range []string{"ionice -c 3", "zstd -T2", "-n 19", "-xf /x.tar.zst", "-C /dst"} {
		if !strings.Contains(bg, want) {
			t.Fatalf("background restoreTarArgs missing idle-throttle %q: got %q", want, bg)
		}
	}
}

// A FOREGROUND user create/resume must NOT idle its own CAS materialize — that
// fetch is exactly what the user is waiting on. Only a BACKGROUND materialize
// (warm/prewarm/rebalance-migrate target-pull) idles its I/O so it yields to a
// co-resident guest boot. backgroundLowerIO encodes that split (2026-10-13).
func TestBackgroundLowerIOOnlyIdlesBackground(t *testing.T) {
	if backgroundLowerIO(false) != nil {
		t.Fatal("foreground materialize must not lower I/O priority — it is the boot the user is waiting on")
	}
	if backgroundLowerIO(true) == nil {
		t.Fatal("background materialize must idle its I/O so it yields to co-resident guest boots")
	}
}

func TestDeleteChecksInFlightCommandsBeforeAndUnderTheLifecycleLock(t *testing.T) {
	body := sourceCase(t, "sandbox.delete")
	first := strings.Index(body, "sandboxBusyElsewhere(p.SandboxID)")
	lock := strings.Index(body, "lockSnapLifecycle(p.SandboxID)")
	second := strings.LastIndex(body, "sandboxBusyElsewhere(p.SandboxID)")
	stop := strings.Index(body, "stopVM(p.SandboxID)")
	if first < 0 || lock < 0 || first > lock {
		t.Fatal("sandbox.delete waits on the snapshot lifecycle lock before checking for a command in flight")
	}
	if second < lock || second > stop {
		t.Fatal("sandbox.delete no longer re-checks for a command in flight once it holds the lifecycle lock")
	}
	if !strings.Contains(sandboxDeleteDeferral("sbx"), "sandbox.delete deferred: another command is still executing") {
		t.Fatal("the deferral lost the benign-retry wording")
	}
}
