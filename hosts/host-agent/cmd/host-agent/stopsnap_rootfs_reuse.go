package main

// ── AN EVICTED STOP SNAPSHOT STILL HAS ITS DISK ON THIS HOST ─────────────────
//
// stopsnap_evict.go drops a pushed stop-snap/ 15 minutes after the stop, and
// with it the identity marker. rootfs.ext4 stays in the jail, untouched. The
// next /start on the same host then finds "local-missing-or-invalid" and
// re-assembles BOTH halves through CAS: the memory image (which really is
// gone) and the disk (which is sitting right there).
//
// Prod 2026-10-15, 24 h on .121 and .125: ~94 % of starts took that path, and
// 99 % of starts land on the host the sandbox stopped on. Rootfs materialize
// on that path: p50 2.3 s, p90 8.7 s, in parallel with the memory fetch and
// competing with it for the same chunk cache, L2 and S3 (the 2026-10-15
// replay put the saving at p50 -1.1 s, p90 -6.1 s of fetch-resume).
//
// So the evictor leaves one small record in the jail, and the fetch reflinks
// the jail's own rootfs into the restore candidate instead of materializing it,
// when, and only when, it provably holds the bytes the refs name:
//
//   - the record names the refs' generation (immutable and globally unique)
//     and, when both carry one, the same capture token;
//   - the record is only written for an intact memory pair whose marker
//     carries a published generation: the push wrote that generation into the
//     marker for THIS capture's token (pause.go), and a pair a resume consumed
//     (stop-meta disk_only, written before CH can run) is never recorded. That
//     is the trust the same-host local resume already places in the pair;
//   - the rootfs inode has not changed since: same device, inode, size, mtime
//     and ctime as at eviction, checked before AND after the clone. Any write,
//     truncate, resize2fs or replace moves ctime (userspace cannot set it).
//
// Anything else, including a reflink the filesystem refuses, falls back to the
// CAS materialize exactly as before. The memory image still comes through CAS.
// The candidate is then validated and published by the same journaled
// transaction as a fully fetched one.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const (
	evictedStopCaptureName    = ".evicted-stop-capture.json"
	evictedStopCaptureVersion = 1
)

// rootfsFingerprint identifies one version of one rootfs file. ctime is the
// load-bearing field: the kernel sets it on every data or metadata change and
// userspace cannot set it back.
type rootfsFingerprint struct {
	Dev     uint64 `json:"dev"`
	Ino     uint64 `json:"ino"`
	Size    int64  `json:"size"`
	MtimeNs int64  `json:"mtime_ns"`
	CtimeNs int64  `json:"ctime_ns"`
}

type evictedStopCapture struct {
	Version      int               `json:"version"`
	CaptureToken string            `json:"capture_token"`
	Generation   string            `json:"generation"`
	Rootfs       rootfsFingerprint `json:"rootfs"`
}

func evictedStopCapturePath(jailDir string) string {
	return filepath.Join(jailDir, evictedStopCaptureName)
}

func statRootfsFingerprint(path string) (rootfsFingerprint, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return rootfsFingerprint{}, err
	}
	if !fi.Mode().IsRegular() {
		return rootfsFingerprint{}, errors.New("rootfs is not a regular file")
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return rootfsFingerprint{}, errors.New("rootfs stat has no inode identity")
	}
	return rootfsFingerprint{
		Dev: uint64(st.Dev), Ino: st.Ino, Size: fi.Size(),
		MtimeNs: st.Mtim.Nano(), CtimeNs: st.Ctim.Nano(),
	}, nil
}

// recordEvictedStopCapture writes the record before the evictor removes
// snapDir. It fails (and leaves no record) for anything that is not an intact,
// published memory pair. The caller holds the sandbox's upload and lifecycle
// locks.
func recordEvictedStopCapture(jailDir, snapDir string) error {
	record := evictedStopCapturePath(jailDir)
	_ = os.Remove(record) // never let an older capture's record outlive this eviction
	marker, err := readStopSnapIncarnation(snapDir)
	if err != nil {
		return fmt.Errorf("no published generation: %w", err)
	}
	if err := validateResumeSidecarDir(snapDir); err != nil {
		return fmt.Errorf("not an intact memory pair: %w", err)
	}
	fp, err := statRootfsFingerprint(filepath.Join(jailDir, "rootfs.ext4"))
	if err != nil {
		return err
	}
	return writeJSONDurable(record, evictedStopCapture{
		Version: evictedStopCaptureVersion, CaptureToken: marker.CaptureToken,
		Generation: marker.Generation, Rootfs: fp,
	})
}

