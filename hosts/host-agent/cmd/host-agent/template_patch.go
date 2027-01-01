package main

// General template-patch fast path: derive a NEW template from an EXISTING one by
// replacing a set of files inside its rootfs (CAS delta) — NO podman rebuild.
//
// The source template's rootfs is reassembled from CAS, the requested files are
// rewritten in place inside the raw ext4 via debugfs (no mount), the image is
// e2fsck'd, and the result is chunk-uploaded as the new template. CAS
// HEAD-before-PUT means only the changed chunks ship. The source is never mutated.
//
// Scope: Platinum-specific (it owns the host filesystem + CAS); container providers have no
// rootfs handle and keeps doing a full rebuild. COLD templates are fully covered.
// STATEFUL templates ALSO need their warm snapshot dropped + re-captured (the
// frozen memory dump still runs the OLD files); the CP drives that via
// template.drop_snapshot, exactly as it does for a normal rebuild.
//
// First caller: the kortix agent-only swap (the comp ships just the kortix-agent
// binary to /usr/local/bin/kortix-agent) — but the primitive is general: any
// client can patch any files (a daemon, a config, …) at any absolute guest paths.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// defaultPatchMode is applied when a patchFile omits Mode (regular file, 0644).
const defaultPatchMode uint32 = 0o100644

// patchFile is one file to replace inside the source rootfs. S3Key points at the
// gzip'd content in object storage; GuestPath is its absolute path in the rootfs.
type patchFile struct {
	S3Key     string
	GuestPath string
	Mode      uint32 // 0 → defaultPatchMode
}

// patchTemplateFiles builds the NEW template (newTemplateID) from an EXISTING
// template's rootfs by replacing `files`, then chunk-uploads it. Returns the
// manifest fields the CP persists on the new template row (same shape as a
// build_from_* result). Never mutates the source template.
func patchTemplateFiles(ctx context.Context, newTemplateID, sourceTemplateID, sourceManifestS3Key string, sourceTotalSize int64, files []patchFile) (map[string]any, error) {
	if s3Client == nil {
		return nil, fmt.Errorf("template.patch: S3 not configured on this host")
	}
	if casMat == nil {
		return nil, fmt.Errorf("template.patch: CAS materializer not initialized")
	}
	if newTemplateID == "" || sourceManifestS3Key == "" || len(files) == 0 {
		return nil, fmt.Errorf("template.patch: newTemplateId, sourceManifestS3Key and at least one file are required")
	}
	for i, f := range files {
		if f.S3Key == "" || f.GuestPath == "" {
			return nil, fmt.Errorf("template.patch: files[%d] needs s3Key and guestPath", i)
		}
		// GuestPath is interpolated into the debugfs script (see debugfsReplaceScript),
		// so it MUST be a clean absolute path — no whitespace/control chars (a newline
		// smuggles extra debugfs commands that run as root here), no debugfs/shell
		// metacharacters, no `..`. The host does not trust the CP's own validation.
		if !guestPathRe.MatchString(f.GuestPath) || hasDotDot(f.GuestPath) {
			return nil, fmt.Errorf("template.patch: files[%d] guestPath %q is not a clean absolute path", i, f.GuestPath)
		}
	}

	// Work in a private temp dir: Materialize maintains a same-path etag cache
	// keyed to the SOURCE manifest, so we must NOT reassemble onto the source's
	// canonical rootfs path — that would corrupt the source cache. The new template
	// materializes fresh from CAS on first spawn (its chunks are in S3 post-upload).
	work, err := os.MkdirTemp("", "aec-patch-*")
	if err != nil {
		return nil, fmt.Errorf("template.patch: temp dir: %w", err)
	}
	defer os.RemoveAll(work)
	rootfs := filepath.Join(work, "rootfs.ext4")

	// 1. Reassemble the predecessor's rootfs from CAS (chunk-cache-fast when this
	//    host already carries the source chunks, else it downloads them once).
	if err := casMat.Materialize(chunkclass.With(ctx, chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CausePatch}), sourceTemplateID, sourceManifestS3Key, rootfs, sourceTotalSize); err != nil {
		return nil, fmt.Errorf("template.patch: materialize source rootfs (template=%s): %w", sourceTemplateID, err)
	}

	// 2. Replace each file inside the raw ext4 via debugfs (no mount).
	for i, f := range files {
		local := filepath.Join(work, fmt.Sprintf("patch-%d", i))
		if err := downloadAndGunzip(ctx, f.S3Key, local, sourceTotalSize); err != nil {
			return nil, fmt.Errorf("template.patch: stage files[%d] (%s): %w", i, f.S3Key, err)
		}
		// A 0-byte payload (e.g. an interrupted build) gzips/gunzips cleanly, and a
		// COLD template never execs before it's served — so guard non-empty here.
		size, err := assertStagedFileSize(local)
		if err != nil {
			return nil, fmt.Errorf("template.patch: files[%d] %s: %w", i, f.GuestPath, err)
		}
		mode := f.Mode
		if mode == 0 {
			mode = defaultPatchMode
		}
		if err := replaceFileInExt4(rootfs, f.GuestPath, local, mode); err != nil {
			return nil, fmt.Errorf("template.patch: %w", err)
		}
		// debugfs SCRIPT mode exits 0 even when an inner write fails (ENOSPC on a
		// near-full image), so confirm the file actually landed at its full size.
		if got, err := ext4FileSize(rootfs, f.GuestPath); err != nil {
			return nil, fmt.Errorf("template.patch: post-patch verify %s: %w", f.GuestPath, err)
		} else if got != size {
			return nil, fmt.Errorf("template.patch: post-patch size mismatch for %s: in-fs=%d staged=%d (debugfs write likely failed)", f.GuestPath, got, size)
		}
	}

	// 3. Repair the in-place inode rewrites. e2fsck's exit is a BITMASK: 0=clean,
	//    1/2=errors corrected (fine); 4=uncorrected, 8=operational, 16=usage all
	//    fail. There is NO downstream resize2fs integrity gate here, so e2fsck IS
	//    the check — anything past "corrected" must fail the patch.
	// A correction here is the repair this step exists to make, so the whole
	// outcome is deliberately dropped — see fsckExt4.
	if _, err := fsckExt4(rootfs); err != nil {
		return nil, fmt.Errorf("template.patch: %w", err)
	}

	// 4. Chunk-upload the modified rootfs as the NEW template. HEAD-before-PUT
	//    transfers only the changed chunks, not the whole rootfs.
	extra := maybeChunkUpload(ctx, newTemplateID, rootfs)
	if extra == nil {
		return nil, fmt.Errorf("template.patch: chunk-upload failed (S3 unset or upload error — see host-agent logs)")
	}
	return extra, nil
}

