package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

const (
	stopSnapRestoreJournalName = ".stop-snap-restore.json"
	stopSnapIncarnationName    = ".restore-incarnation.json"
	stopSnapRestoreVersion     = 1
)

type stopSnapIncarnation struct {
	Version      int    `json:"version"`
	CaptureToken string `json:"capture_token"`
	Generation   string `json:"generation"`
}

type stopSnapRestoreJournal struct {
	Version              int    `json:"version"`
	Generation           string `json:"generation"`
	CaptureToken         string `json:"capture_token"`
	CandidateBase        string `json:"candidate_base"`
	Phase                string `json:"phase"`
	RollbackFromPhase    string `json:"rollback_from_phase,omitempty"`
	OldRootfs            bool   `json:"old_rootfs"`
	OldRootfsETag        bool   `json:"old_rootfs_etag"`
	OldRootfsManifestSHA bool   `json:"old_rootfs_manifest_sha"`
	OldSnapDir           bool   `json:"old_snap_dir"`
}

type localStopSnapshotObservation struct {
	Identity string
}

// ResumedFrom values reported on a start completion.
const (
	resumedFromLocal   = "local"   // the local pair, identified by its marker
	resumedFromFetched = "fetched" // the authoritative generation, published before resume
	resumedFromLegacy  = "legacy"  // a local pair with no identity marker
)

type snapshotStartLifecycleResult struct {
	IP             string
	AlreadyRunning bool
	// Identity of the bytes the guest was resumed from. Empty when
	// AlreadyRunning, or when the local snapshot carries no marker.
	ResumedCaptureToken string
	ResumedGeneration   string
	ResumedFrom         string
	// What the start restored (start_restore.go): memory, disk_only, or running
	// for an AlreadyRunning start. Empty when the resume noted nothing.
	Restore string
	release func()
}

func (result *snapshotStartLifecycleResult) releaseLifecycle() {
	if result.release != nil {
		result.release()
		result.release = nil
	}
}

var snapshotRestorePublishHook = func(string) error { return nil }

func lockSnapLifecycle(sandboxID string) func() {
	mu := getSnapStagingLock(sandboxID)
	mu.Lock()
	return mu.Unlock
}

// How often a start still waiting for a sandbox's snapshot-lifecycle fence says
// so. A var so tests need not wait it out.
var snapLifecycleWaitLogEvery = 30 * time.Second

// lockSnapLifecycleLogged is lockSnapLifecycle for sandbox.start: the same
// fence, but a wait for it is never silent. A stop holds the fence for its whole
// critical section, and a stop parked behind a hypervisor that cannot exit held
// it for over a day (prod 2026-10-15/16): each start of that box logged
// "op=sandbox.start" and then nothing until the control plane timed it out 5
// minutes later. The wait itself is unchanged; it now names itself, and how
// long it lasted.
func lockSnapLifecycleLogged(sandboxID, what string) func() {
	mu := getSnapStagingLock(sandboxID)
	if mu.TryLock() {
		return mu.Unlock
	}
	start := time.Now()
	log.Printf("[host-agent] sandbox %s: %s waits for the snapshot lifecycle fence (another stop, upload or restore of this sandbox holds it)", sandboxID, what)
	acquired := make(chan struct{})
	every := snapLifecycleWaitLogEvery // read here: a test restores it when it ends
	go func() {
		t := time.NewTicker(every)
		defer t.Stop()
		for {
			select {
			case <-acquired:
				return
			case <-t.C:
				log.Printf("[host-agent] sandbox %s: %s STILL waiting for the snapshot lifecycle fence after %s", sandboxID, what, time.Since(start).Round(time.Second))
			}
		}
	}()
	mu.Lock()
	close(acquired)
	log.Printf("[host-agent] sandbox %s: %s got the snapshot lifecycle fence after %s", sandboxID, what, time.Since(start).Round(time.Millisecond))
	return mu.Unlock
}

func snapshotRestoreJournalPath(jailDir string) string {
	return filepath.Join(jailDir, stopSnapRestoreJournalName)
}

func snapshotIncarnationPath(snapDir string) string {
	return filepath.Join(snapDir, stopSnapIncarnationName)
}

func writeJSONDurable(path string, value any) error {
	staged, err := prepareJSONDurable(path, value)
	if err != nil {
		return err
	}
	defer staged.discard()
	return staged.publish()
}

// preparedJSON is a synced private file, not yet visible at the destination.
// Splitting preparation from publication lets a caller overlap writeback with
// independent work without exposing a state change before that work succeeds.
type preparedJSON struct {
	path string
	tmp  string
}

func prepareJSONDurable(path string, value any) (_ *preparedJSON, err error) {
	b, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".new.")
	if err != nil {
		return nil, err
	}
	staged := &preparedJSON{path: path, tmp: tmp.Name()}
	defer func() {
		if err != nil {
			_ = tmp.Close()
			staged.discard()
		}
	}()
	if err = tmp.Chmod(0o600); err != nil {
		return nil, err
	}
	if _, err = tmp.Write(b); err != nil {
		return nil, err
	}
	if err = tmp.Sync(); err != nil {
		return nil, err
	}
	if err = tmp.Close(); err != nil {
		return nil, err
	}
	return staged, nil
}

func (s *preparedJSON) discard() {
	if s != nil {
		_ = os.Remove(s.tmp)
	}
}

func (s *preparedJSON) publish() error {
	if err := os.Rename(s.tmp, s.path); err != nil {
		return err
	}
	// A failed directory sync may already have published the replacement.
	// Report it; callers must not proceed on an unconfirmed durable state.
	return syncDirectory(filepath.Dir(s.path))
}

func syncDirectory(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func syncRegularFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func syncRestoreCandidate(candidateDir string) error {
	return filepath.WalkDir(candidateDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("restore candidate contains symlink %s", path)
		}
		if entry.Type().IsRegular() {
			return syncRegularFile(path)
		}
		if entry.IsDir() {
			return syncDirectory(path)
		}
		return fmt.Errorf("restore candidate contains unsupported entry %s", path)
	})
}

