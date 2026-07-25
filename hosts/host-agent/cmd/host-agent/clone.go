package main

// Centralized reflink-aware copy primitive + explicit template-use timestamps.
//
// cloneRootfsFile is the ONE place the host-agent copies a rootfs (per-VM overlay,
// snapshot disk, template rootfs, backup staging, cross-host transfer). Every one
// of the historical `cp --reflink=auto` sites now routes through here, so there is
// a single choke point for: the copy mechanic, cross-device (EXDEV) diagnosis, a
// rate-limited degradation warning, dst cleanup on failure, and the `.last-used`
// template-use timestamp bookkeeping the reaper depends on.
//
// COMPAT MODE ONLY (this PR): the mechanic is exactly today's `cp --reflink=auto`
// (+ `-a` when attributes must be preserved). --reflink=always (which turns a
// non-reflink fs into a hard EXDEV failure) is DEFERRED to the enforcement PR. So
// on a reflink fs a clone is an O(1) CoW share, and on a non-reflink fs `cp`
// silently full-copies — byte-identical behavior to before this refactor.

import (
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// lastUsedName is the explicit template-use timestamp sidecar (RFC3339). It lives
// inside a template / snapshot-template dir, sibling to the rootfs, and is the
// authoritative "last used" signal the reaper reads (atime is unreliable under a
// noatime mount — see resolveLastTouched). Excluded from CAS by construction: CAS
// addresses a single rootfs FILE (cas.ChunkAndUpload of the rootfs path), never a
// directory walk that could sweep in a sibling sidecar.
const lastUsedName = ".last-used"

// cloneOpts tunes cloneRootfsFile.
type cloneOpts struct {
	preserveAttrs bool   // add `-a` (archive: recursive + preserve owner/mode/timestamps)
	kind          string // short tag for logs + degradation-warning rate-limiting
}

// crossDeviceError marks a clone that failed because source and destination sit on
// different filesystems (EXDEV) — a reflink cannot span devices. Operator-actionable.
// In COMPAT mode `cp --reflink=auto` degrades to a full copy rather than emitting
// EXDEV, so this is dormant today; it becomes live under --reflink=always (a later
// PR) and the two caller-supplied-destination sites already surface it distinctly.
type crossDeviceError struct {
	src, dst, kind string
}

func (e *crossDeviceError) Error() string {
	return fmt.Sprintf("clone %s: cross-device link (EXDEV) copying %s -> %s: source and destination are on different filesystems, so a reflink is impossible — place the destination on the SAME filesystem as %s",
		e.kind, e.src, e.dst, filepath.Dir(e.src))
}

// cloneRootfsFile copies src to dst with reflink-when-possible semantics (COMPAT
// mode: `cp --reflink=auto`, plus `-a` when opts.preserveAttrs). On failure it
// removes a single partial-file dst it created (never a caller-owned directory) and
// returns a classified error — a *crossDeviceError for EXDEV, otherwise a wrapped
// cp error carrying cp's output. On success it records the `.last-used` template-use
// timestamp for any template/snapshot-template touched (see the sidecar hooks).
func cloneRootfsFile(src, dst string, opts cloneOpts) error {
	// P5 pre-touch: mark a template being READ (or a template dir being written)
	// as used BEFORE the copy, so the reaper's check→evict window can't delete a
	// template mid-reflink (TOCTOU). No-op for non-template paths.
	touchLastUsedFor(src)
	touchLastUsedFor(dst)

	args := []string{"--reflink=auto"}
	if opts.preserveAttrs {
		args = append(args, "-a")
	}
	args = append(args, src, dst)
	out, err := exec.Command("cp", args...).CombinedOutput()
	if err != nil {
		// Remove a single-file dst this clone may have partially created. Only a
		// regular file — never a directory: a preserveAttrs copy-INTO-dir target is
		// caller-owned and that site cleans its own copied subdir.
		if fi, statErr := os.Lstat(dst); statErr == nil && fi.Mode().IsRegular() {
			_ = os.Remove(dst)
		}
		return classifyCloneError(src, dst, opts, err, out)
	}
	// P5 post-success: post-touch closes the far side of the TOCTOU for a template
	// we read, AND stamps a template/snapshot-template dst we just (re)materialized.
	touchLastUsedFor(src)
	touchLastUsedFor(dst)
	return nil
}

// classifyCloneError turns a failed cp into a typed error: a *crossDeviceError for
// EXDEV (with a rate-limited degradation warning), else a wrapped cp error.
func classifyCloneError(src, dst string, opts cloneOpts, err error, out []byte) error {
	if isCrossDevice(err, out) {
		maybeWarnCloneDegraded(opts.kind, "cross-device (EXDEV) — a reflink cannot span filesystems")
		return &crossDeviceError{src: src, dst: dst, kind: cloneKind(opts)}
	}
	return fmt.Errorf("clone %s (cp --reflink=auto%s): %w: %s", cloneKind(opts), preserveTag(opts), err, strings.TrimSpace(string(out)))
}

func cloneKind(opts cloneOpts) string {
	if opts.kind == "" {
		return "rootfs"
	}
	return opts.kind
}

func preserveTag(opts cloneOpts) string {
	if opts.preserveAttrs {
		return " -a"
	}
	return ""
}

// isCrossDevice reports whether a cp failure is an EXDEV cross-device condition,
// via either a wrapped EXDEV errno or cp's own "cross-device" stderr text.
func isCrossDevice(err error, out []byte) bool {
	var errno syscall.Errno
	if errors.As(err, &errno) && errno == syscall.EXDEV {
		return true
	}
	low := strings.ToLower(string(out))
	return strings.Contains(low, "cross-device") || strings.Contains(low, "cross device")
}

// clone-degradation warning rate-limit: once per kind per ~10 minutes, so a busy
// host hitting the same degradation on every clone doesn't flood the journal.
var (
	cloneWarnMu   sync.Mutex
	cloneWarnLast = map[string]time.Time{}
)

const cloneWarnInterval = 10 * time.Minute

func maybeWarnCloneDegraded(kind, reason string) {
	if kind == "" {
		kind = "rootfs"
	}
	cloneWarnMu.Lock()
	now := time.Now()
	if last, ok := cloneWarnLast[kind]; ok && now.Sub(last) < cloneWarnInterval {
		cloneWarnMu.Unlock()
		return
	}
	cloneWarnLast[kind] = now
	cloneWarnMu.Unlock()
	// Fixed-shape (size-normalized) message: no unbounded paths, so log volume is
	// bounded even under a storm of degraded clones.
	log.Printf("[host-agent] clone-degraded kind=%s: %s (rate-limited to once/%s)", kind, reason, cloneWarnInterval)
}

// ─────────────────── .last-used template-use timestamps (P5) ───────────────────

// templateSidecarPath returns the `.last-used` path for `p` (a rootfs file path),
// and true, IFF p lives strictly inside dataRoot/templates or
// dataRoot/snapshot-templates. The containment test is filepath.Rel-based (NOT raw
// HasPrefix) so a sibling like ".../templates-scratch/x" can never be mistaken for
// ".../templates/x". The sidecar is a sibling of the rootfs file (dir/.last-used).
func templateSidecarPath(p string) (string, bool) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", false
	}
	for _, root := range []string{
		filepath.Join(dataRoot, "templates"),
		filepath.Join(dataRoot, "snapshot-templates"),
	} {
		rootAbs, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(rootAbs, abs)
		if err != nil {
			continue
		}
		// Must be strictly inside root: not root itself ("."), not an escape ("..").
		if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			continue
		}
		return filepath.Join(filepath.Dir(abs), lastUsedName), true
	}
	return "", false
}

