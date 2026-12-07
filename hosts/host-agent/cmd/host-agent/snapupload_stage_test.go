package main

// A /start must never be able to move the bytes a stop-snapshot upload is
// reading.
//
// THE RACE. pauseAndSave spawns an async goroutine that chunk-reads the
// sandbox's rootfs + memory image and pushes them to S3 under a 30-minute
// deadline, handing it the per-sandbox snapUploadLock. That lock makes the next
// PAUSE wait; it was acquired in exactly one place (pauseAndSave) and nothing on
// the start path ever took it. So a /start rebooted the guest onto the same
// rootfs.ext4 inode the uploader was still walking, the guest wrote underneath
// it, and cas.ChunkAndUpload — one open, then ReadAt chunk after chunk —
// published a manifest stitched from before and after the restart.
//
// Every signal said fine: the stop succeeded, the upload succeeded, the refs
// POST succeeded, the start succeeded. It surfaces only on a later cross-host
// resume, possibly days later on another host, from a snapshot nothing here ever
// flagged. Rapid stop→start cycles are the trigger — the exact workload being
// re-enabled.
//
// The fix reuses #596: the uploader reads a reflink clone taken while the VM is
// down and never opens a live file again. These tests hold that line from three
// sides — the staged tree is really immutable under a restart, the clone is
// really a CLONE and not a byte copy (which is what makes it safe to take beside
// a live filesystem), and pause really hands the uploader the clone rather than
// the jaildir.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// stagingRunnableOrSkip answers ONE question: can the production staging command
// run on this filesystem at all? It does NOT prove FICLONE, and must never be
// read as proving it — ficloneOrSkip and TestStagingClonesRatherThanCopies do
// that, and the split is what stops one probe standing in for both.
//
// The probe this replaces ran `cp --reflink=always` on a 5-byte file and called
// exit 0 proof that "FICLONE works here". Exit 0 is evidence about the cp binary,
// not about the filesystem — a cp that ignored the flag and byte-copied would
// look identical. (Checked rather than assumed: alpine:3's BusyBox 1.37 cp does
// NOT advertise --reflink in its usage line but DOES implement it — it fails with
// "failed to clone: Not supported" on tmpfs and "Cross-device link" across mounts
// — so on this container the old probe happened to be measuring the right thing.
// It was still resting on an accident of the image.)
//
// Gating the immutability tests on this weaker question is right: a staged tree is
// immutable under a concurrent /start whether cp cloned it or copied it, so the
// property under test is real either way, and the tests keep running wherever the
// staging command runs at all. Atomicity is the property that needs a real clone,
// and it is asserted separately, against the ioctl and the extent map.
func stagingRunnableOrSkip(t *testing.T, dir string) {
	t.Helper()
	src := filepath.Join(dir, ".stage-probe")
	if err := os.WriteFile(src, []byte("probe"), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command("cp", "--reflink=always", src, src+".copy").CombinedOutput()
	os.Remove(src)
	os.Remove(src + ".copy")
	if err != nil {
		t.Skipf("`cp --reflink=always` cannot run under %s (%v: %s) — prod data roots are XFS reflink=1; "+
			"the staging path cannot be exercised here", dir, err, strings.TrimSpace(string(out)))
	}
}

// ficloneOrSkip PROVES the filesystem can clone, by issuing the ioctl the
// production path depends on rather than by asking a cp binary that may be
// lying. FICLONE is the entire reason --reflink=always is mandatory: the kernel
// performs it under the inode locks after flushing dirty pages, so the clone is
// atomic against a concurrent writer, which is what lets a stop take it beside a
// filesystem the guest is about to run on again.
func ficloneOrSkip(t *testing.T, dir string) {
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
	if err := unix.IoctlFileClone(int(dst.Fd()), int(src.Fd())); err != nil {
		t.Skipf("FICLONE is not supported under %s (%v) — prod data roots are XFS reflink=1 "+
			"(infra/01-bootstrap.sh mkfs's reflink=1, 02-verify.sh checks it); "+
			"the atomicity guarantee cannot be exercised here", dir, err)
	}
}

// physicalExtents reports WHERE a file's data actually lives on the device, via
// FIEMAP. Two files that share extents map to the same physical blocks; a byte
// copy necessarily maps to different ones, because the source still occupies the
// originals.
//
// This replaced a free-space measurement (clone cost vs the cost of a control
// byte copy), which was correct in isolation and flaky in the suite: statfs
// accounts for the WHOLE filesystem, so every other test's writes land in the
// delta. FIEMAP asks about this inode only and cannot be perturbed by a
// neighbour.
const (
	fsIocFiemap      = 0xc020660b // FS_IOC_FIEMAP
	fiemapFlagSync   = 0x0001     // flush before mapping — delalloc extents are otherwise invisible
	fiemapMaxExtents = 64
)

type fiemapHdr struct {
	Start, Length                        uint64
	Flags, MappedExtents, ExtentCount, _ uint32
}

type fiemapExtent struct {
	Logical, Physical, Length uint64
	_                         [2]uint64
	Flags                     uint32
	_                         [3]uint32
}

type fiemapReq struct {
	hdr     fiemapHdr
	extents [fiemapMaxExtents]fiemapExtent
}

func physicalExtents(t *testing.T, path string) []uint64 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	req := &fiemapReq{hdr: fiemapHdr{Length: ^uint64(0), Flags: fiemapFlagSync, ExtentCount: fiemapMaxExtents}}
	// x/sys/unix has no FIEMAP wrapper; the ioctl takes one pointer argument.
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), uintptr(fsIocFiemap), uintptr(unsafe.Pointer(req))); errno != 0 {
		t.Skipf("FIEMAP unsupported for %s (%v) — extent sharing cannot be observed here", path, errno)
	}
	n := int(req.hdr.MappedExtents)
	if n > fiemapMaxExtents {
		n = fiemapMaxExtents
	}
	out := make([]uint64, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, req.extents[i].Physical)
	}
	return out
}