func readStopSnapMarker(snapDir string) (stopSnapIncarnation, error) {
	var incarnation stopSnapIncarnation
	path := snapshotIncarnationPath(snapDir)
	info, err := os.Lstat(path)
	if err != nil {
		return incarnation, err
	}
	if !info.Mode().IsRegular() {
		return incarnation, errors.New("stop snapshot identity is not a regular file")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return incarnation, err
	}
	if err := json.Unmarshal(b, &incarnation); err != nil {
		return incarnation, err
	}
	if incarnation.Version != stopSnapRestoreVersion {
		return stopSnapIncarnation{}, errors.New("invalid stop snapshot marker version")
	}
	return incarnation, nil
}

func readStopSnapIncarnation(snapDir string) (stopSnapIncarnation, error) {
	incarnation, err := readStopSnapMarker(snapDir)
	if err != nil {
		return incarnation, err
	}
	if incarnation.Generation == "" ||
		!resumeGenerationPattern.MatchString(incarnation.Generation) {
		return stopSnapIncarnation{}, errors.New("invalid stop snapshot incarnation")
	}
	return incarnation, nil
}

func writeLocalStopCapture(snapDir, captureToken string) error {
	if captureToken == "" {
		return nil
	}
	return writeJSONDurable(snapshotIncarnationPath(snapDir), stopSnapIncarnation{
		Version: stopSnapRestoreVersion, CaptureToken: captureToken,
	})
}

func writeStopSnapIncarnation(snapDir string, refs SnapRefs) error {
	if refs.Generation == "" || !resumeGenerationPattern.MatchString(refs.Generation) {
		return errors.New("invalid stop snapshot generation")
	}
	return writeJSONDurable(snapshotIncarnationPath(snapDir), stopSnapIncarnation{
		Version: stopSnapRestoreVersion, CaptureToken: refs.CaptureToken, Generation: refs.Generation,
	})
}

// consumeStopSnapMemoryImage durably downgrades the local stop snapshot to
// disk-only before a guest restored from its memory image can run.
//
// A memory image is only valid over the disk it was captured with. Once the
// resumed guest runs it may write that disk, and nothing guarantees a fresh
// stop capture follows: the VM can be reaped as stale, crash, fail its
// readiness check or lose its host. Restoring the same image again would pair
// old RAM (page cache, filesystem metadata) with a newer disk. So the image is
// consumed by the resume itself, not by a later event that may never happen:
// every later start of this pair cold-boots the current rootfs, or fetches a
// strictly newer capture (chooseSnapshotSource). The next successful stop
// writes a fresh stop-meta.json and a new capture.
//
// Fsynced before CH is spawned, so a crash at any point after the guest could
// have run finds the downgrade on disk; a crash between this write and the
// spawn loses RAM that could still have been used, never the reverse. undo
// restores the original stop-meta.json and is only for a spawn that provably
// never happened (exec failed).
func consumeStopSnapMemoryImage(snapDir string) (undo func() error, err error) {
	staged, err := prepareConsumedStopSnap(snapDir)
	if err != nil {
		return nil, err
	}
	defer staged.discard()
	return staged.publish()
}

// preparedStopSnap syncs the downgrade privately. The lifecycle fence must be
// held from preparation through publication/cleanup. A network failure before
// publication leaves the original image resumable; no early disk-only marker.
type preparedStopSnap struct {
	*preparedJSON
	original []byte
}