// guestPathRe is the strict allowlist for a patch target: an absolute path made of
// [A-Za-z0-9._-] segments only. It rejects whitespace (incl. newlines/tabs), control
// chars, and debugfs/shell metacharacters — the values guestPath is interpolated into
// debugfsReplaceScript, so anything looser is a root-level command-injection sink.
var guestPathRe = regexp.MustCompile(`^/[A-Za-z0-9._\-/]+$`)

// hasDotDot reports whether any path segment is the parent-traversal token "..".
func hasDotDot(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

// debugfsReplaceScript builds the debugfs command script that swaps a single file
// inside a raw ext4 image: drop the old inode, write the host file, then set the
// full i_mode (incl. the regular-file type bit). debugfs `write` lands a 0644
// file, so an executable must be restored to e.g. 0100755 or it can't exec.
func debugfsReplaceScript(guestPath, hostSrc string, mode uint32) string {
	return fmt.Sprintf("rm %s\nwrite %s %s\nsif %s mode 0%o\n", guestPath, hostSrc, guestPath, guestPath, mode)
}

// replaceFileInExt4 swaps a single file inside a raw ext4 image via debugfs (no
// mount; debugfs ships with e2fsprogs and operates on the raw image).
func replaceFileInExt4(ext4Path, guestPath, hostSrc string, mode uint32) error {
	t := guestFS(ext4Path, "debugfs", "-w", "-f", "-", ext4Path) // guestfs_jail.go
	t.Reads = []string{hostSrc}
	t.Stdin = []byte(debugfsReplaceScript(guestPath, hostSrc, mode))
	if out, err := t.combinedOutput(); err != nil {
		return fmt.Errorf("debugfs replace %s in %s: %w: %s", guestPath, ext4Path, err, out)
	}
	return nil
}

// assertStagedFileSize checks the staged payload is non-empty and returns its size
// for the post-patch verification. Guards against a 0-byte / truncated payload
// that would otherwise ship inside a `ready` template (a cold template never execs
// or reads the patched file before it's served, so nothing else would catch it).
// Content-type validation (e.g. ELF for a binary) is the caller's responsibility —
// this primitive is file-type agnostic.
func assertStagedFileSize(path string) (int64, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return 0, err
	}
	if fi.Size() == 0 {
		return 0, fmt.Errorf("staged file %s is empty — refusing to patch", path)
	}
	return fi.Size(), nil
}

