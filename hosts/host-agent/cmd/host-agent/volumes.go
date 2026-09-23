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

// chVolumeDeviceID is the Cloud Hypervisor device id for a volume's disk.
//
// It is deliberately the ONLY place this string is built. attachVolume sets it
// on `add-disk`, detachVolume removes by it, and the cold-boot `--disk` builder
// in main.go stamps it too. When the cold-boot path omitted it, a volume given
// at sandbox create could be unmounted but never unplugged: `remove-device`
// could not find it, the control plane kept the volume `attached` for ever, and
// every other sandbox asking for it got a conflict.
func chVolumeDeviceID(volumeID string) string { return "vol_" + volumeID }

// localVolumeBackingFile is the backing file of a Local Volume.
//
// Deliberately the ONLY place this path is built, for the same reason
// chVolumeDeviceID above is the only place that id is built. Two sides that
// each derive an identifier their own way agree by convention, and a
// convention is not a check.
//
// Here the two sides were attach — which plugged the CONTROL-PLANE-SUPPLIED
// backingPath into `ch-remote add-disk` verbatim behind a bare os.Stat — and
// detach, which fsyncs a path it derives ITSELF. They agreed only because the
// control plane happens to store what createVolume returned and replay it
// unchanged. If they ever disagreed, the guest would write through one file
// while detach flushed another: that fsync exists precisely so a re-attach
// cannot see a stale view, so pushing the wrong file's pages is silent data
// loss, and the attach would additionally have opened an unvalidated path on
// behalf of a tenant. Nothing pinned the agreement.
//
// The id is validated before it is joined — it becomes a filename, so an empty
// or traversing id must never reach filepath.Join.
func localVolumeBackingFile(volumeID string) (string, error) {
	if err := validateSharedID("volume_id", volumeID); err != nil {
		return "", err
	}
	return filepath.Join(dataRoot, "volumes", volumeID+".ext4"), nil
}

func createVolume(volumeID string, sizeGb int) (string, error) {
	unlock := lockLocalVolumeOperation(volumeID)
	defer unlock()
	path, err := localVolumeBackingFile(volumeID)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return "", err
	}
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
func attachVolume(sandboxID, volumeID, backingPath, mountPath string) (string, error) {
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
	// The supplied path is CHECKED against the derivation, not trusted. A
	// mismatch is refused loudly here rather than plugged into the guest:
	// detach fsyncs the derived file, so anything else would be flushed by
	// nobody. This is the same validator the snapshot/restore/delete paths
	// already run (localVolumeBackingPath), which also proves the file is a
	// regular file and not a symlink — strictly more than the os.Stat this
	// replaced.
	backing, err := localVolumeBackingPath(volumeID, backingPath)
	if err != nil {
		return "", err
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
	chId := chVolumeDeviceID(volumeID)
	// image_type=raw is required: CH 51.1's auto-detection on add-disk
	// chooses qcow2 by default for sparse files like our truncated ext4
	// images, which then causes "I/O error sector 0" on the first write
	// (qcow2 driver doesn't recognise the raw ext4 superblock as a valid
	// L1 table, so the write to sector 0 hits an invalid offset path).
	// Cold-boot --disk specifies image_type=raw too — same fix.
	addArgs := fmt.Sprintf("path=%s,readonly=off,image_type=raw,id=%s", backing, chId)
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

	// 2. ch-remote remove-device by id (the id we set on add-disk).
	chId := chVolumeDeviceID(volumeID)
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
	// The SAME derivation the attach validated against — see
	// localVolumeBackingFile. Built independently, this is the file that could
	// silently diverge from the one Cloud Hypervisor was actually writing.
	if backing, err := localVolumeBackingFile(volumeID); err != nil {
		log.Printf("[host-agent] volume %s: cannot derive backing file to fsync: %v", volumeID, err)
	} else if f, err := os.OpenFile(backing, os.O_RDWR, 0); err == nil {
		_ = f.Sync()
		f.Close()
	}
	log.Printf("[host-agent] volume %s detached from %s", volumeID, sandboxID)
	return nil
}