func prepareConsumedStopSnap(snapDir string) (*preparedStopSnap, error) {
	path := filepath.Join(snapDir, "stop-meta.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var meta map[string]json.RawMessage
	if err := json.Unmarshal(raw, &meta); err != nil {
		return nil, err
	}
	if meta == nil {
		return nil, errors.New("stop-meta is null")
	}
	meta["disk_only"] = json.RawMessage("true")
	staged, err := prepareJSONDurable(path, meta)
	if err != nil {
		return nil, err
	}
	return &preparedStopSnap{preparedJSON: staged, original: raw}, nil
}

func (s *preparedStopSnap) discard() {
	if s != nil {
		s.preparedJSON.discard()
	}
}

func (s *preparedStopSnap) publish() (func() error, error) {
	if err := s.preparedJSON.publish(); err != nil {
		return nil, err
	}
	return func() error { return writeJSONDurable(s.path, json.RawMessage(s.original)) }, nil
}

// pendingStopSnap always joins on cleanup: no writer can outlive the caller's
// lifecycle fence. No state is read until ready closes. Only the caller can
// publish, after network success and before CH's launch gate is released.
type pendingStopSnap struct {
	ready  chan struct{}
	staged *preparedStopSnap
	err    error
}

func prepareConsumedStopSnapAsync(snapDir string) *pendingStopSnap {
	return startStopSnapPreparation(func() (*preparedStopSnap, error) {
		return prepareConsumedStopSnap(snapDir)
	})
}

func startStopSnapPreparation(prepare func() (*preparedStopSnap, error)) *pendingStopSnap {
	p := &pendingStopSnap{ready: make(chan struct{})}
	go func() {
		defer close(p.ready)
		p.staged, p.err = prepare()
	}()
	return p
}

func (p *pendingStopSnap) discard() {
	<-p.ready
	p.staged.discard()
}

func (p *pendingStopSnap) publish() (func() error, error) {
	<-p.ready
	if p.err != nil {
		return nil, p.err
	}
	return p.staged.publish()
}

// stopSnapshotMatchesRefs reports whether the local pair is byte-for-byte the
// generation refs name ("already have it"). Generation is globally unique and
// immutable, so it is the identity. The capture token is an epoch, not an
// identity: it is compared only when both sides carry one, so a marker written
// without a token (warm replica, older control plane) still matches refs that
// carry one and vice versa.
func stopSnapshotMatchesRefs(jailDir string, refs SnapRefs) bool {
	snapDir := filepath.Join(jailDir, "stop-snap")
	incarnation, err := readStopSnapIncarnation(snapDir)
	if err != nil {
		return false
	}
	if incarnation.Generation != refs.Generation ||
		(refs.CaptureToken != "" && incarnation.CaptureToken != "" && incarnation.CaptureToken != refs.CaptureToken) {
		return false
	}
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() || rootfs.Size() != refs.RootfsSizeBytes {
		return false
	}
	memory, err := os.Lstat(filepath.Join(snapDir, "memory-ranges"))
	if err != nil || !memory.Mode().IsRegular() || memory.Size() != refs.MemSizeBytes {
		return false
	}
	return validateResumeSidecarDir(snapDir) == nil
}

// localStopSnapshotValid reports whether the jail holds a complete resumable
// local pair, and whether that pair is a disk-only stop.
func localStopSnapshotValid(jailDir string) (valid, diskOnly bool) {
	snapDir := filepath.Join(jailDir, "stop-snap")
	rootfs, err := os.Lstat(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil || !rootfs.Mode().IsRegular() || rootfs.Size() == 0 {
		return false, false
	}
	var localMeta stopSnapMeta
	if b, err := os.ReadFile(filepath.Join(snapDir, "stop-meta.json")); err == nil && json.Unmarshal(b, &localMeta) == nil && localMeta.DiskOnly {
		return validateDiskOnlyStopSnapshot(snapDir) == nil, true
	}
	meta, err := validateStopSnapshotSidecar(snapDir)
	if err != nil {
		return false, false
	}
	memory, err := os.Lstat(filepath.Join(snapDir, "memory-ranges"))
	return !meta.DiskOnly && err == nil && memory.Mode().IsRegular() && memory.Size() > 0, false
}

// captureTokenPattern is the shape of a sandbox.stop command id: cmd_ plus a
// Crockford ULID. ULIDs sort lexicographically by their creation time, so two
// parseable tokens of one sandbox order its stop epochs.
var captureTokenPattern = regexp.MustCompile(`^cmd_[0-9A-HJKMNP-TV-Z]{26}$`)

func generationUnixMs(generation string) (int64, bool) {
	if !resumeGenerationPattern.MatchString(generation) {
		return 0, false
	}
	ms, err := strconv.ParseInt(generation[:strings.IndexByte(generation, '-')], 10, 64)
	return ms, err == nil
}

// Reasons returned by chooseSnapshotSource. Stable strings: they are logged and
// asserted by tests.
const (
	snapshotSourceLocalInvalid           = "local-missing-or-invalid"
	snapshotSourceLegacyLocal            = "legacy-local"
	snapshotSourceSameCapture            = "same-capture"
	snapshotSourceSameGenerationMismatch = "same-generation-size-mismatch"
	snapshotSourceUnparseableToken       = "unparseable-token"
	snapshotSourceLocalNewerCapture      = "local-newer-capture"
	snapshotSourceAuthoritativeNewer     = "authoritative-newer-capture"
	snapshotSourceUnpublishedLocal       = "unpublished-or-untagged-local"
	snapshotSourceUnparseableGeneration  = "unparseable-generation"
	snapshotSourceLocalNewerGeneration   = "local-newer-generation"
	snapshotSourceAuthoritativeNewerGen  = "authoritative-newer-generation"
)

// chooseSnapshotSource decides whether sandbox.start resumes the local stop
// snapshot or replaces it with the generation refs name. The caller holds the
// snapshot lifecycle lock.
//
// The marker names the capture (token) and, once published, the generation
// of the local bytes. The rules, in order:
//
//   - A marker that exists but cannot be read is fail-closed while a valid local
//     pair would be at stake (operator fix: remove the marker; the snapshot is
//     then legacy-local). With no valid local pair there is nothing to protect
//     and the authoritative generation is fetched.
//   - No valid local pair: fetch.
//   - No marker: resume local. This is the behaviour before capture identity
//     existed and keeps rolling upgrades of stopped sandboxes resumable.
//   - Both tokens known and equal: local is the same capture. A different or
//     missing generation only means the control plane's refs for this capture
//     have not landed. A same-generation memory snapshot must still match the
//     refs' sizes; a disk-only local (including a memory image deliberately
//     downgraded after a poisoned restore) always wins.
//   - Both tokens known and different: the newer ULID wins. Unparseable tokens
//     cannot be ordered, so the authoritative refs win.
//   - A token missing on either side (older control plane, or a marker written
//     by a warm replica): an unpublished local capture resumes locally (equals
//     the pre-identity behaviour); equal generations are the same bytes; two
//     different generations are ordered by their leading unix-ms. That compares
//     two hosts' clocks, which NTP bounds far below the resume+stop interval
//     separating two captures of one sandbox; a tie keeps local.
func chooseSnapshotSource(jailDir string, refs SnapRefs) (useLocal bool, reason string, err error) {
	snapDir := filepath.Join(jailDir, "stop-snap")
	marker, markerErr := readStopSnapMarker(snapDir)
	hasMarker := markerErr == nil
	valid, diskOnly := localStopSnapshotValid(jailDir)
	if markerErr != nil && !os.IsNotExist(markerErr) {
		if !valid {
			return false, snapshotSourceLocalInvalid, nil
		}
		return false, "", fmt.Errorf("read local stop snapshot identity: %w", markerErr)
	}
	if !valid {
		return false, snapshotSourceLocalInvalid, nil
	}
	if !hasMarker {
		return true, snapshotSourceLegacyLocal, nil
	}
	sameGeneration := func() (bool, string) {
		if !diskOnly && !stopSnapshotMatchesRefs(jailDir, refs) {
			return false, snapshotSourceSameGenerationMismatch
		}
		return true, snapshotSourceSameCapture
	}
	if refs.CaptureToken != "" && marker.CaptureToken != "" {
		if marker.CaptureToken == refs.CaptureToken {
			if marker.Generation != "" && marker.Generation == refs.Generation {
				use, why := sameGeneration()
				return use, why, nil
			}
			return true, snapshotSourceSameCapture, nil
		}
		if !captureTokenPattern.MatchString(marker.CaptureToken) || !captureTokenPattern.MatchString(refs.CaptureToken) {
			return false, snapshotSourceUnparseableToken, nil
		}
		if marker.CaptureToken > refs.CaptureToken {
			return true, snapshotSourceLocalNewerCapture, nil
		}
		return false, snapshotSourceAuthoritativeNewer, nil
	}
	if refs.Generation == "" || marker.Generation == "" {
		return true, snapshotSourceUnpublishedLocal, nil
	}
	if marker.Generation == refs.Generation {
		use, why := sameGeneration()
		return use, why, nil
	}
	localMs, localOK := generationUnixMs(marker.Generation)
	refsMs, refsOK := generationUnixMs(refs.Generation)
	if !localOK || !refsOK {
		return false, snapshotSourceUnparseableGeneration, nil
	}
	if refsMs > localMs {
		return false, snapshotSourceAuthoritativeNewerGen, nil
	}
	return true, snapshotSourceLocalNewerGeneration, nil
}

func observeLocalStopSnapshot(jailDir string) localStopSnapshotObservation {
	// Standalone fetch releases the lifecycle lock while bytes materialize. A
	// local stop may replace a legacy snapshot (which has no incarnation marker)
	// in that interval, so existence + marker text is not a sufficient optimistic
	// fence. Hash the small identity files and record size/mtime for the large
	// disk and memory image. Publication rechecks this exact observation under
	// the lifecycle lock and refuses to overwrite anything that changed.
	h := sha256.New()
	for _, path := range []string{
		filepath.Join(jailDir, "rootfs.ext4"),
		filepath.Join(jailDir, "rootfs.ext4.manifest-etag"),
		filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"),
		filepath.Join(jailDir, "stop-snap", "memory-ranges"),
		snapshotIncarnationPath(filepath.Join(jailDir, "stop-snap")),
		filepath.Join(jailDir, "stop-snap", "config.json"),
		filepath.Join(jailDir, "stop-snap", "state.json"),
		filepath.Join(jailDir, "stop-snap", "stop-meta.json"),
	} {
		info, err := os.Lstat(path)
		fmt.Fprintf(h, "%s\x00", filepath.Base(path))
		if err != nil {
			fmt.Fprintf(h, "error=%v\x00", err)
			continue
		}
		fmt.Fprintf(h, "mode=%d size=%d mtime=%d\x00", info.Mode(), info.Size(), info.ModTime().UnixNano())
		if info.Mode().IsRegular() && info.Size() <= 16<<20 {
			f, openErr := os.Open(path)
			if openErr != nil {
				fmt.Fprintf(h, "open=%v\x00", openErr)
				continue
			}
			_, copyErr := io.Copy(h, f)
			closeErr := f.Close()
			fmt.Fprintf(h, "copy=%v close=%v\x00", copyErr, closeErr)
		}
	}
	return localStopSnapshotObservation{Identity: fmt.Sprintf("%x", h.Sum(nil))}
}

func sameLocalStopSnapshot(a, b localStopSnapshotObservation) bool { return a == b }

// migratedSandboxDirCleanupAllowed decides whether a delayed sandbox.delete_dir
// may remove a jail the sandbox migrated away from. The capture token is the
// strong fence when both the control plane and the marker carry one; without
// either (older control plane, or a sandbox stopped before capture markers
// existed) the rootfs mtime round-trip guard decides, exactly as before.
func migratedSandboxDirCleanupAllowed(sandboxID, jailDir string, notAfterMs int64, expectedCaptureToken string) (bool, string) {
	if notAfterMs <= 0 {
		return false, "missing-cutoff"
	}
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return false, "sandbox-running"
	}
	if expectedCaptureToken != "" {
		marker, err := readStopSnapMarker(filepath.Join(jailDir, "stop-snap"))
		if err != nil && !os.IsNotExist(err) {
			return false, "capture-ambiguous"
		}
		if err == nil && marker.CaptureToken != "" && marker.CaptureToken != expectedCaptureToken {
			return false, "capture-changed"
		}
	}
	if rootfs, err := os.Stat(filepath.Join(jailDir, "rootfs.ext4")); err == nil && rootfs.ModTime().UnixMilli() > notAfterMs {
		return false, "round-trip-guard"
	}
	return true, ""
}

// runSnapshotStartLifecycle is the host command's stopped->running critical
// section. It owns one uninterrupted lifecycle lock from journal recovery and
// local-generation selection through CH readiness. Different command IDs can
// arrive concurrently; the second observes the VM installed by the first and
// returns idempotently instead of launching another CH.
//
// On a resume it reports the identity of the bytes handed to CH
// (ResumedCaptureToken, ResumedGeneration, read from the marker after the
// source decision) and where they came from (ResumedFrom). An AlreadyRunning
// result makes no identity claim and leaves them empty.
func runSnapshotStartLifecycle(
	sandboxID, jailDir string,
	refs *SnapRefs,
	fetchAuthoritative func() error,
	resume func() (string, error),
) (snapshotStartLifecycleResult, error) {
	return runSnapshotStartLifecycleBy(time.Time{}, sandboxID, jailDir, refs, fetchAuthoritative, resume)
}

// runSnapshotStartLifecycleBy is runSnapshotStartLifecycle for a command with a
// control-plane deadline (start_deadline.go): once the fence is held, a start
// whose deadline passed while it waited is refused without touching the VM. A
// zero deadline (older control plane, tests) never expires.
func runSnapshotStartLifecycleBy(
	deadline time.Time,
	sandboxID, jailDir string,
	refs *SnapRefs,
	fetchAuthoritative func() error,
	resume func() (string, error),
) (snapshotStartLifecycleResult, error) {
	asked := time.Now()
	unlock := lockSnapLifecycleLogged(sandboxID, "start")
	if err := startDeadlineSpent(sandboxID, deadline, asked, time.Now()); err != nil {
		unlock()
		return snapshotStartLifecycleResult{}, err
	}
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		unlock()
		return snapshotStartLifecycleResult{}, fmt.Errorf("recover interrupted stop snapshot restore: %w", err)
	}
	vmsMu.Lock()
	running := vms[sandboxID]
	vmsMu.Unlock()
	if running != nil {
		return snapshotStartLifecycleResult{IP: running.ip, AlreadyRunning: true, Restore: startRestoreRunning, release: unlock}, nil
	}
	// A create of this sandbox claimed it under this same fence and has not
	// installed its VM yet (create_admit.go). Resuming now would put a second
	// hypervisor on the jail the create is building.
	if createInFlight(sandboxID) {
		unlock()
		return snapshotStartLifecycleResult{}, errors.New("a create of this sandbox is still running on this host")
	}
	if findCHPidForSock(filepath.Join(jailDir, "api.sock")) > 0 {
		unlock()
		return snapshotStartLifecycleResult{}, errors.New("cloud-hypervisor already exists without a recovered VM entry")
	}
	resumedFrom := resumedFromLocal
	if refs != nil && (refs.HasMemory() || refs.HasRootfs()) {
		useLocal, reason, err := chooseSnapshotSource(jailDir, *refs)
		if err != nil {
			unlock()
			return snapshotStartLifecycleResult{}, fmt.Errorf("inspect local stop snapshot identity: %w", err)
		}
		logSnapshotSourceDecision(sandboxID, jailDir, *refs, useLocal, reason)
		if !useLocal {
			if fetchAuthoritative == nil {
				unlock()
				return snapshotStartLifecycleResult{}, errors.New("authoritative snapshot fetch is unavailable")
			}
			if err := fetchAuthoritative(); err != nil {
				unlock()
				return snapshotStartLifecycleResult{}, fmt.Errorf("snap fetch before start: %w", err)
			}
			resumedFrom = resumedFromFetched
		}
	}
	result := snapshotStartLifecycleResult{release: unlock, ResumedFrom: resumedFrom}
	if marker, err := readStopSnapMarker(filepath.Join(jailDir, "stop-snap")); err == nil {
		result.ResumedCaptureToken = marker.CaptureToken
		result.ResumedGeneration = marker.Generation
	} else if resumedFrom == resumedFromLocal {
		result.ResumedFrom = resumedFromLegacy
	}
	takeResumeRestore(sandboxID) // nothing left over from an earlier start
	ip, err := resume()
	if err != nil {
		unlock()
		return snapshotStartLifecycleResult{}, err
	}
	result.IP = ip
	result.Restore = takeResumeRestore(sandboxID)
	return result, nil
}