// fsckExt4 runs e2fsck and interprets its BITMASK exit: 0=clean, 1/2=errors
// corrected (acceptable); anything else — 4=uncorrected, 8=operational, 16=usage,
// or -1=couldn't run — fails so a corrupt image never ships.
//
// It RETURNS whether anything was corrected, because the two callers mean
// opposite things by it:
//
//   - template.patch has just rewritten inodes in place with debugfs, so a
//     correction is the repair it asked for. Expected. Not worth a word.
//   - restore_from_backup is checking an image that came back from S3 and
//     should have been byte-identical to what was written. A correction there
//     means THE BACKUP WAS DAMAGED — the exact 2026-08-15 failure — and
//     collapsing it into "no error" throws away the only warning available
//     before the next restore of that image.
//
// Measured on a prod host (ams-3, e2fsck 1.47.0) before relying on this,
// because a check that fires on healthy input is worse than no check:
//
//	clean unmount .................................. exit 0
//	image copied while mounted and DIRTY ........... exit 0 ("recovering journal")
//	fsfreeze then copy ............................. exit 0
//	scribbled inode table (the incident's shape) ... exit 1, 200 corrections
//	image copied while the fs is ACTIVELY
//	  allocating and freeing ....................... exit 1, free-count fixups
//
// THE LAST ROW IS THE ONE THAT WAS MISSING, and it is the row production runs.
//
// The fsfreeze row also carried a false label: it read "fsfreeze then copy
// (WHAT PREP_SNAPSHOT DOES)". prep_snapshot does not fsfreeze — doPrepSnapshot
// (hosts/invm-agent) runs sync(2) then drop_caches, and `fsfreeze` appears
// nowhere else in this repo. That distinction is the whole bug: ext4_freeze
// commits the journal AND folds the free counters into the superblock, which is
// exactly why that row measured exit 0 and exactly the step production never
// performs. sync commits the journal and leaves the counters stale. So the row
// that was believed to model production modelled the one operation that would
// have made the gate safe.
// "Mounted and DIRTY" was measured on a quiescent filesystem: the capture is a
// coherent point in time, journal replay puts it right, exit 0 — reproduced.
// A capture taken while the guest is still ALLOCATING AND FREEING is different.
// ext4 keeps the superblock's free-block/free-inode summary lazily and does not
// journal it the way it journals metadata blocks, so an image caught mid-flight
// carries counters that no journal replay can reconcile; e2fsck recomputes them
// and exits 1. Nothing is wrong with the image — the counters are advisory and
// e2fsck has just corrected them — but the exit code is identical to the one
// real corruption produces.
//
// That is not hypothetical. #596 deliberately stopped pausing the guest for a
// backup, so EVERY backup is now taken from a live, actively-writing filesystem.
// On prod node-2-replacement over 7 days: 20 restores reported "DAMAGED", ZERO
// reported clean, and the only corrections in the whole window were 12 ×
// "Free blocks count wrong" and 12 × "Free inodes count wrong". A gate that
// fires on 100% of healthy input is not a gate.
//
// So the exit code alone cannot carry the verdict, and Structural is what the
// caller must judge on: the corrections that are NOT explained by a live
// capture. Reproduced both directions on a real ext4 image — a capture under
// write load yields only the counter lines (4/4 runs), while a scribbled inode
// yields "Deleted inode N has zero dtime", "Entry 'x' in /d has deleted/unused
// inode N", and bitmap differences ALONGSIDE those counters, and still exits 1.
// `-E no_optimize_extents` IS PART OF THE GATE, not a performance knob, and
// every caller gets it — see the comment on benignFsckFix's extent-tree
// alternative for the prod evidence. e2fsck's pass 1E offers to REBALANCE an
// extent tree that is structurally valid ("Inode N extent tree (at level 1)
// could be shorter.  Optimize? yes"); with -fy it answers yes, exits 1, and the
// line lands in a classifier that treats anything it does not recognise as
// structural damage. The optimization is offered only on sound extents, so it
// carries zero damage signal for ANY caller, and suppressing it at the source
// fixes all three call paths at once:
//
//   - the backup gate, which refused 475 commands / 1425 attempts on one
//     sandbox in 9.4h (prod node-1, 2026-08-29/30);
//   - the RESTORE gate, which has the identical false positive today and would
//     page 'restore-fsck-repaired' on a perfectly good restored image that
//     happens to carry this line;
//   - template.patch, where fsck is a post-debugfs repair step that loses
//     nothing at all by skipping an optional optimization.
//
// It does not weaken the gate. Genuinely damaged extent trees surface as
// DIFFERENT lines — "invalid extent", dangling directory entries, bitmap
// damage — and those stay structural and keep paging.
//
// VERSION FLOOR: -E no_optimize_extents needs e2fsprogs >= 1.43. An older
// e2fsck exits 16 (usage), which fsckExt4Command turns into a hard failure for
// every backup AND every restore on that host. The live fleet runs e2fsck
// 1.47.0, so this is safe today; it is the one thing to check before this
// binary is ever deployed onto an older base image.
func fsckExt4(ext4Path string) (fsckOutcome, error) {
	return fsckExt4Command(ext4Path, "e2fsck", "-fy", "-E", "no_optimize_extents", ext4Path)
}