func readEvictedStopCapture(jailDir string) (evictedStopCapture, error) {
	var rec evictedStopCapture
	b, err := readFileInJailCapped(jailDir, filepath.Base(evictedStopCapturePath(jailDir)), 1<<20)
	if err != nil {
		return rec, err
	}
	if err := json.Unmarshal(b, &rec); err != nil {
		return evictedStopCapture{}, err
	}
	if rec.Version != evictedStopCaptureVersion || rec.Generation == "" {
		return evictedStopCapture{}, errors.New("invalid evicted capture record")
	}
	return rec, nil
}

// cloneEvictedRootfs makes dst share src's extents. A var so tests can stand in
// for FICLONE on a filesystem without reflink. Under the host-wide reflink
// bound like every other clone; --reflink=always, because a byte copy of a
// multi-GB disk is slower than the materialize it replaces.
var cloneEvictedRootfs = func(sandboxID, src, dst string, background bool) error {
	out, _, _, err := runReflink("evicted-rootfs "+sandboxID, background, "cp", "--reflink=always", src, dst)
	if err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}

// Reasons reuseEvictedRootfs returns. Logged; asserted by tests.
const (
	rootfsReuseNoRecord        = "no-record"
	rootfsReuseOtherGeneration = "other-generation"
	rootfsReuseOtherCapture    = "other-capture"
	rootfsReuseRootfsChanged   = "rootfs-changed"
	rootfsReuseSizeMismatch    = "size-mismatch"
	rootfsReuseCloneFailed     = "clone-failed"
	rootfsReuseChangedInClone  = "rootfs-changed-during-clone"
	rootfsReuseSidecarFailed   = "sidecar-failed"
	rootfsReuseSameCapture     = "evicted-same-capture"
)

// reuseEvictedRootfs puts the jail's rootfs into dst (the restore candidate's
// rootfs.ext4, with its manifest-sha256 sidecar) when the eviction record
// proves it is the generation refs name. On false, dst does not exist and the
// caller materializes through CAS.
func reuseEvictedRootfs(sandboxID, jailDir string, refs SnapRefs, dst, rootfsManifestSHA string, background bool) (bool, string) {
	rec, err := readEvictedStopCapture(jailDir)
	if err != nil {
		return false, rootfsReuseNoRecord
	}
	if rec.Generation != refs.Generation {
		return false, rootfsReuseOtherGeneration
	}
	if refs.CaptureToken != "" && rec.CaptureToken != "" && rec.CaptureToken != refs.CaptureToken {
		return false, rootfsReuseOtherCapture
	}
	src := filepath.Join(jailDir, "rootfs.ext4")
	if fp, err := statRootfsFingerprint(src); err != nil || fp != rec.Rootfs {
		return false, rootfsReuseRootfsChanged
	}
	if rec.Rootfs.Size != refs.RootfsSizeBytes {
		return false, rootfsReuseSizeMismatch
	}
	fail := func(why string) (bool, string) {
		_ = os.Remove(dst)
		_ = os.Remove(dst + ".manifest-sha256")
		return false, why
	}
	_ = os.Remove(dst)
	if err := cloneEvictedRootfs(sandboxID, src, dst, background); err != nil {
		log.Printf("[host-agent] sandbox %s: rootfs reflink from the evicted capture failed, materializing through CAS: %v", sandboxID, err)
		return fail(rootfsReuseCloneFailed)
	}
	if fp, err := statRootfsFingerprint(src); err != nil || fp != rec.Rootfs {
		return fail(rootfsReuseChangedInClone)
	}
	if fi, err := os.Lstat(dst); err != nil || !fi.Mode().IsRegular() || fi.Size() != refs.RootfsSizeBytes {
		return fail(rootfsReuseChangedInClone)
	}
	// The same identity sidecar a materialize leaves: validateStagedSnapshot
	// requires it, and syncRestoreCandidate makes it durable with the rest.
	if err := os.WriteFile(dst+".manifest-sha256", []byte(rootfsManifestSHA), 0o644); err != nil {
		return fail(rootfsReuseSidecarFailed)
	}
	return true, rootfsReuseSameCapture
}

// reuseEvictedRootfsTimed is reuseEvictedRootfs plus the line an operator
// greps for. Silent when the jail has no record (a cross-host fetch, or a stop
// the evictor never touched): that is the common, uninteresting case.
func reuseEvictedRootfsTimed(sandboxID, jailDir string, refs SnapRefs, dst, rootfsManifestSHA string, background bool) (bool, time.Duration) {
	t0 := time.Now()
	ok, why := reuseEvictedRootfs(sandboxID, jailDir, refs, dst, rootfsManifestSHA, background)
	took := time.Since(t0)
	switch {
	case ok:
		log.Printf("[host-agent] sandbox %s: rootfs reused from the evicted capture (generation=%s) in %dms; only memory comes through CAS",
			sandboxID, refs.Generation, took.Milliseconds())
	case why != rootfsReuseNoRecord:
		log.Printf("[host-agent] sandbox %s: evicted-capture rootfs not reused (%s); materializing through CAS", sandboxID, why)
	}
	return ok, took
}