func logSnapshotSourceDecision(sandboxID, jailDir string, refs SnapRefs, useLocal bool, reason string) {
	marker, _ := readStopSnapMarker(filepath.Join(jailDir, "stop-snap"))
	source := "fetch"
	if useLocal {
		source = "local"
	}
	format := "[host-agent] sandbox %s: stop snapshot source=%s reason=%s local(token=%q generation=%q) refs(token=%q generation=%q)"
	if reason == snapshotSourceLocalNewerCapture || reason == snapshotSourceLocalNewerGeneration {
		format = "[host-agent] WARN sandbox %s: stop snapshot source=%s reason=%s local(token=%q generation=%q) refs(token=%q generation=%q): control plane refs are older than the local capture"
	}
	log.Printf(format, sandboxID, source, reason, marker.CaptureToken, marker.Generation, refs.CaptureToken, refs.Generation)
}

func validateStopSnapshotSidecar(snapDir string) (stopSnapMeta, error) {
	for _, name := range sidecarFileNames {
		path := filepath.Join(snapDir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			if err == nil {
				err = errors.New("not a regular file")
			}
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		var object map[string]json.RawMessage
		if err := json.Unmarshal(b, &object); err != nil || object == nil {
			if err == nil {
				err = errors.New("expected JSON object")
			}
			return stopSnapMeta{}, fmt.Errorf("required sidecar %s: %w", name, err)
		}
		switch name {
		case "config.json":
			// These two objects are stable CH restore inputs across the supported
			// versions. Requiring their presence rejects `{}` before replacing a
			// usable local generation without pinning optional/device fields that
			// legitimately vary by runtime and CH release.
			for _, field := range []string{"cpus", "memory"} {
				var value map[string]json.RawMessage
				if raw, ok := object[field]; !ok || json.Unmarshal(raw, &value) != nil || len(value) == 0 {
					return stopSnapMeta{}, fmt.Errorf("required sidecar config.json has no %s object", field)
				}
			}
		case "state.json":
			// CH's serialized state keys have changed over time, but an empty
			// object cannot describe any resumable VM on any supported version.
			if len(object) == 0 {
				return stopSnapMeta{}, errors.New("required sidecar state.json is empty")
			}
		}
	}
	var meta stopSnapMeta
	b, _ := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err := json.Unmarshal(b, &meta); err != nil {
		return stopSnapMeta{}, fmt.Errorf("stop-meta.json: %w", err)
	}
	if err := validateStopSnapMetaNetwork(meta); err != nil {
		return stopSnapMeta{}, err
	}
	return meta, nil
}

// validateStopSnapMetaNetwork rejects malformed IP/MAC/TAP fields in
// stop-meta.json before they can reach ip-link deletion or nft -f - scripts.
func validateStopSnapMetaNetwork(meta stopSnapMeta) error {
	if meta.IP == "" || meta.Mac == "" || meta.Tap == "" || meta.Rootfs == "" || meta.Cpu < 0 || meta.RamMb < 0 {
		return errors.New("stop-meta.json is incompatible with a snapshot restore")
	}
	ip, err := netip.ParseAddr(meta.IP)
	if err != nil || !ip.Is4() || !netip.MustParsePrefix("10.42.0.0/16").Contains(ip) {
		return fmt.Errorf("stop-meta.json: invalid guest IP %q", meta.IP)
	}
	if err := l2iso.ValidateTapName(meta.Tap); err != nil || !strings.HasPrefix(meta.Tap, "pt-") {
		return fmt.Errorf("stop-meta.json: invalid tap %q", meta.Tap)
	}
	if err := l2iso.ValidateElem(l2iso.SetTapMAC, l2iso.Elem{Tap: meta.Tap, Val: meta.Mac}); err != nil {
		return fmt.Errorf("stop-meta.json: invalid mac %q", meta.Mac)
	}
	return nil
}

func validateDiskOnlyStopSnapshot(snapDir string) error {
	path := filepath.Join(snapDir, "stop-meta.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		if err == nil {
			err = errors.New("not a regular file")
		}
		return fmt.Errorf("required sidecar stop-meta.json: %w", err)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("required sidecar stop-meta.json: %w", err)
	}
	var meta stopSnapMeta
	if err := json.Unmarshal(b, &meta); err != nil {
		return fmt.Errorf("stop-meta.json: %w", err)
	}
	if !meta.DiskOnly {
		return errors.New("stop-meta.json is incompatible with a disk-only restore")
	}
	if err := validateStopSnapMetaNetwork(meta); err != nil {
		return errors.New("stop-meta.json is incompatible with a disk-only restore")
	}
	return nil
}

