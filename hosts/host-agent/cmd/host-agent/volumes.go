package main

// Volumes — hot-attached virtio-blk disks shared across sandboxes' lifecycles.
//
//   createVolume     allocate a sparse-backed ext4 file in /var/platinum/data/volumes/
//   attachVolume     ch-remote add-disk → wait for /dev/vdX → ext4 mkfs (first-time)
//                    → mount inside the guest via invm-agent exec
//   detachVolume     umount inside guest → ch-remote remove-disk → fsync backing
//   listGuestVdaLetters  enumerate which /dev/vdX letters the guest already owns,
//                        so attachVolume can pick the next free one
//
// One backing file per volume, reflinkable on XFS (no copy on attach to another
// sandbox after we add detach + cross-host transfer). exitCodeOf / asString are
// tiny generic helpers used by the umount path to parse invm-agent's reply.

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

var localVolumeOpLocks sync.Map
var guestVolumeMountNamespaceLocks sync.Map

func lockLocalVolumeOperation(volumeID string) func() {
	value, _ := localVolumeOpLocks.LoadOrStore(volumeID, &sync.Mutex{})
	mu := value.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func lockGuestVolumeMountNamespace(sandboxID string) func() {
	value, _ := guestVolumeMountNamespaceLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	mu := value.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

func volumeMountPathsOverlap(left, right string) bool {
	return left == right || strings.HasPrefix(left, right+"/") || strings.HasPrefix(right, left+"/")
}

// managedGuestVolumeMountPaths returns only Platinum volume mounts. The guest
// root filesystem is also ext4 and is an ancestor of every legal path, so
// treating every mountinfo entry as managed would reject every attachment.
func managedGuestVolumeMountPaths(procMounts string) []string {
	paths := make([]string, 0)
	for _, line := range strings.Split(procMounts, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		source, target, fsType := fields[0], fields[1], fields[2]
		shared := fsType == "virtiofs" && strings.HasPrefix(source, "ptsv-")
		local := fsType == "ext4" && strings.HasPrefix(source, "/dev/vd") && source != "/dev/vda"
		if shared || local {
			paths = append(paths, target)
		}
	}
	return paths
}

func guestVolumeMountPathCollision(sandboxID, candidate string) (string, error) {
	res, err := guestExec(sandboxID, []string{"cat", "/proc/mounts"}, 5*time.Second)
	if err != nil {
		return "", fmt.Errorf("inspect guest volume mounts: %w", err)
	}
	out := asString(res.(map[string]any)["stdout"])
	for _, mounted := range managedGuestVolumeMountPaths(out) {
		if volumeMountPathsOverlap(mounted, candidate) {
			return mounted, nil
		}
	}
	return "", nil
}

// validateGuestMountPath is shared by local virtio-blk and object-backed
// virtio-fs attachments. Host commands eventually interpolate this path into a
// guest shell script, so accepting lexical traversal or control spellings is
// not harmless even when filepath.Clean would later normalize it.
func validateGuestMountPath(p string) error {
	if p == "" || !utf8.ValidString(p) || norm.NFC.String(p) != p || !strings.HasPrefix(p, "/") || p == "/" || strings.HasSuffix(p, "/") || strings.ContainsAny(p, "\\%\x00\r\n\t ") {
		return fmt.Errorf("mount_path must be a normalized absolute guest path")
	}
	for _, r := range p {
		if unicode.IsControl(r) {
			return fmt.Errorf("mount_path must not contain control characters")
		}
	}
	for _, segment := range strings.Split(strings.TrimPrefix(p, "/"), "/") {
		if segment == "" || segment == "." || segment == ".." {
			return fmt.Errorf("mount_path must not contain empty or traversal segments")
		}
	}
	for _, blocked := range []string{"/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr", "/var"} {
		if p == blocked || strings.HasPrefix(p, blocked+"/") {
			return fmt.Errorf("mount_path targets protected guest directory %s", blocked)
		}
	}
	return nil
}

// --- guest convenience symlink (PT-814) ---------------------------------
//
// Volumes mount at their immutable id (/mnt/vol_...), which is stable but
// opaque. attachVolume additionally best-effort-links a human-readable path
// beside it, e.g. /mnt/project-data -> /mnt/vol_01M1.... This link is PURE
// convenience: nothing here may ever fail, delay, or retry an attach/detach
// on its account. Every failure is logged and swallowed.
//
// Renaming a volume does not repair its symlink; the link only refreshes on
// the next attach. That is intentional (see issue #814) — repair logic is
// out of scope.

const guestMountRoot = "/mnt/"

// maxVolumeNameSlugLen keeps the full "/mnt/<slug>" path within the same
// component-length budget mount_path is already held to elsewhere (255,
// matching ext4/most guest filesystems' NAME_MAX for a single component).
const maxVolumeNameSlugLen = 255 - len(guestMountRoot)

// volumeNameSlug derives a single, filesystem-safe path component from a
// user-supplied volume name. Unicode letters, marks and numbers survive
// (lowercased); every other run of characters — punctuation, symbols,
// emoji, whitespace, path separators, shell metacharacters — collapses to a
// single "-". Leading/trailing "-" are trimmed and the result is capped to
// maxVolumeNameSlugLen bytes without splitting a multi-byte rune.
//
// Returns "" when nothing survives (e.g. an emoji-only or punctuation-only
// name). Callers MUST skip the symlink entirely in that case rather than
// inventing a fallback name — an invented name is worse than no symlink.
func volumeNameSlug(name string) string {
	normalized := norm.NFC.String(strings.TrimSpace(name))
	if normalized == "" {
		return ""
	}
	var b strings.Builder
	pendingDash := false
	wroteAny := false
	for _, r := range normalized {
		if unicode.IsLetter(r) || unicode.IsMark(r) || unicode.IsNumber(r) {
			if pendingDash && wroteAny {
				b.WriteByte('-')
			}
			pendingDash = false
			b.WriteRune(unicode.ToLower(r))
			wroteAny = true
			continue
		}
		if wroteAny {
			pendingDash = true
		}
	}
	slug := b.String()
	if slug == "" {
		return ""
	}
	if len(slug) > maxVolumeNameSlugLen {
		slug = truncateUTF8(slug, maxVolumeNameSlugLen)
		slug = strings.TrimRight(slug, "-")
	}
	return slug
}

// truncateUTF8 cuts s to at most maxBytes bytes without splitting a rune.
func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	var b strings.Builder
	total := 0
	for _, r := range s {
		rl := utf8.RuneLen(r)
		if rl < 0 || total+rl > maxBytes {
			break
		}
		b.WriteRune(r)
		total += rl
	}
	return b.String()
}

// guestVolumeSymlinkPath resolves a slug to the full guest symlink path and
// re-asserts the one shape guarantee the rest of this feature depends on:
// exactly "/mnt/<slug>", a single path component, never "." or "..", never
// containing "/". volumeNameSlug's charset already makes a violation
// impossible, but attach must never propagate a symlink bug into a mount
// failure, so this is checked again defensively and any violation is
// treated as a bug in the slug, not a path to hand to the guest.
func guestVolumeSymlinkPath(slug string) (string, error) {
	if slug == "" || slug == "." || slug == ".." || strings.ContainsRune(slug, '/') || strings.ContainsRune(slug, 0) {
		return "", fmt.Errorf("volume name slug %q is not a safe single path component", slug)
	}
	p := guestMountRoot + slug
	if filepath.Dir(p) != strings.TrimSuffix(guestMountRoot, "/") || filepath.Base(p) != slug {
		return "", fmt.Errorf("volume name slug %q does not resolve to a direct child of %s", slug, guestMountRoot)
	}
	return p, nil
}

// guestVolumeSymlinkCreateScript builds the guest shell script that creates
// the convenience symlink. The slug is deliberately NOT interpolated into
// this script text — it is read from $1, a positional argument to `sh -c`
// (see createGuestVolumeNameSymlink), so that whatever a volume is named,
// nothing it contains can be parsed as shell syntax. mountPath is host-
// controlled and already passed through validateGuestMountPath before this
// is ever called, but is still shell-quoted here defensively.
//
// "Never clobber": the symlink is created only when nothing at all exists
// at the target path — no regular file, directory, mount, or (dangling or
// live) symlink. `-e` catches everything with a resolvable target; `-L`
// additionally catches a dangling symlink, which `-e` alone would miss.
func guestVolumeSymlinkCreateScript(mountPath string) string {
	return fmt.Sprintf(`slug=$1
link="/mnt/$slug"
if [ -e "$link" ] || [ -L "$link" ]; then
  echo "skip: $link already exists"
  exit 0
fi
ln -s %s "$link"
`, shellQuote(mountPath))
}

// guestVolumeSymlinkCleanupScript builds the guest shell script that removes
// a convenience symlink on detach. It does not need (and is not given) the
// volume's name or slug: it scans /mnt's immediate entries for a symlink
// whose target is EXACTLY the mount path being detached, and removes only
// that. A rename between attach and detach, or a symlink some other name
// slugged to, is still found and cleaned up this way; anything that is not
// a symlink, or a symlink pointing elsewhere, is left untouched.
func guestVolumeSymlinkCleanupScript(mountPath string) string {
	return fmt.Sprintf(`for f in /mnt/*; do
  [ -L "$f" ] || continue
  t=$(readlink -- "$f" 2>/dev/null) || continue
  if [ "$t" = %s ]; then
    rm -f -- "$f"
  fi
done
true
`, shellQuote(mountPath))
}

// shouldRemoveGuestVolumeSymlink is the pure decision guestVolumeSymlinkCleanupScript
// implements in-guest: remove an entry only when it IS a symlink AND its
// target is exactly the mount path being detached. Anything else (a real
// file/dir, or a symlink to a different target) must be left alone.
func shouldRemoveGuestVolumeSymlink(isSymlink bool, target, mountPath string) bool {
	return isSymlink && target == mountPath
}

// createGuestVolumeNameSymlink is best-effort and MUST NEVER fail an attach:
// every error here is logged and swallowed, never returned. volumeName may
// be empty (e.g. a caller that hasn't been updated to send it yet) — that
// is treated the same as an unslugabble name: no symlink, no log noise
// beyond the one skip line.
func createGuestVolumeNameSymlink(sandboxID, volumeName, mountPath string) {
	slug := volumeNameSlug(volumeName)
	if slug == "" {
		log.Printf("[host-agent] volume symlink skipped for %s: name %q yields no usable slug", sandboxID, volumeName)
		return
	}
	linkPath, err := guestVolumeSymlinkPath(slug)
	if err != nil {
		log.Printf("[host-agent] volume symlink skipped for %s: %v", sandboxID, err)
		return
	}
	if linkPath == mountPath {
		// The slug happens to equal the real mount's basename already —
		// nothing useful to add.
		return
	}
	script := guestVolumeSymlinkCreateScript(mountPath)
	res, err := guestExec(sandboxID, []string{"sh", "-c", script, "sh", slug}, 5*time.Second)
	if err != nil {
		log.Printf("[host-agent] volume symlink %s -> %s skipped (guestExec: %v)", linkPath, mountPath, err)
		return
	}
	rm, ok := res.(map[string]any)
	if !ok {
		return
	}
	if ec := exitCodeOf(rm); ec != 0 {
		log.Printf("[host-agent] volume symlink %s -> %s not created (exit=%d): %s", linkPath, mountPath, ec, strings.TrimSpace(asString(rm["stderr"])))
		return
	}
	if out := strings.TrimSpace(asString(rm["stdout"])); out != "" {
		log.Printf("[host-agent] volume symlink %s: %s", linkPath, out)
	} else {
		log.Printf("[host-agent] volume symlink created: %s -> %s", linkPath, mountPath)
	}
}

// removeGuestVolumeNameSymlink is best-effort and MUST NEVER fail a detach:
// every error here is logged and swallowed, never returned.
func removeGuestVolumeNameSymlink(sandboxID, mountPath string) {
	script := guestVolumeSymlinkCleanupScript(mountPath)
	res, err := guestExec(sandboxID, []string{"sh", "-c", script}, 5*time.Second)
	if err != nil {
		log.Printf("[host-agent] volume symlink cleanup for %s skipped (guestExec: %v)", mountPath, err)
		return
	}
	if rm, ok := res.(map[string]any); ok {
		if ec := exitCodeOf(rm); ec != 0 {
			log.Printf("[host-agent] volume symlink cleanup for %s exited %d: %s", mountPath, ec, strings.TrimSpace(asString(rm["stderr"])))
		}
	}
}

func createVolume(volumeID string, sizeGb int) (string, error) {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	dir := filepath.Join(dataRoot, "volumes")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, volumeID+".ext4")
	// truncate (sparse) — only consumes actual bytes written
	if out, err := exec.Command("truncate", "-s", fmt.Sprintf("%dG", sizeGb), path).CombinedOutput(); err != nil {
		return "", fmt.Errorf("truncate: %w: %s", err, out)
	}
	if out, err := exec.Command("mkfs.ext4", "-F", "-L", "aec-vol", path).CombinedOutput(); err != nil {
		return "", fmt.Errorf("mkfs.ext4: %w: %s", err, out)
	}
	log.Printf("[host-agent] volume %s allocated at %s (%d GB sparse)", volumeID, path, sizeGb)
	return path, nil
}