// stagedJail lays down a jaildir exactly as pauseAndSave leaves one: the rootfs
// the VM was running from, plus the stop-snap dir holding the memory image and
// the sidecar trio.
func stagedJail(t *testing.T, id string) string {
	t.Helper()
	jail := filepath.Join(dataRoot, "vms", id)
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "PAUSE-TIME ROOTFS")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "memory-ranges"), "PAUSE-TIME MEMORY")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "config.json"),
		`{"memory":{"mergeable":true},"fs":[{"socket":"/x/vfsd.sock"}]}`)
	mustMkFile(t, filepath.Join(jail, "stop-snap", "state.json"), "PAUSE-TIME STATE")
	mustMkFile(t, filepath.Join(jail, "stop-snap", "stop-meta.json"), `{"ip":"10.42.1.7"}`)
	return jail
}

// TestUploadTreeSurvivesAStartOnTheSameSandbox is the race, reproduced: stage
// the upload, then do to the jaildir exactly what a /start does to it, and
// require that what the uploader reads did not move.
func TestUploadTreeSurvivesAStartOnTheSameSandbox(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)

	id := "sbx_stage_race"
	jail := stagedJail(t, id)

	staging, cleanup, err := stageSnapForUpload(id, jail)
	if err != nil {
		t.Fatalf("stageSnapForUpload: %v", err)
	}
	defer cleanup()

	// THE START. Three things it really does to this jaildir, all of which the
	// uploader used to be reading at the time:
	//   1. the resumed guest writes to rootfs.ext4 (the torn image),
	//   2. loadAndResume rewrites stop-snap/config.json in place,
	//   3. the disk-only branch renames rootfs.ext4 aside and boots a fresh
	//      overlay in its place — the uploader's path then names a file the
	//      guest is actively writing.
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), []byte("GUEST WROTE THIS AFTER RESTART"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := rewriteSnapConfigForRestore(filepath.Join(jail, "stop-snap", "config.json"), vmRateLimitsFromEnv()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(jail, "rootfs.ext4"), filepath.Join(jail, "rootfs-resume-src.ext4")); err != nil {
		t.Fatal(err)
	}
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "FRESH OVERLAY THE GUEST IS WRITING")

	want := map[string]string{
		filepath.Join("rootfs.ext4"):                "PAUSE-TIME ROOTFS",
		filepath.Join("stop-snap", "memory-ranges"): "PAUSE-TIME MEMORY",
		filepath.Join("stop-snap", "state.json"):    "PAUSE-TIME STATE",
	}
	for rel, exp := range want {
		got, rerr := os.ReadFile(filepath.Join(staging, rel))
		if rerr != nil {
			t.Fatalf("uploader would fail to read %s: %v", rel, rerr)
		}
		if string(got) != exp {
			t.Fatalf("%s moved under the uploader: got %q, want the pause-time bytes %q — "+
				"this is the torn manifest that only shows up on a cross-host resume", rel, got, exp)
		}
	}
	// config.json is rewritten in place by every resume; the staged copy must
	// still be the one that belongs to this memory image.
	cfg, rerr := os.ReadFile(filepath.Join(staging, "stop-snap", "config.json"))
	if rerr != nil {
		t.Fatal(rerr)
	}
	if !strings.Contains(string(cfg), `"mergeable":true`) || !strings.Contains(string(cfg), "vfsd.sock") {
		t.Fatalf("staged config.json followed the live one through a resume rewrite: %s", cfg)
	}
}