func validateResumeSidecarDir(snapDir string) error {
	meta, err := validateStopSnapshotSidecar(snapDir)
	if err != nil {
		return err
	}
	if meta.DiskOnly {
		return errors.New("stop-meta.json is incompatible with a memory snapshot restore")
	}
	return nil
}

// validateStagedSnapshot checks a materialized candidate against refs, stamps
// its identity marker and makes it durable. The fsync is what lets a later
// start trust a committed journal on size alone; timing (optional) records it as
// the staged_sync phase.
func validateStagedSnapshot(candidateDir string, refs SnapRefs, rootfsManifestSHA, memoryManifestSHA string, timing *resumePhaseRecorder) error {
	rootfs := filepath.Join(candidateDir, "rootfs.ext4")
	snapDir := filepath.Join(candidateDir, "stop-snap")
	for path, expected := range map[string]int64{
		rootfs:                                  refs.RootfsSizeBytes,
		filepath.Join(snapDir, "memory-ranges"): refs.MemSizeBytes,
	} {
		info, err := os.Lstat(path)
		if err != nil {
			return fmt.Errorf("validate staged %s: %w", filepath.Base(path), err)
		}
		if !info.Mode().IsRegular() || info.Size() != expected {
			return fmt.Errorf("validate staged %s: size=%d want=%d regular=%t", filepath.Base(path), info.Size(), expected, info.Mode().IsRegular())
		}
	}
	for path, expected := range map[string]string{
		rootfs + ".manifest-sha256":                             rootfsManifestSHA,
		filepath.Join(snapDir, "memory-ranges.manifest-sha256"): memoryManifestSHA,
	} {
		b, err := os.ReadFile(path)
		if err != nil || strings.TrimSpace(string(b)) != expected {
			return fmt.Errorf("validate staged manifest identity %s", filepath.Base(path))
		}
	}
	if err := validateResumeSidecarDir(snapDir); err != nil {
		return err
	}
	if err := writeStopSnapIncarnation(snapDir, refs); err != nil {
		return fmt.Errorf("write staged incarnation: %w", err)
	}
	if timing != nil {
		timing.begin("staged_sync")
		defer timing.begin("")
	}
	if err := syncRestoreCandidate(candidateDir); err != nil {
		return fmt.Errorf("sync staged snapshot: %w", err)
	}
	return syncDirectory(filepath.Dir(candidateDir))
}