// fsckExt4Idle gives recurring backup validation the lowest CPU and I/O
// priority. Restore uses fsckExt4 directly because a user is waiting; a backup
// is hourly maintenance and must yield to foreground VM work.
func fsckExt4Idle(ext4Path string) (fsckOutcome, error) {
	return fsckExt4CommandWithin(ext4Path, backupFsckTimeout, "nice", "-n", "19", "ionice", "-c", "3", "e2fsck", "-fy", "-E", "no_optimize_extents", ext4Path)
}

// backupFsckTimeout bounds each e2fsck pass of the backup integrity gate. The
// pass parses a clone of the guest's own rootfs while holding the host's
// background reflink slot and backupPauseGate, so an image that kept e2fsck
// busy (crafted to, or just vast) held every other backup on the host for as
// long as it ran. A pass killed at the bound fails that sandbox's backup only,
// with errFsckTimedOut: not a verdict on the image.
var backupFsckTimeout = 30 * time.Minute

// errFsckTimedOut is an e2fsck run killed at its timeout.
var errFsckTimedOut = errors.New("e2fsck timed out")

// fsckExt4Command runs the check in the guestfs jail (guestfs_jail.go): the
// image is the guest's, and so is every byte e2fsck parses. The jail hands back
// e2fsck's own exit status, so the bitmask below reads exactly as before.
func fsckExt4Command(ext4Path, program string, args ...string) (fsckOutcome, error) {
	return fsckExt4CommandWithin(ext4Path, 0, program, args...)
}