// TestStagingClonesRatherThanCopies is the atomicity proof the old reflink probe
// only claimed to give.
//
// A byte copy of a live rootfs reads a moving target — the very tearing this
// file exists to close — and it also costs a full second copy of the image on a
// host whose ENOSPC hardening we have paid for twice. FICLONE does neither, and
// its atomicity is why a stop may take this clone beside a filesystem the guest
// is about to run on again.
//
// Observed, not inferred from the flag: the staged rootfs must occupy the SAME
// physical blocks as the live one. A control byte copy of the same file is mapped
// too, so the test also proves its own instrument can tell the two apart.
func TestStagingClonesRatherThanCopies(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	ficloneOrSkip(t, dataRoot)

	id := "sbx_stage_extents"
	jail := filepath.Join(dataRoot, "vms", id)
	// 8 MiB of NON-ZERO bytes: enough to be mapped as real extents, and not
	// all-zero, which `cp`'s default --sparse=auto would punch into holes.
	blob := make([]byte, 8<<20)
	for i := range blob {
		blob[i] = byte(i%251) + 1
	}
	if err := os.MkdirAll(filepath.Join(jail, "stop-snap"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "rootfs.ext4"), blob, 0o600); err != nil {
		t.Fatal(err)
	}
	mustMkFile(t, filepath.Join(jail, "stop-snap", "memory-ranges"), "PAUSE-TIME MEMORY")

	staging, cleanup, err := stageSnapForUpload(id, jail)
	if err != nil {
		t.Fatalf("stageSnapForUpload: %v", err)
	}
	defer cleanup()

	live := physicalExtents(t, filepath.Join(jail, "rootfs.ext4"))
	staged := physicalExtents(t, filepath.Join(staging, "rootfs.ext4"))
	if len(live) == 0 || len(staged) == 0 {
		t.Skipf("FIEMAP mapped no extents (live=%d staged=%d) — nothing to compare", len(live), len(staged))
	}
	same := len(live) == len(staged)
	for i := range live {
		if same && live[i] != staged[i] {
			same = false
		}
	}
	if !same {
		t.Fatalf("the staged rootfs occupies DIFFERENT physical blocks from the live one "+
			"(live=%v staged=%v) — `cp --reflink=always` byte-copied instead of cloning. A byte copy "+
			"of a live rootfs reads a moving target, which is the torn image this staging exists to "+
			"prevent, and it costs a second full copy of the image on the host's disk", live, staged)
	}
	// The instrument's own control: a real copy of the same bytes must NOT look
	// shared, or the assertion above would pass on anything.
	// Plain cp may itself reflink, so explicitly forbid CoW in the control.
	ctl := filepath.Join(dataRoot, "control-copy.ext4")
	if out, cerr := exec.Command("cp", "--reflink=never", filepath.Join(jail, "rootfs.ext4"), ctl).CombinedOutput(); cerr != nil {
		t.Fatalf("control byte copy: %v: %s", cerr, out)
	}
	defer os.Remove(ctl)
	if copied := physicalExtents(t, ctl); len(copied) > 0 && copied[0] == live[0] {
		t.Fatalf("a plain byte copy reported the same physical blocks as its source (%v) — this "+
			"filesystem's FIEMAP cannot distinguish sharing, so the assertion above proved nothing", copied)
	}
}