func statExists(path string) (bool, error) {
	_, err := os.Lstat(path)
	if err == nil {
		return true, nil
	}
	if os.IsNotExist(err) {
		return false, nil
	}
	return false, err
}

func validateRestoreJournal(jailDir string, journal stopSnapRestoreJournal) (string, error) {
	if journal.Version != stopSnapRestoreVersion || journal.CandidateBase == "" ||
		filepath.Base(journal.CandidateBase) != journal.CandidateBase ||
		!strings.HasPrefix(journal.CandidateBase, ".stop-snap-restore-") ||
		journal.Generation == "" || !resumeGenerationPattern.MatchString(journal.Generation) {
		return "", errors.New("invalid stop snapshot restore journal")
	}
	knownForwardPhase := journal.Phase == "prepared" || journal.Phase == "committed"
	for _, phase := range []string{"old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live"} {
		knownForwardPhase = knownForwardPhase || journal.Phase == phase
	}
	knownRollbackPhase := false
	for _, phase := range []string{"rollback_rootfs", "rollback_rootfs_etag", "rollback_rootfs_sha", "rollback_snap"} {
		knownRollbackPhase = knownRollbackPhase || journal.Phase == phase
	}
	if !knownForwardPhase && !knownRollbackPhase {
		return "", errors.New("invalid stop snapshot restore journal phase")
	}
	if knownRollbackPhase && !restoreForwardPhaseKnown(journal.RollbackFromPhase) {
		return "", errors.New("rollback journal is missing its forward publication phase")
	}
	candidate := filepath.Join(jailDir, journal.CandidateBase)
	rel, err := filepath.Rel(jailDir, candidate)
	if err != nil || rel == "." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", errors.New("stop snapshot restore journal escapes jail")
	}
	return candidate, nil
}