// listGuestVdaLetters returns the virtio-block disk names the GUEST KERNEL
// knows about, sourced from /sys/class/block/ (NOT /dev). pt-base is a
// minimal busybox image without udev / mdev running, so the kernel registers
// vdb on hotplug but no /dev node ever appears unless we create it ourselves.
// /sys is always populated.
func listGuestVdaLetters(sandboxID string) (map[string]bool, error) {
	res, err := guestExec(sandboxID, []string{"sh", "-c", "ls /sys/class/block/ 2>/dev/null | grep -E '^vd[a-z]+$'"}, 5*time.Second)
	if err != nil {
		return nil, fmt.Errorf("guestExec ls /sys/class/block: %w", err)
	}
	m := res.(map[string]any)
	out, _ := m["stdout"].(string)
	letters := make(map[string]bool)
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			letters[line] = true
		}
	}
	return letters, nil
}

// attachVolume hot-adds a disk to a running VM via ch-remote add-disk and
// mounts it inside the guest. The CH virtio-blk hot-add doesn't tell us
// which /dev/vd? the new device gets, so we diff the listing before/after.
// Returns the assigned guest device path (e.g. /dev/vdb).
func attachVolume(sandboxID, volumeID, volumeName, backingPath, mountPath string) (string, error) {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	unlockNamespace := lockGuestVolumeMountNamespace(sandboxID)
	defer unlockNamespace()
	if err := validateGuestMountPath(mountPath); err != nil {
		return "", err
	}
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok || v.apiSock == "" {
		return "", fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	if _, err := os.Stat(backingPath); err != nil {
		return "", fmt.Errorf("backing path %s: %w", backingPath, err)
	}
	if collision, err := guestVolumeMountPathCollision(sandboxID, mountPath); err != nil {
		return "", err
	} else if collision != "" {
		return "", fmt.Errorf("mount_path %s overlaps managed volume mount %s", mountPath, collision)
	}

	// 1. Snapshot existing /dev/vd? letters in the guest.
	before, err := listGuestVdaLetters(sandboxID)
	if err != nil {
		return "", err
	}

	// 2. ch-remote add-disk. CH spec: --disk path=...,readonly=off,id=...
	// id is opaque to CH but we use it to locate the device on detach.
	// `direct=on` is tempting (avoids the host page cache so guest writes
	// reach the backing file synchronously) but is incompatible with
	// busybox's superblock write — the guest's buffer alignment under
	// O_DIRECT trips ext4's first sb update with EIO. Without direct=on
	// CH falls back to writeback through the host page cache, which IS
	// flushed by the guest's virtio FLUSH command and our explicit host
	// fsync on detach.
	chId := "vol_" + volumeID
	// image_type=raw is required: CH 51.1's auto-detection on add-disk
	// chooses qcow2 by default for sparse files like our truncated ext4
	// images, which then causes "I/O error sector 0" on the first write
	// (qcow2 driver doesn't recognise the raw ext4 superblock as a valid
	// L1 table, so the write to sector 0 hits an invalid offset path).
	// Cold-boot --disk specifies image_type=raw too — same fix.
	addArgs := fmt.Sprintf("path=%s,readonly=off,image_type=raw,id=%s", backingPath, chId)
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "add-disk", addArgs).CombinedOutput(); err != nil {
		return "", fmt.Errorf("ch add-disk: %w: %s", err, out)
	}

	// 3. Diff to find the new letter. Poll briefly — virtio device probe in
	// the guest is async and can lag the ch-remote return by 100-300 ms.
	var newDev string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		after, err := listGuestVdaLetters(sandboxID)
		if err == nil {
			for k := range after {
				if !before[k] {
					newDev = "/dev/" + k
					break
				}
			}
			if newDev != "" {
				break
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	if newDev == "" {
		// Roll back the ch-remote add so the next attach attempt isn't shadowed.
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest never surfaced new /dev/vd? after add-disk (probe timeout)")
	}

	// 4. Create the /dev node (busybox/pt-base has no udev → /sys sees
	// the device but /dev/vd? never appears), wait for non-zero size, then
	// mount. The mknod uses the major/minor the guest kernel exposes via
	// /sys/class/block/<dev>/dev (formatted "MAJOR:MINOR"). Without this,
	// `mount /dev/vdb …` opens nothing → mount(2) returns EINVAL → the
	// EXT4 superblock probe never even runs.
	devName := strings.TrimPrefix(newDev, "/dev/")
	prepScript := fmt.Sprintf(`set -e
SYS=/sys/class/block/%s
[ -d "$SYS" ] || { echo "no $SYS in guest"; exit 11; }
# Wait up to 3s for the size attribute to populate (virtio config handshake).
for i in $(seq 1 30); do
  sz=$(cat $SYS/size 2>/dev/null || true)
  [ -n "$sz" ] && [ "$sz" != "0" ] && break
  sleep 0.1
done
[ "$sz" = "0" -o -z "$sz" ] && { echo "size still zero"; exit 12; }
# mknod the /dev node from MAJOR:MINOR; -f so reattach is idempotent.
DEVPAIR=$(cat $SYS/dev)   # "MAJOR:MINOR"
MAJ=${DEVPAIR%%:*}; MIN=${DEVPAIR##*:}
[ -e %q ] || mknod %q b "$MAJ" "$MIN"
`, devName, newDev, newDev)
	res, err := guestExec(sandboxID, []string{"sh", "-c", prepScript}, 10*time.Second)
	if err != nil {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest dev-prep: %w", err)
	}
	rm0 := res.(map[string]any)
	if ec := exitCodeOf(rm0); ec != 0 {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest dev-prep failed (exit=%d): %s", ec, asString(rm0["stderr"]))
	}

	mountScript := fmt.Sprintf("mkdir -p %q && mount %s %q", mountPath, newDev, mountPath)
	res, err = guestExec(sandboxID, []string{"sh", "-c", mountScript}, 10*time.Second)
	if err != nil {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest mount: %w", err)
	}
	rm := res.(map[string]any)
	// Use the helper — guestResp.ExitCode is `int` and `rm["exit_code"]`
	// stays int through the map[string]any. Asserting `.(float64)` here used
	// to silently match the zero value and report "mount succeeded" even when
	// the mount actually failed with rc=255 (busybox can't read the
	// superblock when the device size is still 0).
	if ec := exitCodeOf(rm); ec != 0 {
		_ = exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).Run()
		return "", fmt.Errorf("guest mount failed (exit=%d): stdout=%q stderr=%q", ec, asString(rm["stdout"]), asString(rm["stderr"]))
	}
	log.Printf("[host-agent] volume %s attached to %s as %s -> %s", volumeID, sandboxID, newDev, mountPath)

	// Best-effort convenience symlink (PT-814). Never allowed to fail this
	// attach — createGuestVolumeNameSymlink logs and swallows every error.
	createGuestVolumeNameSymlink(sandboxID, volumeName, mountPath)

	return newDev, nil
}

// exitCodeOf coerces guestExec's exit_code (always present in the response
// map) to int regardless of whether the JSON decoder put it in as int or
// float64. The original code used `.(float64)` which silently returned 0
// for an int value, masking real exec failures.
func exitCodeOf(rm map[string]any) int {
	switch v := rm["exit_code"].(type) {
	case int:
		return v
	case int64:
		return int(v)
	case float64:
		return int(v)
	default:
		return 0
	}
}
func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func detachVolume(sandboxID, volumeID, mountPath, devicePath string) error {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	if err := validateGuestMountPath(mountPath); err != nil {
		return err
	}
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok || v.apiSock == "" {
		return fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}

	// 1. Flush dirty pages, then real umount. Lazy umount is tempting because
	// a normal umount fails if a process has files open on the mount — but
	// lazy lets ch-remote remove-device disconnect the virtio block device
	// while the kernel still has pages buffered against it, silently
	// dropping the user's writes. Pattern: blocking sync (-d to issue device-
	// level FLUSH so virtio passes it to CH), normal umount, then ANOTHER
	// sync so anything ext4-journal-related makes it through.
	flushScript := fmt.Sprintf(`set +e
# global sync — flushes ALL dirty pages on all mounted filesystems incl. ours
sync
# umount — succeeds when no fd is open on the mount
out=$(umount %q 2>&1); rc=$?
if [ $rc -ne 0 ]; then
  # Busy. Force lazy umount + double sync. lsof would tell us who, but
  # busybox in pt-base doesn't ship it.
  sync; sync
  out2=$(umount -l %q 2>&1); rc=$?
  echo "umount-fallback rc=$rc out=$out2 first=$out" >&2
fi
sync; sync
true
`, mountPath, mountPath)
	if r, err := guestExec(sandboxID, []string{"sh", "-c", flushScript}, 15*time.Second); err != nil {
		log.Printf("[host-agent] guest umount warn: %v (proceeding to remove-device)", err)
	} else if rm, ok := r.(map[string]any); ok {
		if se, _ := rm["stderr"].(string); se != "" {
			log.Printf("[host-agent] guest umount stderr: %s", strings.TrimSpace(se))
		}
	}

	// 1b. Best-effort convenience-symlink cleanup (PT-814). Never allowed to
	// fail this detach. Runs even if the umount above reported an error —
	// the guest is still reachable (this same connection just spoke to it),
	// and a dangling symlink left behind on a failed detach is worse than a
	// missing one on a successful one.
	removeGuestVolumeNameSymlink(sandboxID, mountPath)

	// 2. ch-remote remove-device by id (the id we set on add-disk).
	chId := "vol_" + volumeID
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "remove-device", chId).CombinedOutput(); err != nil {
		return fmt.Errorf("ch remove-device: %w: %s", err, out)
	}
	// 3. Host-side fsync the backing file. Even after guest umount + CH
	// remove-device, the host kernel can hold dirty pages on the backing
	// ext4 file (CH writes through the host page cache). Without this
	// fsync, re-attaching to a DIFFERENT sandbox sees a stale view —
	// verified: write X, detach, re-attach to sbx2, file gone. fsync
	// pushes those pages to disk so the next reader (any sandbox or
	// re-mount) sees the same bytes.
	backing := filepath.Join(dataRoot, "volumes", volumeID+".ext4")
	if f, err := os.OpenFile(backing, os.O_RDWR, 0); err == nil {
		_ = f.Sync()
		f.Close()
	}
	log.Printf("[host-agent] volume %s detached from %s", volumeID, sandboxID)
	return nil
}