// TestStagingCoversEveryFileTheUploaderReads pins the staged set to
// uploadVMDirToS3's actual read set rather than to a list someone remembered.
// A file added to sidecarFileNames and not to the clone is a fresh hole of the
// same shape.
func TestStagingCoversEveryFileTheUploaderReads(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)

	id := "sbx_stage_coverage"
	jail := stagedJail(t, id)
	staging, cleanup, err := stageSnapForUpload(id, jail)
	if err != nil {
		t.Fatalf("stageSnapForUpload: %v", err)
	}
	defer cleanup()

	reads := []string{"rootfs.ext4", filepath.Join("stop-snap", "memory-ranges")}
	for _, name := range sidecarFileNames {
		reads = append(reads, filepath.Join("stop-snap", name))
	}
	for _, rel := range reads {
		if _, err := os.Stat(filepath.Join(staging, rel)); err != nil {
			t.Fatalf("uploadVMDirToS3 reads %s but it was not staged (%v) — it would read the LIVE file, "+
				"which a concurrent /start is free to move", rel, err)
		}
	}
}

// TestStagingIsOutsideTheJaildir. sandbox.delete and the heartbeat reapDisk path
// both RemoveAll vms/<id>, and neither waits for an upload goroutine — the
// sandbox-busy hold is released when the stop COMMAND returns, not when its
// upload finishes. A staging dir inside the jaildir would also double every
// sandbox.archive tarball.
func TestStagingIsOutsideTheJaildir(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_stage_outside"
	jail := filepath.Join(dataRoot, "vms", id)
	if isUnder(jail, snapUploadStagingDir(id)) {
		t.Fatalf("staging dir %s lives inside the jaildir — sandbox.delete and reapDisk RemoveAll that "+
			"path out from under a running upload, and sandbox.archive would tar the clone too",
			snapUploadStagingDir(id))
	}
}

// TestStagingFailureLeavesNothingBehind. The clone is the only thing standing
// between a multi-GB reflink and the disk, and failures here are the likely
// ones (no rootfs, no reflink support). A staging dir left behind on the error
// path diverges from the live rootfs block by block and is never swept until
// the next restart.
func TestStagingFailureLeavesNothingBehind(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_stage_fail"
	jail := filepath.Join(dataRoot, "vms", id)
	mustMkFile(t, filepath.Join(jail, "rootfs.ext4"), "rootfs") // no stop-snap → cp fails

	if _, _, err := stageSnapForUpload(id, jail); err == nil {
		t.Fatal("staging reported success with no stop-snap to clone — the uploader would publish " +
			"refs for an image that was never captured")
	}
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("failed staging left %s on disk (err=%v)", snapUploadStagingDir(id), err)
	}
}

// TestStagingFailureReleasesItsCloneSlot. cloneGate is shared with every spawn on
// this host; a slot leaked on the failure path ratchets the cap down until every
// clone blocks for ever — the bug #585 nearly shipped, on the path that matters.
func TestStagingFailureReleasesItsCloneSlot(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_stage_slot"
	mustMkFile(t, filepath.Join(dataRoot, "vms", id, "rootfs.ext4"), "rootfs") // no stop-snap → cp fails
	// Bounded, because the failure mode IS a permanent block: with the slot
	// leaked, the (bgCap+1)th call never returns and an unbounded loop would hang
	// the whole package until go test's global timeout instead of naming the bug.
	done := make(chan error, 1)
	go func() {
		for i := 0; i < cloneGate.cap+1; i++ {
			if _, _, err := stageSnapForUpload(id, filepath.Join(dataRoot, "vms", id)); err == nil {
				done <- fmt.Errorf("expected the staging clone to fail with no stop-snap to clone")
				return
			}
		}
		done <- nil
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatalf("staging blocked after %d failures — the clone slot is leaked on the failure path, "+
			"so the host's clone cap ratchets to zero and every spawn blocks for ever", cloneGate.bgCap)
	}
	if inUse, bgInUse, _ := cloneGate.stats(); inUse != 0 || bgInUse != 0 {
		t.Fatalf("cloneGate is holding %d slot(s) (%d background) after failed stagings — the host's "+
			"clone cap ratchets to zero and every spawn blocks for ever", inUse, bgInUse)
	}
}