// fsckExt4CommandWithin is fsckExt4Command with a timeout (0: none).
func fsckExt4CommandWithin(ext4Path string, timeout time.Duration, program string, args ...string) (fsckOutcome, error) {
	t := guestFS(ext4Path, append([]string{program}, args...)...)
	// structuralFsckLine deliberately matches e2fsck's stable English
	// diagnostics; do not let an operator locale turn a structural repair into
	// an unclassified/benign-looking line.
	t.Env = []string{"LC_ALL=C"}
	t.Timeout = timeout
	// Every line is classified as it streams past, so the verdict reads the
	// FULL output even though combinedOutput returns only its two ends.
	var structural []string
	t.Lines = func(line []byte, cut bool) {
		if len(structural) < fsckStructuralMax {
			if f, ok := structuralFsckLine(string(line), cut); ok {
				structural = append(structural, f)
			}
		}
	}
	start := time.Now()
	out, cerr := t.combinedOutput()
	code := 0
	if cerr != nil {
		var ee *exec.ExitError
		if !errors.As(cerr, &ee) {
			return fsckOutcome{}, fmt.Errorf("e2fsck failed to run on %s: %w", ext4Path, cerr)
		}
		code = ee.ExitCode()
		// Killed by its timeout (a signal death, at or past it): the check did
		// not finish, which says nothing about the image either way.
		if timeout > 0 && code < 0 && time.Since(start) >= timeout {
			return fsckOutcome{}, fmt.Errorf("%w after %s on %s: %s", errFsckTimedOut, timeout, ext4Path, truncateBytes(out, 400))
		}
	}
	if code < 0 || code > 2 {
		return fsckOutcome{}, fmt.Errorf("e2fsck exit=%d (uncorrected corruption / operational error) on %s: %s", code, ext4Path, truncateBytes(out, 400))
	}
	o := fsckOutcome{Repaired: code != 0, Output: truncateBytes(out, 400)}
	if o.Repaired {
		// Classified against the FULL output (t.Lines above), never the
		// truncated copy: the bound exists so an alert cannot carry a whole fsck
		// log, and classifying the truncated text would let a structural finding
		// past simply by being the 401st byte.
		o.Structural = structural
	}
	return o, nil
}

// repairBackupRootfs makes the immutable artifact safe before it is packaged.
// It holds one BACKGROUND disk slot while e2fsck walks the offline clone, so an
// hourly integrity pass cannot run alongside an unbounded number of foreground
// clones. The caller additionally holds backupPauseGate, serialising backups
// with each other but never their tar/S3 work.
func repairBackupRootfs(ext4Path string) (fsckOutcome, error) {
	// Background class, so it takes the background deadline. It used to wait
	// reflinkMaxWait — a foreground number — behind a bgCap of 1 shared with
	// staging clones measured at p90 125 s and observed at 490 s.
	if !reflinkGate.acquireWithin(true, reflinkBgMaxWait) {
		inUse, bgInUse, fgWaiting := reflinkGate.stats()
		return fsckOutcome{}, reflinkBusyErr("backup rootfs integrity check", reflinkBgMaxWait, inUse, bgInUse, fgWaiting)
	}
	defer reflinkGate.release(true)
	return repairBackupRootfsWith(ext4Path, fsckExt4Idle)
}

// repairBackupRootfsWith isolates the backup admission decision from the
// subprocess runner. Tests exercise the actual sequence: structural damage is
// rejected before packaging, while benign live-capture counter repair must be
// followed by a clean second pass.
func repairBackupRootfsWith(ext4Path string, run func(string) (fsckOutcome, error)) (fsckOutcome, error) {
	first, err := run(ext4Path)
	if err != nil || !first.Repaired {
		return first, err
	}
	if len(first.Structural) > 0 {
		return first, fmt.Errorf("refusing to upload %s: e2fsck corrected structural damage: %s", ext4Path, strings.Join(first.Structural, " ~ "))
	}
	second, err := run(ext4Path)
	if err != nil {
		return first, err
	}
	if second.Repaired {
		return first, fmt.Errorf("e2fsck still repaired %s after the first repair: %s", ext4Path, second.Output)
	}
	return first, nil
}

// unfrozenCaptureRefusalPrefix marks an integrity-gate refusal of a capture
// that was NOT quiesced (the guest agent predates fs_freeze, or the clone
// outran the freeze window). The prefix is the wire contract three readers
// share: the host's own page gate (isSelfHealingCaptureRefusal), the control
// plane's host_event severity (api/hosts.ts), and the failed_commands alert
// query (scripts/alert-cron.ts). Reworded, all three regress at once — so
// don't.
const unfrozenCaptureRefusalPrefix = "backup rootfs integrity gate (unfrozen capture, retrying): "