// touchLastUsedFor writes `.last-used`=now (RFC3339) for the template/snapshot-
// template dir that owns `p`. No-op (and no error surfaced) for any path outside
// those two trees — the unit-tested "outside template dirs" guarantee. Best-effort:
// a failure to stamp must never fail a clone.
func touchLastUsedFor(p string) {
	sc, ok := templateSidecarPath(p)
	if !ok {
		return
	}
	_ = os.WriteFile(sc, []byte(time.Now().UTC().Format(time.RFC3339)), 0644)
}

// readLastUsed returns the timestamp recorded in dir/.last-used, and true if it is
// present and parseable. Missing/unreadable/garbage => (zero,false) => the caller
// treats it as UNKNOWN.
func readLastUsed(dir string) (time.Time, bool) {
	b, err := os.ReadFile(filepath.Join(dir, lastUsedName))
	if err != nil {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(string(b)))
	if err != nil {
		return time.Time{}, false
	}
	return t, true
}

// removeLastUsed deletes a template dir's `.last-used`. Called ONLY after the
// dir's rootfs was successfully removed (an orphan sidecar is otherwise tolerated
// — the reaper's max() semantics and its rootfs-existence guard make one harmless).
func removeLastUsed(dir string) {
	_ = os.Remove(filepath.Join(dir, lastUsedName))
}

// resolveLastTouched folds the explicit `.last-used` sidecar into a template dir's
// stat-derived last-touch.
//
//	present+parseable => max(sidecar, statTouch) — the sidecar wins whenever newer,
//	                     which is the fix for a hot template whose atime is frozen at
//	                     creation time under a noatime mount (the old atime branch
//	                     was the live one — see the reaper comments).
//	missing/unreadable => statTouch (today's atime/mtime behavior), NEVER epoch — an
//	                     epoch/never-used verdict would mass-evict every sidecar-less
//	                     template on the first post-deploy sweep.
func resolveLastTouched(dir string, statTouch time.Time) time.Time {
	if ts, ok := readLastUsed(dir); ok && ts.After(statTouch) {
		return ts
	}
	return statTouch
}

// grandfatherLastUsed is a startup one-shot: it writes `.last-used`=now for every
// existing templates/<name>/rootfs.ext4 and snapshot-templates/<name>/ that lacks
// one, so the switch to explicit timestamps can NEVER mass-evict on the first
// post-deploy reaper sweep. Absence-guarded + idempotent: a dir that already has a
// `.last-used` is left untouched (a real last-used is never reset to now).
func grandfatherLastUsed() {
	now := []byte(time.Now().UTC().Format(time.RFC3339))

	tplRoot := filepath.Join(dataRoot, "templates")
	if entries, err := os.ReadDir(tplRoot); err == nil {
		for _, e := range entries {
			if !e.IsDir() || e.Name() == "_kernel" || strings.HasPrefix(e.Name(), reflinkchkPrefix) {
				continue
			}
			dir := filepath.Join(tplRoot, e.Name())
			if _, err := os.Stat(filepath.Join(dir, "rootfs.ext4")); err != nil {
				continue // only stamp template dirs that actually hold a rootfs
			}
			writeLastUsedIfAbsent(dir, now)
		}
	}

	snapRoot := filepath.Join(dataRoot, "snapshot-templates")
	if entries, err := os.ReadDir(snapRoot); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), reflinkchkPrefix) {
				continue
			}
			writeLastUsedIfAbsent(filepath.Join(snapRoot, e.Name()), now)
		}
	}
}

func writeLastUsedIfAbsent(dir string, now []byte) {
	p := filepath.Join(dir, lastUsedName)
	if _, err := os.Stat(p); err == nil {
		return // already present — never reset a real last-used to now
	}
	_ = os.WriteFile(p, now, 0644)
}
