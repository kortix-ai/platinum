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
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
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
	if err := casMat.Materialize(ctx, sourceTemplateID, sourceManifestS3Key, rootfs, sourceTotalSize); err != nil {
		return nil, fmt.Errorf("template.patch: materialize source rootfs (template=%s): %w", sourceTemplateID, err)
	}

	// 2. Replace each file inside the raw ext4 via debugfs (no mount).
	for i, f := range files {
		local := filepath.Join(work, fmt.Sprintf("patch-%d", i))
		if err := downloadAndGunzip(ctx, f.S3Key, local); err != nil {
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
	// A correction here is the repair this step exists to make, so the
	// "repaired" return is deliberately dropped — see fsckExt4.
	if _, _, err := fsckExt4(rootfs); err != nil {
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
	cmd := exec.Command("debugfs", "-w", "-f", "-", ext4Path)
	cmd.Stdin = strings.NewReader(debugfsReplaceScript(guestPath, hostSrc, mode))
	if out, err := cmd.CombinedOutput(); err != nil {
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
//	fsfreeze then copy (what prep_snapshot does) ... exit 0
//	scribbled inode table (the incident's shape) ... exit 1, 200 corrections
//
// Journal replay — the one benign path that could have made this routine —
// exits 0. So exit 1/2 on a restored image is never normal.
// THE EXIT CODE ALONE IS NOT EVIDENCE OF DAMAGE. That was my mistake and it
// paged prod dozens of times within an hour of shipping.
//
// PROD 2026-08-17 17:25: restore-fsck-repaired fired on restore after restore,
// and the e2fsck output it carried was, in full:
//
//	Pass 1: Checking inodes, blocks, and sizes
//	Pass 2: Checking directory structure
//	Pass 3: Checking directory connectivity
//	Pass 4: Checking reference counts
//	Pass 5: Checking group summary information
//	<label>: 566/262144 files (0.0% non-contiguous), 24246/1048576 blocks
//
// Five clean passes and a summary. Not one "Fix", not one inode, nothing
// corrected — and a non-zero exit anyway.
//
// The premise I shipped on ("journal replay exits 0, so 1/2 is never routine")
// was measured on a 128 MB loop-mounted image with one file. It did not survive
// contact with a real 21 GB rootfs restored from a tar of a live filesystem.
// Measuring the mechanism is not the same as measuring the workload.
//
// So the claim now rests on what e2fsck actually SAID it did. Corrections
// always print — that is the entire purpose of -y, which answers "Fix? yes" in
// the output. A non-zero exit with no correction line is reported as a log
// line and nothing more.
// A CLEAN e2fsck RUN HAS A KNOWN SHAPE, and anything outside it is a change.
//
// The first attempt at this was an allowlist of correction markers, and one of
// them ("reference count") matched the entirely benign heading "Pass 4:
// Checking reference counts". An allowlist of things-that-mean-damage has to be
// complete to be safe AND precise to be quiet, and it was neither.
//
// So the test is inverted: strip the lines a clean run always prints, and treat
// whatever is left as a correction. That fails toward REPORTING — an e2fsck
// line nobody anticipated is surfaced rather than swallowed — which is the
// right direction for a data-integrity signal, while still being silent on the
// exact output prod produces dozens of times an hour.
var fsckBenignLine = regexp.MustCompile(`^(` +
	`e2fsck \d+\.\d+.*` + // version banner
	`|Pass \d+: .*` + // the five pass headings
	`|.*: recovering journal` + // journal replay: expected on any live-fs image
	`|.*: clean, \d+/\d+ files, \d+/\d+ blocks` + // already-clean short form
	`|.*: \d+/\d+ files \([0-9.]+% non-contiguous\), \d+/\d+ blocks` + // summary
	`)\s*$`)

// fsckCorrected reports whether e2fsck's output shows it CHANGED something.
func fsckCorrected(out string) bool {
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		if !fsckBenignLine.MatchString(strings.TrimRight(line, "\r")) {
			return true
		}
	}
	return false
}

func fsckExt4(ext4Path string) (repaired bool, output string, err error) {
	cmd := exec.Command("e2fsck", "-fy", ext4Path)
	out, cerr := cmd.CombinedOutput()
	if cmd.ProcessState == nil {
		return false, "", fmt.Errorf("e2fsck failed to run on %s: %w", ext4Path, cerr)
	}
	code := cmd.ProcessState.ExitCode()
	if code < 0 || code > 2 {
		return false, "", fmt.Errorf("e2fsck exit=%d (uncorrected corruption / operational error) on %s: %s", code, ext4Path, truncateBytes(out, 400))
	}
	// The exit code is kept in the returned text because without it the alert
	// could not be diagnosed at all — the first version omitted it and left me
	// unable to tell 1 from 2 from the page.
	detail := fmt.Sprintf("exit=%d %s", code, truncateBytes(out, 400))
	if code == 0 {
		return false, detail, nil
	}
	return fsckCorrected(string(out)), detail, nil
}

var debugfsSizeRe = regexp.MustCompile(`Size:\s+(\d+)`)

// ext4FileSize returns a file's size inside a raw ext4 image via `debugfs stat` —
// used to confirm the patch wrote the FULL file (debugfs script mode hides an
// inner write failure behind a 0 exit code).
func ext4FileSize(ext4Path, guestPath string) (int64, error) {
	out, err := exec.Command("debugfs", "-R", "stat "+guestPath, ext4Path).CombinedOutput()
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
func downloadAndGunzip(ctx context.Context, s3Key, destPath string) error {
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
	zr, err := gzip.NewReader(gzf)
	if err != nil {
		return fmt.Errorf("gunzip %s: %w", s3Key, err)
	}
	defer zr.Close()

	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, zr); err != nil {
		return fmt.Errorf("decompress %s: %w", s3Key, err)
	}
	return nil
}