// frozenCaptureRefusalPrefix marks the OPPOSITE verdict: the filesystem was
// quiesced across the clone and e2fsck still found corrections a live capture
// cannot explain, so the corrections are real damage and the refusal pages.
//
// Extracted from the format site in the sandbox.backup handler byte-for-byte —
// the wire text is unchanged, which is what lets the page-dedupe in
// capture_page_dedupe.go recognise this class without inventing a new one.
//
// Unlike its unfrozen sibling this prefix has NO reader outside this binary,
// verified rather than assumed: buildRetry.ts matches only the unfrozen prefix,
// and alert-cron.ts excludes on a recorded event kind, not on the message text.
// The documented three-reader wire contract belongs to the UNFROZEN prefix
// above; this one is host-local, and the constant exists so it stays that way
// by construction instead of by two string literals happening to agree.
const frozenCaptureRefusalPrefix = "backup rootfs integrity gate (FROZEN capture — this is real): "

// isSelfHealingCaptureRefusal reports whether this failed command is an
// integrity-gate refusal of an UNFROZEN capture — a torn instant of a moving
// filesystem whose next attempt re-rolls the dice. On 2026-08-21/22 every such
// refusal (zero-dtime, unattached-inode, multiply-claimed shapes alike) was
// followed by a clean upload within ~2 minutes, while each one paged. The
// refusal itself stays: it is what keeps a possibly-torn image out of S3. What
// changes is who hears about it — a retry, not an operator. If refusals stop
// healing, the backup_stale alert pages within its window, so a box that can
// never produce a clean capture still surfaces; and a FROZEN capture tripping
// the gate never matches this prefix, so real damage still pages immediately.
func isSelfHealingCaptureRefusal(op, errMsg string) bool {
	return op == "sandbox.backup" && strings.HasPrefix(errMsg, unfrozenCaptureRefusalPrefix)
}

// fsckOutcome is what the restore gate has to know about an e2fsck run. The exit
// code answers "was anything corrected"; only Structural answers "is this image
// actually damaged", and those are not the same question on a filesystem that
// was captured while running.
type fsckOutcome struct {
	Repaired   bool     // e2fsck exited 1 or 2 — something was corrected
	Structural []string // corrections a live capture does NOT explain; empty means benign
	Output     string   // bounded, for alert payloads and errorMessage
}