// TestStagingCloneCannotStarveASpawn is the gate half of the fix, and it is not
// an abstraction over the gate — it drives the real stageSnapForUpload.
//
// THE HAZARD. Stops fan out with no per-cycle cap: enforceIdleStop's
// `UPDATE ... RETURNING` (apps/api/src/reconciler.ts) takes every idle sandbox in
// one statement and enqueues a stop for each. Before this classification, four of
// those stops could hold all four cloneGate slots for tens of seconds each while a
// user's sandbox.create sat on a flat 180 s deadline. buildio.go records that exact
// pattern as a MEASURED prod regression on the sibling gate — creates p50 12.1 s →
// 248.7 s, max 900 s, the dominant source of [alert:stuck_provisioning] — and states
// the rule it breaks: BACKGROUND WORK MAY NEVER HOLD EVERY SLOT (bgCap < cap).
//
// Two mutations die here. Make the staging clone foreground and it acquires while
// background capacity is full, so the first select fires. Set bgCap == cap and the
// background holders below fill the gate outright, so the foreground acquire blocks.
func TestStagingCloneCannotStarveASpawn(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()
	stagingRunnableOrSkip(t, dataRoot)

	id := "sbx_stage_starve"
	jail := stagedJail(t, id)

	// Saturate the BACKGROUND allowance, the way a burst of concurrent stops does.
	for i := 0; i < cloneGate.bgCap; i++ {
		cloneGate.acquire(true)
	}
	released := false
	releaseBg := func() {
		if released {
			return
		}
		released = true
		for i := 0; i < cloneGate.bgCap; i++ {
			cloneGate.release(true)
		}
	}
	defer releaseBg()

	staged := make(chan func(), 1)
	go func() {
		_, cleanup, err := stageSnapForUpload(id, jail)
		if err != nil {
			staged <- func() {}
			return
		}
		staged <- cleanup
	}()

	// It must QUEUE. A staging clone that runs here is competing for the last slot
	// with a user's spawn.
	select {
	case cleanup := <-staged:
		cleanup()
		t.Fatal("the staging clone took a slot while the background allowance was already full — " +
			"it is not classified background, so a burst of stops can hold every slot and a user's " +
			"sandbox.create queues behind clones nobody is waiting on")
	case <-time.After(300 * time.Millisecond):
	}

	// …while a FOREGROUND clone — a spawn's cloneRootfs — still gets in immediately.
	got := make(chan struct{})
	go func() {
		cloneGate.acquire(false)
		close(got)
		cloneGate.release(false)
	}()
	select {
	case <-got:
	case <-time.After(10 * time.Second):
		t.Fatalf("a foreground clone could not acquire while %d background clones held the gate "+
			"(cap=%d bgCap=%d) — this is the create-starvation regression, reproduced",
			cloneGate.bgCap, cloneGate.cap, cloneGate.bgCap)
	}

	// And the staged clone is not starved for ever: it runs as soon as a
	// background slot frees. Yielding to a spawn is the point; being dropped is not.
	releaseBg()
	select {
	case cleanup := <-staged:
		cleanup()
	case <-time.After(10 * time.Second):
		t.Fatal("the staging clone never acquired after the background allowance drained — " +
			"a stop that never stages never uploads, and that sandbox can no longer be live-migrated")
	}
}

// TestStartupSweepReclaimsStrandedClones. A deploy host-roll SIGKILLs the agent
// mid-upload; the deferred cleanup never runs. Nothing else ever looks at these
// dirs, which is precisely how 167 GB of archive tarballs sat stranded for six
// days.
func TestStartupSweepReclaimsStrandedClones(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	mustMkFile(t, filepath.Join(snapUploadStagingDir("sbx_dead_upload"), "rootfs.ext4"), "stranded clone")
	sweepSnapUploadStaging()
	if _, err := os.Stat(filepath.Join(dataRoot, "snap-upload")); !os.IsNotExist(err) {
		t.Fatalf("a clone stranded by a killed agent survived startup (err=%v)", err)
	}
}

// TestDeleteReclaimsStagingClone. A sandbox deleted mid-upload must not leave
// its clone behind: nothing else is keyed on that id ever again, so the bytes
// would sit there until the next agent restart.
func TestDeleteReclaimsStagingClone(t *testing.T) {
	prev := dataRoot
	dataRoot = t.TempDir()
	defer func() { dataRoot = prev }()

	id := "sbx_delete_mid_upload"
	mustMkFile(t, filepath.Join(snapUploadStagingDir(id), "rootfs.ext4"), "clone being uploaded")
	removeSandboxLocalArtifacts(id)
	if _, err := os.Stat(snapUploadStagingDir(id)); !os.IsNotExist(err) {
		t.Fatalf("sandbox.delete left the upload clone %s behind (err=%v)", snapUploadStagingDir(id), err)
	}
}