func loadRestoreJournal(jailDir string) (stopSnapRestoreJournal, string, error) {
	var journal stopSnapRestoreJournal
	b, err := os.ReadFile(snapshotRestoreJournalPath(jailDir))
	if err != nil {
		return journal, "", err
	}
	if err := json.Unmarshal(b, &journal); err != nil {
		return journal, "", fmt.Errorf("decode restore journal: %w", err)
	}
	candidate, err := validateRestoreJournal(jailDir, journal)
	return journal, candidate, err
}

func moveIfPresent(from, to string) error {
	exists, err := statExists(from)
	if err != nil || !exists {
		return err
	}
	if err := os.RemoveAll(to); err != nil {
		return err
	}
	return os.Rename(from, to)
}

func syncRenameParents(from, to string) error {
	fromParent, toParent := filepath.Dir(from), filepath.Dir(to)
	if err := syncDirectory(fromParent); err != nil {
		return err
	}
	if toParent != fromParent {
		return syncDirectory(toParent)
	}
	return nil
}

func restorePhaseReached(current, target string) bool {
	order := []string{"prepared", "old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live", "committed"}
	currentIndex, targetIndex := -1, -1
	for i, phase := range order {
		if phase == current {
			currentIndex = i
		}
		if phase == target {
			targetIndex = i
		}
	}
	return currentIndex >= targetIndex && targetIndex >= 0
}

func restoreForwardPhaseKnown(phase string) bool {
	for _, known := range []string{"prepared", "old_rootfs_moved", "old_rootfs_etag_moved", "old_rootfs_sha_moved", "new_rootfs_live", "new_rootfs_etag_live", "new_rootfs_sha_live", "old_snap_moved", "new_snap_live"} {
		if phase == known {
			return true
		}
	}
	return false
}

func validateOldComponentForRollback(live, backup string, oldPresent, moveRecorded bool) error {
	backupPresent, err := statExists(backup)
	if err != nil {
		return err
	}
	if backupPresent || !oldPresent {
		return nil
	}
	livePresent, err := statExists(live)
	if err != nil {
		return err
	}
	if moveRecorded {
		return errors.New("journal records old component moved but backup is missing")
	}
	if !livePresent {
		return errors.New("old component is missing from both live and backup paths")
	}
	return nil
}

func restoreOldComponent(live, backup string, oldPresent bool) error {
	backupPresent, err := statExists(backup)
	if err != nil {
		return err
	}
	if oldPresent && backupPresent {
		if err := os.RemoveAll(live); err != nil {
			return err
		}
		if err := os.Rename(backup, live); err != nil {
			return err
		}
		return syncRenameParents(backup, live)
	}
	if !oldPresent {
		if err := os.RemoveAll(live); err != nil {
			return err
		}
		return syncDirectory(filepath.Dir(live))
	}
	livePresent, err := statExists(live)
	if err != nil {
		return err
	}
	if !livePresent {
		return errors.New("old component is missing from both live and backup paths")
	}
	return nil
}