// benignFsckFix matches the corrections a crash-consistent capture of a BUSY
// filesystem legitimately produces. These are summary counters that ext4
// maintains lazily; e2fsck recomputes them from the bitmaps it just verified,
// which is bookkeeping, not repair of damage.
//
// Deliberately narrow, and an ALLOWLIST rather than a denylist of known-bad
// strings: an unrecognised correction is treated as structural and still pages.
// A denylist would silently swallow the next corruption signature nobody has
// seen yet, which is the failure mode this whole gate exists to prevent.
var benignFsckFix = regexp.MustCompile(`^(` +
	`Free blocks count wrong( for group #\d+)?\b` +
	`|Free inodes count wrong( for group #\d+)?\b` +
	`|Directories count wrong( for group #\d+)?\b` +
	`|Padding at end of (inode|block) bitmap is not set\b` +
	// An inode unlinked while still open at capture time is on the orphan list;
	// replay processes that list and e2fsck reports the cleanup. It is the other
	// artefact of capturing a running filesystem, and it says nothing about the
	// image's soundness.
	`|(Clearing|Truncating) orphaned inode \d+` +
	// The SAME unlink-while-open cleanup, as it appears when the capture caught
	// the orphan mid-processing: the inode is already deleted (links 0) but its
	// final wipe had not committed, so pass 1 finishes the job instead of the
	// orphan-list replay. PROD 2026-08-21, sbx_01KYCGYMSX… (a guest whose invm-
	// agent predates fs_freeze, so every capture is unfrozen): six such inodes,
	// byte-identical across clones taken minutes apart, on a perfectly healthy
	// box — refused every ~15s in an endless reconciler->retry alert storm. A
	// SCRIBBLED inode (2026-08-15) still refuses: it also leaves a directory
	// entry pointing at the dead inode, and that line stays structural.
	`|Deleted inode \d+ has zero dtime\.` +
	// The CREATE-side twin of the zero-dtime artifact. PROD 2026-08-21 22:20
	// UTC, two boxes minutes apart: an unfrozen capture caught files mid-
	// creation — inode allocated and written, its directory entry not yet
	// committed. e2fsck reconnects the inode to /lost+found and trues up the
	// link count; a crash at that instant leaves the identical image, so this
	// is crash-consistency, not damage. Both boxes' RETRY clones (a different
	// instant) passed clean and uploaded — the definition of an instant
	// artifact. A dangling dirent (\"has deleted/unused inode\") is the
	// opposite shape — a name pointing at nothing, which no consistent
	// instant produces — and stays structural, which is what still catches
	// the 2026-08-15 scribbled image.
	`|Unattached (zero-length )?inode \d+\b` +
	`|Inode \d+ ref count is \d+, should be \d+\.` +
	// Bitmap slack in EITHER direction, anchored to the line end. '-' entries
	// are the delete-side slack (freed inodes/blocks not yet committed); '+'
	// entries are the create-side slack (allocated inodes/blocks whose bitmap
	// update had not committed — observed 2026-08-21 22:20 as exactly the
	// unattached inodes' own numbers). Both are what an uncommitted allocator
	// transaction looks like; anything on a bitmap line that is NOT a clean
	// signed entry stays structural.
	`|(Block|Inode) bitmap differences:(\s+[+-](\d+|\(\d+--\d+\)))+$` +
	// NOT A CORRECTION AT ALL — an OPTIMIZATION. e2fsck's pass 1E offers to
	// rebalance an extent tree that is already structurally valid, so the line
	// says the tree could be represented in fewer blocks, not that anything is
	// wrong with it. PROD node-1 2026-08-29/30, sandbox
	// sbx_01M12R2XWZNZSJHTTF09Y279D1: 475 failed backup commands / 1425
	// attempts in 9.4h and 1428 Better Stack pages — 100% of that host's alert
	// volume for the window — every single one carrying the same line:
	//
	//   Inode 1247352 extent tree (at level 1) could be shorter.  Optimize? yes
	//
	// And it could NEVER self-heal, which is what separates it from every other
	// entry here. e2fsck runs against a throwaway reflink clone, so the
	// optimization is discarded with the clone; the live rootfs is untouched and
	// reproduces the identical line on the next backup, and the one after that,
	// for ever. The retry that rescues an unfrozen torn capture has nothing to
	// re-roll.
	//
	// -E no_optimize_extents (see fsckExt4) now stops the line being emitted at
	// all, which is the primary fix. This alternative stays anyway: it documents
	// the class with the prod line as its evidence, and it keeps the gate
	// correct if the flag is ever dropped in a refactor or the tool stops
	// honouring it. With the flag on, this never matches. Without it, the first
	// pass optimizes the throwaway clone, Structural comes back empty, and
	// repairBackupRootfsWith's second pass verifies clean.
	//
	// Prefix match is enough: benignFsckFix is `^(`-anchored and the `-y`
	// answer echo ("  Optimize? yes") trails on the same line. Both wordings in
	// the class are covered — 1.47 emits "shorter", older builds "narrower".
	`|Inode \d+ extent tree \(at level \d+\) could be (shorter|narrower)\.` +
	// A superblock timestamp ahead of the host's clock: the guest wrote it (the
	// freeze before a frozen capture, or a mount) with a clock ahead of the
	// host's when e2fsck reads it. It is a clock reading, not a block of the
	// filesystem, and says nothing about the image. Dev 2026-12-06, host
	// 51.159.221.6: two boxes had every hourly frozen backup refused on
	//
	//   Superblock last write time is in the future.
	//   	(by less than a day, probably due to the hardware clock being incorrectly set)
	//
	// and, like the extent optimization above, it could never heal: the fix lands
	// on the throwaway clone and the next freeze writes the same skew again. Both
	// e2fsck wordings are covered, the one under a day (statement plus the note
	// line) and the one beyond it (the times in brackets, split over two lines).
	`|Superblock last (mount|write) time is in the future\.` +
	`|\(by less than a day, probably due to the hardware clock being incorrectly set\)` +
	`|Superblock last (mount|write) time \([^)]*,$` +
	`|now = [^)]*\) is in the future\.` +
	`)`)