// ───────────────────── source guards ─────────────────────
//
// Comments are stripped before matching: a fix's own comment names the thing it
// replaced, so an un-stripped guard passes on the explanation instead of the
// code. (Same reason as backupSrc — it has burned this suite before.)

func strippedSrc(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		out.WriteString(line)
		out.WriteByte('\n')
	}
	return out.String()
}

func TestUploaderIsHandedTheCloneNotTheJaildir(t *testing.T) {
	src := strippedSrc(t, "pause.go")
	if strings.Contains(src, "uploadVMDirToS3(ctx, sandboxID, jailDirSnap)") {
		t.Fatal("the upload reads the LIVE jaildir again — a /start reboots the guest onto that same " +
			"rootfs and the published manifest is torn, silently, until a cross-host resume")
	}
	if !strings.Contains(src, "uploadVMDirToS3(ctx, sandboxID, uploadDir)") {
		t.Fatal("could not find the upload call taking the staged clone")
	}
}

// TestTheFenceIsTakenBeforeTheStopReturns replaces this file's
// TestCloneIsTakenBeforeTheStopReturns, and the replacement is deliberate rather
// than a weakened assertion — say so out loud, because "I edited the guard" is
// normally the sound of a broken fix.
//
// The old test asserted that the CLONE is taken before pauseAndSave returns. That
// is a stronger statement than the guarantee needs and it cost prod 19x on stop
// latency (p50 1,514 ms → 28,959 ms, max 66,122 ms, all three hosts). What the
// published manifest actually requires is that the clone precede the GUEST RUNNING
// AGAIN — and #617's own fence is what enforces that, on both doors into the
// rootfs (loadAndResume, sandbox.resize_boot).
//
// So the invariant moves down one level: THE FENCE, not the clone, must be held
// before the stop returns. Everything the old test protected is still protected —
// by awaitSnapStaging, by the behavioural tests in snapupload_async_test.go, and
// by the ordering asserted here — and the clone runs where nobody is waiting on it.
func TestTheFenceIsTakenBeforeTheStopReturns(t *testing.T) {
	src := strippedSrc(t, "pause.go")
	lock := strings.Index(src, "fence.Lock()")
	spawn := strings.Index(src, "go func() {\n\t\t\tdefer mu.Unlock()")
	if lock < 0 || spawn < 0 {
		t.Fatal("could not locate the fence acquire and the upload goroutine")
	}
	if lock > spawn {
		t.Fatal("the fence is acquired inside the upload goroutine — a /start dispatched between the " +
			"stop returning and that goroutine running finds it FREE, boots the guest, and the clone " +
			"then pairs a post-restart disk with pause-time RAM")
	}
	if strings.Contains(src, "stageSnapForUpload(sandboxID, jailDirSnap)") {
		t.Fatal("the clone is taken inside the stop again — that is the 19x stop-latency regression, " +
			"and the control plane no longer budgets sandbox.stop for it")
	}
}

func TestStagedCloneIsAlwaysCleanedUp(t *testing.T) {
	// The clone shares extents at birth and diverges as the live rootfs is
	// written, so one left behind is an invisible ratchet on host disk.
	//
	// ANCHORED to the upload goroutine, not merely to the file: a `defer
	// cleanup()` anywhere in pause.go would satisfy a whole-file grep while the
	// goroutine that actually owns the clone leaked it.
	src := strippedSrc(t, "pause.go")
	spawn := strings.Index(src, "go func() {\n\t\t\tdefer mu.Unlock()")
	upload := strings.Index(src, "uploadVMDirToS3(ctx, sandboxID, uploadDir)")
	if spawn < 0 || upload < 0 || upload < spawn {
		t.Fatal("could not locate the upload goroutine")
	}
	if !strings.Contains(src[spawn:upload], "defer cleanup()") {
		t.Fatal("the upload goroutine no longer reclaims its staging clone on every exit path")
	}
}