// recoverSnapshotRestoreTransaction converges an interrupted publication to
// either the old local generation or no live generation at all. It never
// leaves an error behind that would fence every later start: a journal that
// cannot be read or trusted, or a rollback that cannot complete, quarantines
// the jail's snapshot state (moved aside, never deleted) and returns nil. A
// journal only exists while publishing refs the control plane holds, so after a
// quarantine the next start fetches that generation again, and a start without
// refs fails on the missing stop-meta exactly like a lost local snapshot.
//
// The only error left for a caller is the transient "sandbox is running", plus
// filesystem failures while removing a finished transaction's leftovers.
// The caller holds the snapshot lifecycle lock.
func recoverSnapshotRestoreTransaction(sandboxID, jailDir string) error {
	journalPath := snapshotRestoreJournalPath(jailDir)
	if _, err := os.Lstat(journalPath); os.IsNotExist(err) {
		return nil
	}
	// Checked before any quarantine: moving a live rootfs out from under a
	// running guest is never a recovery.
	if snapshotSandboxRunning(sandboxID, jailDir) {
		return errors.New("refusing stop snapshot transaction recovery while sandbox is running")
	}
	journal, candidate, err := loadRestoreJournal(jailDir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return quarantineSnapshotState(jailDir, fmt.Sprintf("unreadable or invalid restore journal: %v", err))
	}
	if journal.Phase != "committed" {
		components := []struct {
			live, backup, movedPhase, rollbackPhase string
			old                                     bool
		}{
			{filepath.Join(jailDir, "rootfs.ext4"), filepath.Join(candidate, "old-rootfs.ext4"), "old_rootfs_moved", "rollback_rootfs", journal.OldRootfs},
			{filepath.Join(jailDir, "rootfs.ext4.manifest-etag"), filepath.Join(candidate, "old-rootfs.ext4.manifest-etag"), "old_rootfs_etag_moved", "rollback_rootfs_etag", journal.OldRootfsETag},
			{filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"), filepath.Join(candidate, "old-rootfs.ext4.manifest-sha256"), "old_rootfs_sha_moved", "rollback_rootfs_sha", journal.OldRootfsManifestSHA},
			{filepath.Join(jailDir, "stop-snap"), filepath.Join(candidate, "old-stop-snap"), "old_snap_moved", "rollback_snap", journal.OldSnapDir},
		}
		start := 0
		for i, component := range components {
			if journal.Phase == component.rollbackPhase {
				start = i
				break
			}
		}
		forwardPhase := journal.RollbackFromPhase
		if forwardPhase == "" {
			forwardPhase = journal.Phase
		}
		for i := start; i < len(components); i++ {
			component := components[i]
			intentAlreadyDurable := journal.Phase == component.rollbackPhase
			if !intentAlreadyDurable {
				// Before recording rollback intent, preserve the old fail-closed
				// check: a forward journal that says an old component moved must
				// still have either its backup or an un-moved live original. When
				// it does not, the old generation cannot be rebuilt; quarantine
				// rather than guess.
				if err := validateOldComponentForRollback(component.live, component.backup, component.old, restorePhaseReached(forwardPhase, component.movedPhase)); err != nil {
					return quarantineSnapshotState(jailDir, fmt.Sprintf("rollback preflight %s: %v", filepath.Base(component.live), err))
				}
				if journal.RollbackFromPhase == "" {
					journal.RollbackFromPhase = forwardPhase
				}
				journal.Phase = component.rollbackPhase
				if err := writeJSONDurable(journalPath, &journal); err != nil {
					return quarantineSnapshotState(jailDir, fmt.Sprintf("record rollback intent for %s: %v", filepath.Base(component.live), err))
				}
				// The hook models process death at a durable point; it is not
				// a recovery failure and must not quarantine.
				if err := snapshotRestorePublishHook(component.rollbackPhase); err != nil {
					return err
				}
			}
			if err := restoreOldComponent(component.live, component.backup, component.old); err != nil {
				return quarantineSnapshotState(jailDir, fmt.Sprintf("rollback %s: %v", filepath.Base(component.live), err))
			}
			if err := snapshotRestorePublishHook("after_" + component.rollbackPhase); err != nil {
				return err
			}
		}
	}
	if err := os.RemoveAll(candidate); err != nil {
		return err
	}
	if err := os.Remove(journalPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	return syncDirectory(jailDir)
}

func updateRestoreJournal(jailDir string, journal *stopSnapRestoreJournal, phase string) error {
	journal.Phase = phase
	if err := writeJSONDurable(snapshotRestoreJournalPath(jailDir), journal); err != nil {
		return err
	}
	return snapshotRestorePublishHook(phase)
}

func publishStagedSnapshot(jailDir, candidateDir string, refs SnapRefs) error {
	if filepath.Dir(candidateDir) != jailDir || filepath.Base(candidateDir) == candidateDir || !strings.HasPrefix(filepath.Base(candidateDir), ".stop-snap-restore-") {
		return errors.New("restore candidate is outside jail")
	}
	journal := stopSnapRestoreJournal{
		Version: stopSnapRestoreVersion, Generation: refs.Generation, CaptureToken: refs.CaptureToken,
		CandidateBase: filepath.Base(candidateDir), Phase: "prepared",
	}
	var err error
	journal.OldRootfs, err = statExists(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil {
		return err
	}
	journal.OldRootfsETag, err = statExists(filepath.Join(jailDir, "rootfs.ext4.manifest-etag"))
	if err != nil {
		return err
	}
	journal.OldRootfsManifestSHA, err = statExists(filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"))
	if err != nil {
		return err
	}
	journal.OldSnapDir, err = statExists(filepath.Join(jailDir, "stop-snap"))
	if err != nil {
		return err
	}
	if err := updateRestoreJournal(jailDir, &journal, "prepared"); err != nil {
		return err
	}

	steps := []struct{ phase, from, to string }{
		{"old_rootfs_moved", filepath.Join(jailDir, "rootfs.ext4"), filepath.Join(candidateDir, "old-rootfs.ext4")},
		{"old_rootfs_etag_moved", filepath.Join(jailDir, "rootfs.ext4.manifest-etag"), filepath.Join(candidateDir, "old-rootfs.ext4.manifest-etag")},
		{"old_rootfs_sha_moved", filepath.Join(jailDir, "rootfs.ext4.manifest-sha256"), filepath.Join(candidateDir, "old-rootfs.ext4.manifest-sha256")},
		{"new_rootfs_live", filepath.Join(candidateDir, "rootfs.ext4"), filepath.Join(jailDir, "rootfs.ext4")},
		{"new_rootfs_etag_live", filepath.Join(candidateDir, "rootfs.ext4.manifest-etag"), filepath.Join(jailDir, "rootfs.ext4.manifest-etag")},
		{"new_rootfs_sha_live", filepath.Join(candidateDir, "rootfs.ext4.manifest-sha256"), filepath.Join(jailDir, "rootfs.ext4.manifest-sha256")},
		{"old_snap_moved", filepath.Join(jailDir, "stop-snap"), filepath.Join(candidateDir, "old-stop-snap")},
		{"new_snap_live", filepath.Join(candidateDir, "stop-snap"), filepath.Join(jailDir, "stop-snap")},
	}
	for _, step := range steps {
		if err := snapshotRestorePublishHook("before_" + step.phase); err != nil {
			return err
		}
		if err := moveIfPresent(step.from, step.to); err != nil {
			return fmt.Errorf("%s: %w", step.phase, err)
		}
		if err := syncRenameParents(step.from, step.to); err != nil {
			return fmt.Errorf("sync %s: %w", step.phase, err)
		}
		if err := updateRestoreJournal(jailDir, &journal, step.phase); err != nil {
			return err
		}
	}
	return updateRestoreJournal(jailDir, &journal, "committed")
}

func snapshotSandboxRunning(sandboxID, jailDir string) bool {
	vmsMu.Lock()
	_, tracked := vms[sandboxID]
	vmsMu.Unlock()
	return tracked || findCHPidForSock(filepath.Join(jailDir, "api.sock")) > 0
}

func newSnapshotRestoreCandidate(jailDir, generation string) (string, error) {
	if !resumeGenerationPattern.MatchString(generation) {
		return "", errors.New("invalid restore generation")
	}
	return os.MkdirTemp(jailDir, ".stop-snap-restore-"+generation+"-")
}

func removeRestoreCandidateUnlessJournaled(jailDir, candidateDir string) {
	_, journalCandidate, err := loadRestoreJournal(jailDir)
	if err != nil && !os.IsNotExist(err) {
		return
	}
	if err == nil && journalCandidate == candidateDir {
		return
	}
	_ = os.RemoveAll(candidateDir)
}