// fsckNoiseLine matches e2fsck's own scaffolding — banners, pass headers, the
// answer echo, and the final summary. Not findings, so not evidence either way.
var fsckNoiseLine = regexp.MustCompile(`^(` +
	`e2fsck \d|Pass \d|Fix\? |Clear\? |Connect to /lost\+found\? |Yes\b|yes\b|\s*$` +
	`|.*: \*+ FILE SYSTEM WAS MODIFIED \*+` +
	`|.*: \d+/\d+ files \(|.*: recovering journal` +
	`|.*: clean, \d+/\d+ files` +
	`)`)

// structuralFsckFindings returns the correction lines that a live capture does
// not account for. Empty means every correction was summary-counter bookkeeping
// or unlink-while-open cleanup.
//
// The 2026-08-15 incident shows up here and must keep showing up here: a
// scribbled inode table produces "Entry 'f5' in /dir1 has deleted/unused inode
// N" — a directory entry pointing at a dead inode, which no live capture
// explains — and that line is what keeps the case structural now that the
// zero-dtime and '-'-only bitmap lines (which a live capture DOES explain,
// prod 2026-08-21) are benign.
func structuralFsckFindings(full string) []string {
	var found []string
	for _, line := range strings.Split(full, "\n") {
		if f, ok := structuralFsckLine(line, false); ok {
			found = append(found, f)
			if len(found) >= fsckStructuralMax {
				break
			}
		}
	}
	return found
}

// fsckStructuralMax is how many findings are kept: enough to identify the
// failure; the host journal keeps the rest.
const fsckStructuralMax = 20

// structuralFsckLine judges one line of e2fsck output, returning the finding
// when it is one. A line cut at guestFSLineMax is one: the allowlist judges
// whole lines, and no correction a live capture explains is that long.
func structuralFsckLine(line string, cut bool) (string, bool) {
	if cut {
		return fmt.Sprintf("%s (a line of more than %d bytes)", truncateBytes([]byte(strings.TrimSpace(line)), 200), guestFSLineMax), true
	}
	l := strings.TrimSpace(line)
	if l == "" || fsckNoiseLine.MatchString(l) || benignFsckFix.MatchString(l) {
		return "", false
	}
	return l, true
}

var debugfsSizeRe = regexp.MustCompile(`Size:\s+(\d+)`)

// ext4FileSize returns a file's size inside a raw ext4 image via `debugfs stat` —
// used to confirm the patch wrote the FULL file (debugfs script mode hides an
// inner write failure behind a 0 exit code).
func ext4FileSize(ext4Path, guestPath string) (int64, error) {
	return ext4FileSizeWithin(ext4Path, guestPath, 0)
}

// ext4FileSizeWithin is ext4FileSize with a timeout (0: none).
func ext4FileSizeWithin(ext4Path, guestPath string, timeout time.Duration) (int64, error) {
	t := guestFS(ext4Path, "debugfs", "-R", "stat "+guestPath, ext4Path).readOnly()
	t.Timeout = timeout
	out, err := t.combinedOutput()
	if err != nil {
		return 0, fmt.Errorf("debugfs stat %s: %w: %s", guestPath, err, truncateBytes(out, 200))
	}
	m := debugfsSizeRe.FindSubmatch(out)
	if m == nil {
		return 0, fmt.Errorf("debugfs stat %s: no Size field in output", guestPath)
	}
	return strconv.ParseInt(string(m[1]), 10, 64)
}

func truncateBytes(b []byte, n int) string {
	if len(b) > n {
		return string(b[:n]) + "…"
	}
	return string(b)
}

// downloadAndGunzip fetches a gzip-compressed S3 object and writes the
// decompressed bytes to destPath. Patched files are shipped as .gz to keep the
// upload small over the cross-cloud link.
func downloadAndGunzip(ctx context.Context, s3Key, destPath string, limit int64) error {
	gzPath := destPath + ".gz"
	if _, err := s3Client.Download(ctx, s3Key, gzPath); err != nil {
		return fmt.Errorf("download %s: %w", s3Key, err)
	}
	defer os.Remove(gzPath)

	gzf, err := os.Open(gzPath)
	if err != nil {
		return err
	}
	defer gzf.Close()

	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	defer out.Close()
	// No patched file can be larger than the rootfs it is written into
	// (decompresscap.go); limit 0 (size unknown) leaves it unbounded as before.
	return gunzipCapped(out, gzf, limit, s3Key)
}