func TestStagingRefusesAByteCopy(t *testing.T) {
	// FICLONE's atomicity is the entire reason the clone is safe to take beside
	// a live filesystem, and the reason a stop no longer has to block a start.
	// --reflink=auto lets cp fall back silently to a byte copy, which reads a
	// moving target — the very tearing this closes.
	src := strippedSrc(t, "snapupload_stage.go")
	if strings.Contains(src, "--reflink=auto") {
		t.Fatal("the staging clone can fall back to a full byte copy — that has no atomicity and " +
			"reintroduces the torn image")
	}
	if !strings.Contains(src, `"--reflink=always"`) {
		t.Fatal("the staging clone no longer demands a strict reflink")
	}
}

func TestStartupSweepIsWiredIn(t *testing.T) {
	// A sweep nothing calls reclaims nothing. It must also run before the poll
	// loop — that ordering is what makes a blanket RemoveAll safe.
	src := strippedSrc(t, "main.go")
	sweep := strings.Index(src, "sweepSnapUploadStaging()")
	poll := strings.Index(src, "\tpollLoop(ctx)")
	if sweep < 0 {
		t.Fatal("nothing calls sweepSnapUploadStaging — clones stranded by a killed agent are never reclaimed")
	}
	if poll >= 0 && sweep > poll {
		t.Fatal("the staging sweep runs after the command poll loop starts — it could then delete a " +
			"clone this agent is actively uploading")
	}
}

func TestStagingFailureIsNotDescribedAsAnRsyncFallback(t *testing.T) {
	// THERE IS NO RSYNC ON THIS FLEET. crossHostTransferRefusal
	// (apps/api/src/migration.ts) THROWS before any sandbox.transfer is enqueued,
	// because host→host ssh between DCs is not permitted — the guard exists
	// because the CP used to enqueue the doomed command, sit on a 10-minute
	// deadline, fail, and PAGE for it (prod 2026-08-04, five times).
	//
	// So an operator reading "cross-host /resume will rsync" in the journal is
	// being told to expect a retry that cannot happen. The truth is narrower and
	// worse: this sandbox cannot be live-migrated off this host until its next
	// stop uploads, and evacuating it degrades to archive.
	//
	// Stripped source, so this checks the LOG LINES an operator actually sees,
	// not the prose explaining them.
	for _, f := range []string{"pause.go", "snapupload_stage.go"} {
		if strings.Contains(strippedSrc(t, f), "rsync") {
			t.Fatalf("%s tells the operator a stop-snap failure falls back to rsync — it does not; "+
				"the CP refuses the migration outright and evacuation degrades to archive", f)
		}
	}
	src := strippedSrc(t, "pause.go")
	if !strings.Contains(src, "evacuation degrades to archive") {
		t.Fatal("the staging/upload failure log no longer names what actually happens to this sandbox")
	}
}

// The backup used to discard the meta.json write error:
//
//	_ = os.WriteFile(metaPath, metaJSON, 0o644)
//
// Discarding it did not make the backup succeed. It moved the failure into tar,
// which then ran against a file that was never written and reported:
//
//	backup tar: exit status 2: tar: <id>.meta.json: Cannot stat:
//	No such file or directory
//
// — the symptom, with the cause thrown away. Observed on dev 2026-08-29 for a
// sandbox DELETED while its backup was in flight: teardown removed the
// directory under the write. A full disk produces the same tar line, and the
// two are indistinguishable once the error is gone, so the control plane cannot
// tell an expected race from an incident.
func TestBackupReportsAMetaWriteFailureRatherThanLettingTarFindIt(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	if strings.Contains(s, "_ = os.WriteFile(metaPath") {
		t.Fatal("the meta.json write error is discarded again; tar will report a missing file " +
			"instead of the reason it is missing")
	}
	i := strings.Index(s, "os.WriteFile(metaPath")
	if i < 0 {
		t.Fatal("the meta.json write moved; this guard needs updating with it")
	}
	// The write must be error-checked, and the check must come BEFORE the tar
	// that consumes the file.
	if !strings.Contains(s[:i], "if werr := ") && !strings.Contains(s[i-40:i], "if ") {
		t.Fatal("the meta.json write is not error-checked")
	}
	tarAt := strings.Index(s, "stageBackupTarball(bkDir, bkPath")
	if tarAt < 0 || tarAt < i {
		t.Fatalf("the tar must consume meta.json AFTER the checked write (write=%d tar=%d)", i, tarAt)
	}
	between := s[i:tarAt]
	if !strings.Contains(between, "errMsg = ") {
		t.Fatal("a failed meta write must set errMsg before the tar runs")
	}
}
