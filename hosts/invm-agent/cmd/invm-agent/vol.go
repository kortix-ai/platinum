package main

// Volume mounts: the guest half of the block-device volumes.
//
// The host owns everything about a volume except the kernel mount. It serves
// the image as a virtio-blk disk, names the disk with a serial it built itself
// ("pv" + 12 base32 + "-" + generation), and asks this agent to mount, freeze,
// thaw, scan for holders and unmount BY THAT SERIAL. The guest never learns a
// commit id or a hash; it only ever answers "which disk is that" and "who is
// using it".
//
// Nothing here keeps a registry of mounts. What is mounted is read from
// /proc/self/mountinfo on every call and a disk is ours exactly when its
// serial says so. That keeps the answers true across an agent_upgrade re-exec,
// across a snapshot restore and after anything the customer did with mount(8)
// themselves. The one piece of in-memory state is the freeze table, and that
// has its own watchdog.

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// holder is one reason a volume cannot be let go: a process with a file open,
// its cwd or root inside the mount, an executable or a mapping from it, or a
// mount that sits on top of or beside it. kind is fd|cwd|root|exe|mmap|mount.
type holder struct {
	Pid  int    `json:"pid"`
	Comm string `json:"comm"`
	Kind string `json:"kind"`
	Path string `json:"path"`
}

// Error codes put in resp.Error by the vol_* verbs. The value is the bare
// code so the host can match it exactly; the human detail goes in Stderr.
const (
	volErrDeviceNotFound = "device_not_found"
	volErrMountFailed    = "mount_failed"
	volErrBusy           = "busy"
	volErrNotMounted     = "not_mounted"
	volErrFreezeFailed   = "freeze_failed"
	volErrBadRequest     = "bad_request"
)

// How long vol_mount waits for a hot-plugged disk to show up. add-disk returns
// before the guest's PCI hotplug has bound virtio_blk, usually by a few ms.
const volDeviceWait = 5 * time.Second

// A holder list is for a human and an error body, not an inventory. Past this
// the answer is already "busy" and more rows only grow the reply.
const volMaxHolders = 256

func volFail(code, detail string) resp {
	return resp{OK: false, Error: code, Stderr: detail}
}

// isVolSerial is the shape check for a volume disk serial. Deliberately not
// the exact encoding: the host builds it, and the guest only needs to tell a
// volume disk from the rootfs or a legacy volume, and to refuse a serial that
// could not be one (path characters, over the virtio 20-byte limit).
func isVolSerial(s string) bool {
	if len(s) < 4 || len(s) > 20 || !strings.HasPrefix(s, "pv") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// readSerial returns the virtio-blk serial behind a sysfs block directory.
// The attribute is the raw 20-byte id: no newline, NUL-padded when shorter.
func readSerial(sysDir string) string {
	b, err := os.ReadFile(filepath.Join(sysDir, "serial"))
	if err != nil {
		return ""
	}
	return strings.TrimRight(string(b), "\x00 \n")
}

// volDisk is a volume disk as the guest kernel sees it.
type volDisk struct {
	name string // vdb
	dev  uint64 // dev_t
}

func (d volDisk) node() string { return "/dev/" + d.name }

// findVolDisk scans /sys/block once for the disk carrying serial.
func findVolDisk(serial string) (volDisk, bool) {
	ents, err := os.ReadDir("/sys/block")
	if err != nil {
		return volDisk{}, false
	}
	for _, e := range ents {
		dir := "/sys/block/" + e.Name()
		if readSerial(dir) != serial {
			continue
		}
		dev, err := readDevT(dir + "/dev")
		if err != nil {
			continue
		}
		return volDisk{name: e.Name(), dev: dev}, true
	}
	return volDisk{}, false
}

// volDiskRescan is the longest waitVolDisk goes without looking again: the
// backstop for a uevent it did not get (no socket, a full receive buffer).
const volDiskRescan = 10 * time.Millisecond

// waitVolDisk finds the disk carrying serial, waiting up to wait for one still
// arriving through hotplug. It looks again on each kernel uevent rather than
// on a timer: a hot-added disk appears a few ms after the host's add-disk
// returns, and a fixed 10 ms poll then cost most of an interval per attach.
func waitVolDisk(serial string, wait time.Duration) (volDisk, bool) {
	deadline := time.Now().Add(wait)
	// Subscribed before the first scan, so a disk added in between still
	// wakes the wait.
	ue := openUevents()
	if ue >= 0 {
		defer unix.Close(ue)
	}
	var buf []byte
	for {
		if d, ok := findVolDisk(serial); ok {
			return d, true
		}
		left := time.Until(deadline)
		if left <= 0 {
			return volDisk{}, false
		}
		step := min(left, volDiskRescan)
		if ue < 0 {
			time.Sleep(step)
			continue
		}
		fds := []unix.PollFd{{Fd: int32(ue), Events: unix.POLLIN}}
		n, err := unix.Poll(fds, int((step+time.Millisecond-1)/time.Millisecond))
		if err != nil && !errors.Is(err, unix.EINTR) {
			time.Sleep(step)
			continue
		}
		if n > 0 {
			if buf == nil {
				buf = make([]byte, 16<<10)
			}
			for { // one rescan for the whole burst (pci, virtio, block)
				if _, _, err := unix.Recvfrom(ue, buf, unix.MSG_DONTWAIT); err != nil {
					break
				}
			}
		}
	}
}

// openUevents subscribes to the kernel's uevent broadcast; -1 when it cannot,
// and waitVolDisk then polls.
func openUevents() int {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, unix.NETLINK_KOBJECT_UEVENT)
	if err != nil {
		return -1
	}
	if err := unix.Bind(fd, &unix.SockaddrNetlink{Family: unix.AF_NETLINK, Groups: 1}); err != nil {
		unix.Close(fd)
		return -1
	}
	return fd
}

// readDevT parses a sysfs "MAJ:MIN" dev attribute.
func readDevT(path string) (uint64, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return parseMajMin(strings.TrimSpace(string(b)))
}

func parseMajMin(s string) (uint64, error) {
	i := strings.IndexByte(s, ':')
	if i <= 0 {
		return 0, fmt.Errorf("bad dev %q", s)
	}
	maj, err1 := strconv.ParseUint(s[:i], 10, 32)
	min, err2 := strconv.ParseUint(s[i+1:], 10, 32)
	if err1 != nil || err2 != nil {
		return 0, fmt.Errorf("bad dev %q", s)
	}
	return unix.Mkdev(uint32(maj), uint32(min)), nil
}

// ensureDevNode makes /dev/<name> a block node for dev. Under devtmpfs (what
// pt-init mounts) it already is; an image that boots without devtmpfs has no
// udev either, so the node is made here, and a stale node left by an earlier
// disk of the same name is replaced rather than trusted.
func ensureDevNode(d volDisk) error {
	p := d.node()
	var st unix.Stat_t
	if err := unix.Stat(p, &st); err == nil {
		if st.Mode&unix.S_IFMT == unix.S_IFBLK && uint64(st.Rdev) == d.dev {
			return nil
		}
		if err := os.Remove(p); err != nil {
			return err
		}
	}
	return unix.Mknod(p, unix.S_IFBLK|0o600, int(d.dev))
}

// ───────────────────── mountinfo ─────────────────────

type mountEntry struct {
	dev        uint64
	mountPoint string
	fsType     string
	source     string
}

// readMountinfo parses a mountinfo file. Only the fields the vol verbs need.
func readMountinfo(path string) ([]mountEntry, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []mountEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		if e, ok := parseMountinfoLine(sc.Text()); ok {
			out = append(out, e)
		}
	}
	return out, sc.Err()
}

// parseMountinfoLine reads "id parent MAJ:MIN root mountpoint opts [opt...] - fstype source superopts".
func parseMountinfoLine(line string) (mountEntry, bool) {
	fs := strings.Fields(line)
	if len(fs) < 7 {
		return mountEntry{}, false
	}
	dev, err := parseMajMin(fs[2])
	if err != nil {
		return mountEntry{}, false
	}
	e := mountEntry{dev: dev, mountPoint: unescapeMountPath(fs[4])}
	for i := 6; i < len(fs)-1; i++ {
		if fs[i] == "-" {
			e.fsType = fs[i+1]
			if i+2 < len(fs) {
				e.source = unescapeMountPath(fs[i+2])
			}
			break
		}
	}
	return e, true
}

// unescapeMountPath undoes the kernel's octal escaping of space, tab, newline
// and backslash in mountinfo paths.
func unescapeMountPath(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if v, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// mountPointsOf lists where dev is mounted in this namespace, in mount order.
func mountPointsOf(mounts []mountEntry, dev uint64) []string {
	var out []string
	for _, m := range mounts {
		if m.dev == dev {
			out = append(out, m.mountPoint)
		}
	}
	return out
}

// pathWithin reports p == dir or p below dir.
func pathWithin(p, dir string) bool {
	if dir == "/" {
		return strings.HasPrefix(p, "/")
	}
	return p == dir || strings.HasPrefix(p, dir+"/")
}

// volMountPoints returns every mount point in this namespace whose disk is a
// volume disk, with the serial it carries. One sysfs read per distinct dev.
func volMountPoints(mounts []mountEntry) map[string]string {
	serialOf := map[uint64]string{}
	out := map[string]string{}
	for _, m := range mounts {
		s, seen := serialOf[m.dev]
		if !seen {
			s = readSerial(fmt.Sprintf("/sys/dev/block/%d:%d", unix.Major(m.dev), unix.Minor(m.dev)))
			if !isVolSerial(s) {
				s = ""
			}
			serialOf[m.dev] = s
		}
		if s != "" {
			out[m.mountPoint] = s
		}
	}
	return out
}

// ───────────────────── vol_mount ─────────────────────

// Paths a volume may never be mounted on or over. The CP validates mount
// paths first; this is the guest refusing to break itself if it is asked.
var volForbiddenMountRoots = []string{"/proc", "/sys", "/dev", "/run", "/boot", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/usr"}

func validVolMountPath(p string) error {
	if p == "" || !strings.HasPrefix(p, "/") || filepath.Clean(p) != p || p == "/" {
		return fmt.Errorf("mount_path must be a clean absolute path other than /: %q", p)
	}
	for _, r := range volForbiddenMountRoots {
		if pathWithin(p, r) {
			return fmt.Errorf("mount_path %q is under %s", p, r)
		}
	}
	return nil
}

// doVolMount mounts a volume disk, and ends the wait of file-API requests
// held at its mount path by a pull (volhold.go).
func doVolMount(r req) resp {
	out := doVolMountDisk(r)
	volMountDone(r.MountPath, out.OK)
	return out
}

func doVolMountDisk(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	if err := validVolMountPath(r.MountPath); err != nil {
		return volFail(volErrBadRequest, err.Error())
	}
	d, ok := waitVolDisk(r.Serial, volDeviceWait)
	if !ok {
		return volFail(volErrDeviceNotFound, "no disk with serial "+r.Serial+" after "+volDeviceWait.String())
	}
	if err := ensureDevNode(d); err != nil {
		return volFail(volErrMountFailed, "device node: "+err.Error())
	}

	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return volFail(volErrMountFailed, "mountinfo: "+err.Error())
	}
	view := ""
	if r.ReadOnly && r.View {
		view = volViewPath(r.Serial)
	}
	// Idempotent: the host retries a mount after a lost reply, after an agent
	// restart and after a restore. Already mounted where asked is success.
	// The answer names the view path only when the mount really is a view:
	// a disk an older agent mounted read-only in place stays as it is.
	//
	// Nothing here touches the filesystem. After a restore the host sends this
	// before it thaws what the stop froze (host-agent
	// volEnsureMountedAfterRestore), so a grow here waited out the freeze:
	// every start of a stopped sandbox with a volume took ~45 s (2026-10-23).
	// A fork grows on its first mount, below.
	if mps := mountPointsOf(mounts, d.dev); len(mps) > 0 {
		hasView := false
		for _, mp := range mps {
			hasView = hasView || (view != "" && mp == view)
		}
		for _, mp := range mps {
			if mp == r.MountPath {
				out := resp{OK: true, Device: d.node()}
				if hasView {
					out.ViewPath = view
				}
				return out
			}
		}
		// The same disk somewhere else: freeze, busy and unmount all act on
		// "the" mount of a serial, so a second one is refused, not added. A
		// view without its read-only mount (a mount cut short) is finished.
		if !hasView || len(mps) > 1 {
			return volFail(volErrMountFailed, fmt.Sprintf("disk %s is already mounted at %s", r.Serial, mps[0]))
		}
	}
	for mp, s := range volMountPoints(mounts) {
		// The root disk of a sandbox that boots from a volume is mounted at /:
		// every volume mount sits inside it, as on any other root filesystem.
		if mp == view || mp == "/" {
			continue
		}
		if pathWithin(r.MountPath, mp) || pathWithin(mp, r.MountPath) {
			return volFail(volErrMountFailed, fmt.Sprintf("%s overlaps volume %s mounted at %s", r.MountPath, s, mp))
		}
	}
	if m, taken := volMountPathTaken(mounts, r.MountPath); taken {
		// Mounting over another filesystem would hide it and leave two
		// things answering to one path. The customer's mount wins.
		return volFail(volErrMountFailed, fmt.Sprintf("%s is already a mount point (%s)", r.MountPath, m.fsType))
	}

	if st, err := os.Lstat(r.MountPath); err == nil && !st.IsDir() {
		return volFail(volErrMountFailed, r.MountPath+" exists and is not a directory")
	}
	undo, err := volMkdirMountPoint(r.MountPath)
	if err != nil {
		return volFail(volErrMountFailed, "mkdir: "+err.Error())
	}
	if view != "" {
		out := volMountView(d, view, r.MountPath, mounts)
		if out.OK {
			return out
		}
		// A view that cannot be set up (no writable /run, a filesystem that
		// will not mount writable) is still a read-only mount: mounted in
		// place, it catches up by a disk swap as before.
		log.Printf("[invm-agent] vol_mount: read-only view of %s failed (%s: %s); mounting it in place", r.Serial, out.Error, out.Stderr)
	}

	// nodev and nosuid: a volume is shared across sandboxes, so a device
	// node or a setuid binary another writer put on it must not open
	// anything, or grant anything, here.
	flags := volMountFlags(r.ReadOnly)
	// discard: freed blocks reach the host as discards, which it turns into
	// holes, so deleted data stops being uploaded and stored. The kernel drops
	// the option on its own when the disk does not advertise discard.
	data := "discard"
	if r.ReadOnly {
		// noload: a read-only view must never replay a journal, which would be
		// a write to a disk the host serves with readonly=on.
		data = "noload"
	}
	if err := unix.Mount(d.node(), r.MountPath, "ext4", flags, data); err != nil {
		undo()
		return volFail(volErrMountFailed, fmt.Sprintf("mount %s on %s: %v", d.node(), r.MountPath, err))
	}
	if !r.ReadOnly {
		growMountedVolume(r.Serial, r.MountPath)
	}
	applyVolScratch(r.Serial, r.MountPath, r.ReadOnly)
	return resp{OK: true, Device: d.node()}
}

// volMkdirMountPoint makes a mount point and the parents it lacks. Its undo
// removes exactly the directories it made, deepest first, and only while they
// are still empty. A mount that fails after it (the mount itself, a node
// share relay) calls undo, so nothing is left at the path. An empty directory
// where a volume should be reads as an empty volume, and the guest's writes
// into it land on its root disk and never reach the volume. A host that boots
// on without an optional mount (host-agent volOptional) relies on this. A
// directory that was there before (the template's own) is never removed.
func volMkdirMountPoint(path string) (undo func(), err error) {
	var made []string
	for p := filepath.Clean(path); p != "/" && p != "."; p = filepath.Dir(p) {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			break
		}
		made = append(made, p)
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		return func() {}, err
	}
	return func() {
		for _, p := range made {
			if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
				return // not empty: a parent of it is not either
			}
		}
	}, nil
}

// growMountedVolume grows a writable volume's ext4 to fill its disk. A fork
// made at the org's current volume size (control plane vol/grow.ts) is a
// bigger disk holding the source's smaller filesystem; this is where that
// filesystem takes the new space, online, with the ioctl grow_rootfs uses.
// A disk the filesystem already fills is a no-op. A failure keeps the mount
// at the size it had: the volume works as it did before, only no bigger.
func growMountedVolume(serial, mountPath string) {
	if err := growFS(mountPath); err != nil {
		log.Printf("[invm-agent] vol_mount: %s at %s keeps its size: %v", serial, mountPath, err)
	}
}

// ───────────────────── read-only views ─────────────────────
//
// A read-only mount of a drive-mode volume follows the volume's head while it
// is mounted. Swapping its disk for a newer one would unmount it: every open
// would fail for a moment, and an open file or a working directory on it
// would hold the swap off for good. So in view mode the disk is mounted
// writable at a private path, and the customer's path is a read-only bind of
// it. The host applies head's changes file by file through the private path
// (vol_apply): a replaced file is a new inode renamed over the old one, so an
// unchanged file never goes away, an open file keeps the version it opened,
// and a process sitting in the mount sees the new files. What the guest
// writes there never leaves the host: a read-only mount is never committed.

// volViewRoot holds the private mounts behind read-only views.
const volViewRoot = "/run/pt-vol"

func volViewPath(serial string) string { return volViewRoot + "/" + serial }

// volMountView mounts d writable at view (unless it already is) and binds it
// read-only at mountPath.
func volMountView(d volDisk, view, mountPath string, mounts []mountEntry) resp {
	mounted := false
	for _, mp := range mountPointsOf(mounts, d.dev) {
		mounted = mounted || mp == view
	}
	if !mounted {
		if err := os.MkdirAll(view, 0o700); err != nil {
			return volFail(volErrMountFailed, "mkdir: "+err.Error())
		}
		// noinit_itable: a view never needs its inode tables zeroed, and the
		// zeroing would only fill the host's overlay.
		if err := unix.Mount(d.node(), view, "ext4", volMountFlags(false), "discard,noinit_itable"); err != nil {
			return volFail(volErrMountFailed, fmt.Sprintf("mount %s on %s: %v", d.node(), view, err))
		}
		// Private: the bind below must not propagate, and an unmount of one
		// must never reach the other through a shared peer group.
		_ = unix.Mount("", view, "", unix.MS_PRIVATE, "")
	}
	undo := func() {
		if !mounted {
			_ = unix.Unmount(view, 0)
		}
	}
	if err := unix.Mount(view, mountPath, "", unix.MS_BIND, ""); err != nil {
		undo()
		return volFail(volErrMountFailed, fmt.Sprintf("bind %s on %s: %v", view, mountPath, err))
	}
	if err := unix.Mount("", mountPath, "", unix.MS_BIND|unix.MS_REMOUNT|volMountFlags(true), ""); err != nil {
		_ = unix.Unmount(mountPath, 0)
		undo()
		return volFail(volErrMountFailed, fmt.Sprintf("remount %s read-only: %v", mountPath, err))
	}
	return resp{OK: true, Device: d.node(), ViewPath: view}
}

// volApplyOp is one change vol_apply makes under a view path. Paths are
// relative to the root, clean, and never leave it.
//
//	rm       remove path, whatever it is (a directory with everything in it)
//	mkdir    make path a directory (replacing a non-directory) with mode/owner
//	symlink  make path a symlink to target, by rename over what is there
//	rename   move from (a file staged by replace_file) over path, after
//	         giving it owner, mode and mtime: the swap is one rename
//	sqlite   bring the SQLite database at path, with its -wal, -journal and
//	         -shm, to from (a staged database file; "" removes it) so that
//	         no step pairs a database with another version's sidecar (see
//	         volApplySQLite)
type volApplyOp struct {
	Op      string `json:"op"`
	Path    string `json:"path"`
	From    string `json:"from,omitempty"`
	Target  string `json:"target,omitempty"`
	Mode    uint32 `json:"mode,omitempty"`
	UID     int    `json:"uid,omitempty"`
	GID     int    `json:"gid,omitempty"`
	MtimeNs int64  `json:"mtime_ns,omitempty"`

	// sqlite only. Old: the shown version's committed content as one
	// staged file, used when the view still has that version's sidecars.
	// Sides: the sizes of the shown version's -wal and -journal (-1:
	// absent), which the view's must have to be taken for them. Plain: the
	// shown version's sidecars add nothing to its database file. Exact:
	// the files do not read as SQLite, so head's are written as they are,
	// Wal and Journal being its staged sidecars.
	Old     string  `json:"old,omitempty"`
	Sides   []int64 `json:"sides,omitempty"`
	Plain   bool    `json:"plain,omitempty"`
	Exact   bool    `json:"exact,omitempty"`
	Wal     string  `json:"wal,omitempty"`
	Journal string  `json:"journal,omitempty"`
}

// volMaxApplyOps bounds one vol_apply request.
const volMaxApplyOps = 4096

func doVolApply(r req) resp {
	if !strings.HasPrefix(r.Root, volViewRoot+"/") || filepath.Clean(r.Root) != r.Root || !isVolSerial(filepath.Base(r.Root)) || filepath.Dir(r.Root) != volViewRoot {
		return volFail(volErrBadRequest, "root must be a view path")
	}
	if len(r.Ops) > volMaxApplyOps {
		return volFail(volErrBadRequest, fmt.Sprintf("at most %d ops", volMaxApplyOps))
	}
	if _, err := os.Stat(r.Root); err != nil {
		return volFail(volErrNotMounted, err.Error())
	}
	return resp{OK: true, Results: volApplyOps(r.Root, r.Ops)}
}

// volApplyOps runs ops under root in order: "" per op done, else why not.
func volApplyOps(root string, ops []volApplyOp) []string {
	out := make([]string, len(ops))
	for i, op := range ops {
		if err := volApplyOne(root, op); err != nil {
			out[i] = err.Error()
		}
	}
	return out
}

// volApplyPath resolves rel under root without following a symlink on the
// way: every directory above the leaf must be a real directory, so an entry
// the volume turned into a symlink can never redirect a write out of it.
func volApplyPath(root, rel string) (string, error) {
	if rel == "" || strings.HasPrefix(rel, "/") || filepath.Clean(rel) != rel || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") {
		return "", fmt.Errorf("bad path %q", rel)
	}
	dir := root
	parts := strings.Split(rel, "/")
	for _, p := range parts[:len(parts)-1] {
		dir += "/" + p
		fi, err := os.Lstat(dir)
		if err != nil {
			return "", err
		}
		if !fi.IsDir() {
			return "", &os.PathError{Op: "resolve", Path: dir, Err: syscall.ENOTDIR}
		}
	}
	return root + "/" + rel, nil
}

func volApplyOne(root string, op volApplyOp) error {
	p, err := volApplyPath(root, op.Path)
	if err != nil {
		if (op.Op == "rm" || (op.Op == "sqlite" && op.From == "")) && (errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR)) {
			return nil // nothing there to remove
		}
		return err
	}
	isRealDir := func(q string) bool {
		fi, err := os.Lstat(q)
		return err == nil && fi.IsDir()
	}
	mode := os.FileMode(op.Mode&0o777) | unixModeBits(op.Mode)
	switch op.Op {
	case "rm":
		return os.RemoveAll(p)
	case "mkdir":
		if fi, err := os.Lstat(p); err == nil && !fi.IsDir() {
			if err := os.Remove(p); err != nil {
				return err
			}
		}
		if err := os.Mkdir(p, 0o700); err != nil && !os.IsExist(err) {
			return err
		}
		if err := os.Lchown(p, op.UID, op.GID); err != nil {
			return err
		}
		return os.Chmod(p, mode)
	case "symlink":
		tmp := filepath.Join(filepath.Dir(p), fmt.Sprintf(".pt-repl.view%x.tmp", time.Now().UnixNano()))
		if err := os.Symlink(op.Target, tmp); err != nil {
			return err
		}
		_ = os.Lchown(tmp, op.UID, op.GID)
		if isRealDir(p) {
			_ = os.RemoveAll(p)
		}
		if err := os.Rename(tmp, p); err != nil {
			_ = os.Remove(tmp)
			return err
		}
		return nil
	case "rename":
		return volApplyStaged(root, op.From, p, op, mode)
	case "sqlite":
		return volApplySQLite(root, p, op, mode)
	}
	return fmt.Errorf("unknown op %q", op.Op)
}

// volApplyStaged gives a staged file (from, relative to root) owner, mode and
// mtime, and renames it over p. It is removed on a failure.
func volApplyStaged(root, fromRel, p string, op volApplyOp, mode os.FileMode) error {
	from, err := volApplyPath(root, fromRel)
	if err != nil {
		return err
	}
	if filepath.Dir(from) != filepath.Dir(p) {
		return fmt.Errorf("rename %q: staged in another directory", fromRel)
	}
	if err := os.Lchown(from, op.UID, op.GID); err != nil {
		_ = os.Remove(from)
		return err
	}
	if err := os.Chmod(from, mode); err != nil {
		_ = os.Remove(from)
		return err
	}
	if op.MtimeNs != 0 {
		ts := []unix.Timespec{unix.NsecToTimespec(op.MtimeNs), unix.NsecToTimespec(op.MtimeNs)}
		_ = unix.UtimesNanoAt(unix.AT_FDCWD, from, ts, unix.AT_SYMLINK_NOFOLLOW)
	}
	if fi, err := os.Lstat(p); err == nil && fi.IsDir() {
		_ = os.RemoveAll(p)
	}
	if err := os.Rename(from, p); err != nil {
		_ = os.Remove(from)
		return err
	}
	return nil
}

// volApplySQLite brings a SQLite database to head's version. A database file
// with the other version's -wal or -journal beside it is a corrupt database
// (a hot journal is rolled back into it, WAL frames are laid over it), so
// every step leaves a whole database or none:
//
//   - With the view's sidecars the shown version's (Sides), Old (that
//     version's committed content, which its sidecars add nothing to) is
//     renamed over the database, or with Plain nothing is needed; then the
//     sidecars go, then from is renamed in.
//   - Otherwise (head removes the database, files that are not SQLite,
//     sidecars the shown version does not have) the database goes first:
//     SQLite discards the sidecars of a database that is not there. Then
//     the sidecars, then head's files.
//
// "-shm" goes too: nobody writes to a read-only view, and a stale one beside
// the new database would mislead a reader.
func volApplySQLite(root, p string, op volApplyOp, mode os.FileMode) error {
	wal, jr, shm := p+"-wal", p+"-journal", p+"-shm"
	var staged []string
	for _, rel := range []string{op.From, op.Old, op.Wal, op.Journal} {
		if rel == "" {
			continue
		}
		f, err := volApplyPath(root, rel)
		if err == nil && filepath.Dir(f) != filepath.Dir(p) {
			err = fmt.Errorf("sqlite %q: staged in another directory", rel)
		}
		if err != nil {
			for _, s := range staged {
				_ = os.Remove(s)
			}
			return err
		}
		staged = append(staged, f)
	}
	fail := func(err error) error {
		for _, s := range staged {
			_ = os.Remove(s)
		}
		return err
	}
	rm := func(q string) error {
		defer volSQLiteStep()
		if err := os.Remove(q); err != nil && !os.IsNotExist(err) {
			if fi, lerr := os.Lstat(q); lerr == nil && fi.IsDir() {
				return os.RemoveAll(q)
			}
			return err
		}
		return nil
	}
	put := func(rel, q string, op volApplyOp, mode os.FileMode) error {
		defer volSQLiteStep()
		return volApplyStaged(root, rel, q, op, mode)
	}
	exists := func(q string) bool {
		_, err := os.Lstat(q)
		return err == nil
	}
	sizeIs := func(q string, n int64) bool {
		fi, err := os.Lstat(q)
		if n < 0 {
			return err != nil && os.IsNotExist(err)
		}
		return err == nil && fi.Mode().IsRegular() && fi.Size() == n
	}
	side := exists(wal) || exists(jr)
	asShown := len(op.Sides) == 2 && sizeIs(wal, op.Sides[0]) && sizeIs(jr, op.Sides[1]) && exists(p)
	dropOld := func() {
		if op.Old != "" {
			_ = os.Remove(filepath.Join(root, op.Old))
		}
	}
	if op.From == "" || op.Exact || (side && !(asShown && (op.Old != "" || op.Plain))) {
		dropOld()
		for _, q := range []string{p, wal, jr, shm} {
			if err := rm(q); err != nil {
				return fail(err)
			}
		}
		if op.Exact {
			for _, x := range [][2]string{{op.Wal, wal}, {op.Journal, jr}} {
				if x[0] != "" {
					if err := put(x[0], x[1], op, mode); err != nil {
						return fail(err)
					}
				}
			}
		}
		if op.From == "" {
			return nil
		}
		return put(op.From, p, op, mode)
	}
	if side && op.Old != "" {
		fi, err := os.Stat(p)
		if err != nil {
			return fail(err)
		}
		cur := op
		cur.MtimeNs = fi.ModTime().UnixNano()
		if err := put(op.Old, p, cur, fi.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky)); err != nil {
			return fail(err)
		}
	} else {
		dropOld()
	}
	for _, q := range []string{wal, jr, shm} {
		if err := rm(q); err != nil {
			return fail(err)
		}
	}
	return put(op.From, p, op, mode)
}

// volSQLiteStep runs after each step volApplySQLite takes (tests look at
// the files between steps).
var volSQLiteStep = func() {}

// unixModeBits carries setuid, setgid and sticky from a raw mode into an
// os.FileMode (the mount is nosuid either way; the bits are kept as stored).
func unixModeBits(m uint32) os.FileMode {
	var f os.FileMode
	if m&unix.S_ISUID != 0 {
		f |= os.ModeSetuid
	}
	if m&unix.S_ISGID != 0 {
		f |= os.ModeSetgid
	}
	if m&unix.S_ISVTX != 0 {
		f |= os.ModeSticky
	}
	return f
}

// volMountFlags are the mount flags of a volume.
func volMountFlags(readOnly bool) uintptr {
	f := uintptr(unix.MS_NOATIME | unix.MS_NODEV | unix.MS_NOSUID)
	if readOnly {
		f |= unix.MS_RDONLY
	}
	return f
}

// ───────────────────── vol_unmount ─────────────────────

func doVolUnmount(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	if r.Hold && validVolMountPath(r.MountPath) == nil {
		// From here until the volume is back, the mount point must not take
		// writes: file-API requests under it wait for the remount, and the
		// hold covers the directory as soon as the volume is off it.
		volBeginHold(r.MountPath)
		out := doVolUnmountDisk(r)
		if !out.OK {
			volMountDone(r.MountPath, true) // still mounted: nothing to hold
			return out
		}
		if err := volPlaceHold(r.MountPath); err != nil {
			// The unmount stands (the host commits what it unmounted). The
			// file API keeps refusing the path until the volume is mounted
			// again or detached; guest processes are not covered.
			log.Printf("[invm-agent] vol_unmount: %v", err)
			return out
		}
		volEndHold(r.MountPath) // the hold covers it now
		return out
	}
	out := doVolUnmountDisk(r)
	if out.OK && r.MountPath != "" {
		volDropHolds(r.MountPath)
		volDetached(r.MountPath)
	}
	return out
}

func doVolUnmountDisk(r req) resp {
	d, ok := findVolDisk(r.Serial)
	if !ok {
		// The disk is gone, so nothing can be mounted from it.
		return resp{OK: true}
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return volFail(volErrMountFailed, "mountinfo: "+err.Error())
	}
	mps := mountPointsOf(mounts, d.dev)
	if len(mps) == 0 {
		return resp{OK: true}
	}
	if hs := volHolders(d.dev, mounts); len(hs) > 0 {
		return resp{OK: false, Error: volErrBusy, Holders: hs}
	}
	// A frozen filesystem cannot be torn down; the unmount is the end of any
	// freeze, so thaw it here rather than wedge the umount.
	volThawSerial(r.Serial, mps[0])
	// Scratch paths bound over the volume go first: they sit on the guest's
	// disk and would keep the volume's own unmount busy.
	if err := releaseVolScratch(r.Serial); err != nil {
		return resp{OK: false, Error: volErrBusy, Stderr: err.Error()}
	}
	// Innermost first when the disk is mounted more than once in one tree.
	for i := len(mps) - 1; i >= 0; i-- {
		// Never MNT_DETACH: a lazy unmount would report success while a
		// process still writes to a disk the host is about to remove.
		if err := unix.Unmount(mps[i], 0); err != nil {
			if errors.Is(err, unix.EBUSY) {
				if again, rerr := readMountinfo("/proc/self/mountinfo"); rerr == nil {
					mounts = again
				}
				return resp{OK: false, Error: volErrBusy, Holders: volHolders(d.dev, mounts), Stderr: err.Error()}
			}
			if errors.Is(err, unix.EINVAL) {
				continue // not a mount point any more
			}
			return volFail(volErrMountFailed, fmt.Sprintf("umount %s: %v", mps[i], err))
		}
	}
	_ = os.Remove(volViewPath(r.Serial)) // empty once its mount is gone
	return resp{OK: true}
}

// ───────────────────── vol_busy ─────────────────────

func doVolBusy(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	d, ok := findVolDisk(r.Serial)
	if !ok {
		return resp{OK: true}
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return volFail(volErrMountFailed, "mountinfo: "+err.Error())
	}
	return resp{OK: true, Holders: volHolders(d.dev, mounts)}
}

// volHolders lists everything that keeps dev in use: every process with an fd,
// cwd, root, exe or mapping on it, however idle (an unchanged open file still
// blocks a swap), plus mounts stacked inside the volume and mounts of the
// same disk in other mount namespaces.
//
// Paths are compared as text, not stat'ed, for processes in this agent's own
// mount namespace. A stat through /proc/<pid>/fd follows the link into
// whatever filesystem it points at, and a scan must not hang on a wedged
// FUSE mount that has nothing to do with the volume. Processes in another
// namespace see different paths, so for them (containers inside the sandbox)
// the device number is checked by stat instead.
func volHolders(dev uint64, mounts []mountEntry) []holder {
	mps := mountPointsOf(mounts, dev)
	var nested []string // other filesystems mounted inside the volume
	for _, m := range mounts {
		if m.dev == dev {
			continue
		}
		for _, mp := range mps {
			if m.mountPoint != mp && pathWithin(m.mountPoint, mp) {
				nested = append(nested, m.mountPoint)
			}
		}
	}
	onVol := func(p string) bool {
		p = strings.TrimSuffix(p, " (deleted)")
		for _, n := range nested {
			if pathWithin(p, n) {
				return false
			}
		}
		for _, mp := range mps {
			if pathWithin(p, mp) {
				return true
			}
		}
		return false
	}

	var out []holder
	add := func(h holder) bool {
		if len(out) >= volMaxHolders {
			return false
		}
		out = append(out, h)
		return true
	}
	for _, n := range nested {
		if !add(holder{Kind: "mount", Path: n}) {
			return out
		}
	}

	myNS, _ := os.Readlink("/proc/self/ns/mnt")
	self := os.Getpid()
	maj, min := unix.Major(dev), unix.Minor(dev)
	mapsDev := fmt.Sprintf("%02x:%02x", maj, min)
	seenNS := map[string]bool{myNS: true}

	ents, _ := os.ReadDir("/proc")
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == self {
			continue
		}
		base := "/proc/" + e.Name()
		ns, _ := os.Readlink(base + "/ns/mnt")
		foreign := ns != "" && ns != myNS
		comm := ""
		commOnce := func() string {
			if comm == "" {
				b, _ := os.ReadFile(base + "/comm")
				comm = strings.TrimSpace(string(b))
			}
			return comm
		}
		hit := func(link string) (string, bool) {
			target, err := os.Readlink(link)
			if err != nil || !strings.HasPrefix(target, "/") {
				return "", false // gone, kernel thread, socket:[…], pipe:[…], anon_inode:…
			}
			if !foreign {
				return target, onVol(target)
			}
			var st unix.Stat_t
			if unix.Stat(link, &st) != nil {
				return "", false
			}
			return target, uint64(st.Dev) == dev
		}

		for _, k := range []string{"cwd", "root", "exe"} {
			if p, ok := hit(base + "/" + k); ok {
				if !add(holder{Pid: pid, Comm: commOnce(), Kind: k, Path: p}) {
					return out
				}
			}
		}
		if fds, err := os.ReadDir(base + "/fd"); err == nil {
			for _, fd := range fds {
				if p, ok := hit(base + "/fd/" + fd.Name()); ok {
					if !add(holder{Pid: pid, Comm: commOnce(), Kind: "fd", Path: p}) {
						return out
					}
				}
			}
		}
		// maps carries the device number itself, so no path matching is needed.
		for _, p := range mappedFrom(base+"/maps", mapsDev) {
			if !add(holder{Pid: pid, Comm: commOnce(), Kind: "mmap", Path: p}) {
				return out
			}
		}
		// The disk mounted in another namespace (a bind into a container) keeps
		// the filesystem alive after our unmount, while the host removes the
		// disk under it. Report it once per namespace.
		if foreign && !seenNS[ns] {
			seenNS[ns] = true
			if other, err := readMountinfo(base + "/mountinfo"); err == nil {
				for _, mp := range mountPointsOf(other, dev) {
					if !add(holder{Pid: pid, Comm: commOnce(), Kind: "mount", Path: mp}) {
						return out
					}
				}
			}
		}
	}
	return out
}

// mappedFrom returns the distinct files a process maps from the device named
// in maps' "MM:mm" hex form.
func mappedFrom(path, devField string) []string {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, line := range strings.Split(string(b), "\n") {
		// addr perms offset dev inode path
		fs := strings.Fields(line)
		if len(fs) < 6 || fs[3] != devField {
			continue
		}
		p := strings.Join(fs[5:], " ")
		if !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Strings(out)
	return out
}

// ───────────────────── vol_freeze / vol_thaw ─────────────────────
//
// Same shape as fsfreeze.go, per serial: syncfs, FIFREEZE, and a watchdog
// that thaws on its own when the host never comes back. The syncfs first is
// what keeps the frozen window short: FIFREEZE with a lot of dirty data does
// the writeback inside the freeze, and the host's epoch switch waits on it.

// One per frozen serial. The watchdog compares pointers, so a watchdog that
// outlives its freeze can never thaw a later one.
type volFreezeState struct {
	f  *os.File
	id string // the host's freeze_id, if it sent one (see doVolFreeze)
}

// volFreezeMu guards volFrozen, volFreezing and volSerialMu, and is never
// held across a syscall that can wait on a disk. The freeze, thaw and
// watchdog of one volume run under that volume's own lock (volLockSerial): a
// syncfs or FIFREEZE stuck behind a disk that stopped answering holds up
// that volume only, never the thaw (or the watchdog thaw) of another one.
var (
	volFreezeMu sync.Mutex
	volFrozen   = map[string]*volFreezeState{}
	// volFreezing counts the vol_freeze calls under way: one may be in its
	// syncfs or FIFREEZE, about to leave a filesystem frozen that volFrozen
	// does not list yet.
	volFreezing int
	volSerialMu = map[string]*volSerialLock{}
)

// volSerialLock is one volume's lock. refs counts its holders and waiters;
// the entry goes once there are none, so the table holds only volumes with
// a freeze, thaw or watchdog thaw under way, and everyone contending for a
// volume always shares one lock.
type volSerialLock struct {
	mu   sync.Mutex
	refs int
}

// volLockSerial takes serial's own lock and returns its unlock.
func volLockSerial(serial string) func() {
	volFreezeMu.Lock()
	l := volSerialMu[serial]
	if l == nil {
		l = &volSerialLock{}
		volSerialMu[serial] = l
	}
	l.refs++
	volFreezeMu.Unlock()
	l.mu.Lock()
	return func() {
		l.mu.Unlock()
		volFreezeMu.Lock()
		if l.refs--; l.refs == 0 {
			delete(volSerialMu, serial)
		}
		volFreezeMu.Unlock()
	}
}

// volFrozenState is serial's freeze record, nil when it has none.
func volFrozenState(serial string) *volFreezeState {
	volFreezeMu.Lock()
	defer volFreezeMu.Unlock()
	return volFrozen[serial]
}

// volSetFrozen records st as serial's freeze.
func volSetFrozen(serial string, st *volFreezeState) {
	volFreezeMu.Lock()
	volFrozen[serial] = st
	volFreezeMu.Unlock()
}

// volAnyFrozen is checked before an agent_upgrade: the re-exec would drop the
// watchdogs, and a freeze without a watchdog is the one state that must not
// exist. A freeze still under way counts: it may freeze its filesystem after
// the check, with no record in the new image, and an exec while its syncfs
// sits in uninterruptible sleep waits for that thread for good.
func volAnyFrozen() bool {
	volFreezeMu.Lock()
	defer volFreezeMu.Unlock()
	return len(volFrozen) > 0 || volFreezing > 0
}

func volMountPointForSerial(serial string) (string, resp, bool) {
	d, ok := findVolDisk(serial)
	if !ok {
		return "", volFail(volErrDeviceNotFound, "no disk with serial "+serial), false
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return "", volFail(volErrFreezeFailed, "mountinfo: "+err.Error()), false
	}
	mps := mountPointsOf(mounts, d.dev)
	if len(mps) == 0 {
		return "", volFail(volErrNotMounted, "disk "+serial+" is not mounted"), false
	}
	return mps[0], resp{}, true
}

// doVolSync writes one volume's dirty data back (syncfs), without freezing
// it. The host calls it before a commit's freeze: when the sync leaves
// nothing new on the device, the commit is a no-op and the guest is never
// paused; otherwise the freeze that follows has little left to write.
func doVolSync(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	mp, fail, ok := volMountPointForSerial(r.Serial)
	if !ok {
		return fail
	}
	f, err := os.Open(mp)
	if err != nil {
		return volFail(volErrFreezeFailed, "open "+mp+": "+err.Error())
	}
	defer f.Close()
	if err := unix.Syncfs(int(f.Fd())); err != nil {
		return volFail(volErrFreezeFailed, "syncfs "+mp+": "+err.Error())
	}
	return resp{OK: true}
}

// Seams over the freeze's syscalls, for tests: a real FIFREEZE in a test
// would freeze a filesystem of the host running it.
var (
	volFreezeMountPoint = volMountPointForSerial
	volSyncfs           = func(f *os.File) error { return unix.Syncfs(int(f.Fd())) }
	volFIFreeze         = func(f *os.File) syscall.Errno {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiFreeze), uintptr(unsafe.Pointer(new(int))))
		return errno
	}
	volFIThaw = func(f *os.File) syscall.Errno {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiThaw), uintptr(unsafe.Pointer(new(int))))
		return errno
	}
)

// doVolFreeze freezes one volume. A volume this agent holds frozen already
// is refused "already frozen", unless the host asks to keep that freeze
// (refreeze, cap vol1.refreeze) and names it: the freeze_id it sent with the
// freeze whose answer it stopped waiting for. That freeze is then the one
// that holds the volume, and nothing reached the filesystem since its
// FIFREEZE, so it serves as this freeze too (once FIFREEZE confirms the
// filesystem is still frozen). A freeze under any other id, or none (one
// left from a pause, or from another host process), is refused as before:
// a thaw the host sent to end it may still be queued here, and keeping it
// would let that thaw end it in the middle of the host's switch. Freezes
// of a volume run one at a time (volLockSerial), so a refreeze sent while
// that freeze still writes back waits for it here and answers once the
// volume is frozen. Freezes of different volumes do not wait on each other.
func doVolFreeze(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	hold := time.Duration(r.FreezeTimeoutMs) * time.Millisecond
	if hold <= 0 || hold > freezeMaxHold {
		hold = freezeMaxHold
	}
	mp, fail, ok := volFreezeMountPoint(r.Serial)
	if !ok {
		return fail
	}

	volFreezeMu.Lock()
	volFreezing++
	volFreezeMu.Unlock()
	defer func() {
		volFreezeMu.Lock()
		volFreezing--
		volFreezeMu.Unlock()
	}()
	defer volLockSerial(r.Serial)()
	if held := volFrozenState(r.Serial); held != nil {
		if !r.Refreeze || r.FreezeID == "" || held.id != r.FreezeID {
			return volFail(volErrFreezeFailed, "already frozen")
		}
		// The record is not the filesystem: something in the guest may have
		// thawed it since (fsfreeze -u). FIFREEZE on a frozen one is EBUSY;
		// on a thawed one it writes back and freezes it again.
		if errno := volFIFreeze(held.f); errno != 0 && errno != syscall.EBUSY {
			return volFail(volErrFreezeFailed, fmt.Sprintf("FIFREEZE %s: %v", mp, errno))
		}
		// A new state: the old freeze's watchdog no longer matches it.
		st := &volFreezeState{f: held.f, id: held.id}
		volSetFrozen(r.Serial, st)
		volFreezeWatchdog(r.Serial, mp, st, hold)
		return resp{OK: true}
	}
	// A freeze made through --vol-exec before this agent took over may still
	// have a watchdog waiting; it must not thaw this one.
	volLegacyDisarm(r.Serial)
	f, err := os.Open(mp)
	if err != nil {
		return volFail(volErrFreezeFailed, "open "+mp+": "+err.Error())
	}
	if err := volSyncfs(f); err != nil {
		f.Close()
		return volFail(volErrFreezeFailed, "syncfs "+mp+": "+err.Error())
	}
	if errno := volFIFreeze(f); errno != 0 {
		f.Close()
		return volFail(volErrFreezeFailed, fmt.Sprintf("FIFREEZE %s: %v", mp, errno))
	}
	st := &volFreezeState{f: f, id: r.FreezeID}
	volSetFrozen(r.Serial, st)
	volFreezeWatchdog(r.Serial, mp, st, hold)
	return resp{OK: true}
}

// volFreezeWatchdog thaws serial after hold unless st no longer holds it by
// then (thawed, or taken over by a later freeze).
func volFreezeWatchdog(serial, mp string, st *volFreezeState, hold time.Duration) {
	go func() {
		time.Sleep(hold)
		defer volLockSerial(serial)()
		if volFrozenState(serial) != st {
			return // thawed already, or a later freeze owns the slot
		}
		if err := volThawLocked(serial); err != nil {
			log.Printf("[invm-agent] vol_freeze: WATCHDOG THAW FAILED for %s at %s after %s: %v — writes to it will block",
				serial, mp, hold, err)
			return
		}
		log.Printf("[invm-agent] vol_freeze: watchdog thawed %s at %s after %s — the host never thawed it", serial, mp, hold)
	}()
}

func doVolThaw(r req) resp {
	if !isVolSerial(r.Serial) {
		return volFail(volErrBadRequest, "invalid serial")
	}
	volLegacyDisarm(r.Serial)
	unlock := volLockSerial(r.Serial)
	if volFrozenState(r.Serial) != nil {
		err := volThawLocked(r.Serial)
		unlock()
		if err != nil {
			return volFail(volErrFreezeFailed, err.Error())
		}
		return resp{OK: true}
	}
	unlock()
	// No record of a freeze. It may still be frozen by an agent image that
	// was replaced since, so thaw the mount anyway; EINVAL means it was not.
	d, ok := findVolDisk(r.Serial)
	if !ok {
		return resp{OK: true}
	}
	mounts, err := readMountinfo("/proc/self/mountinfo")
	if err != nil {
		return resp{OK: true}
	}
	if mps := mountPointsOf(mounts, d.dev); len(mps) > 0 {
		if err := thawPath(mps[0]); err != nil {
			return volFail(volErrFreezeFailed, err.Error())
		}
	}
	return resp{OK: true}
}

// volThawSerial thaws serial if this agent froze it, and otherwise issues a
// best-effort FITHAW on mp. Used before an unmount.
func volThawSerial(serial, mp string) {
	volLegacyDisarm(serial)
	defer volLockSerial(serial)()
	if volFrozenState(serial) != nil {
		_ = volThawLocked(serial)
		return
	}
	_ = thawPath(mp)
}

// volThawLocked issues FITHAW for serial and drops its state. Caller holds
// serial's lock (volLockSerial).
func volThawLocked(serial string) error {
	volFreezeMu.Lock()
	st := volFrozen[serial]
	delete(volFrozen, serial)
	volFreezeMu.Unlock()
	if st == nil {
		return nil
	}
	errno := volFIThaw(st.f)
	st.f.Close()
	if errno != 0 && errno != syscall.EINVAL {
		return fmt.Errorf("FITHAW %s: %v", serial, errno)
	}
	return nil
}

func thawPath(mp string) error {
	f, err := os.Open(mp)
	if err != nil {
		return err
	}
	defer f.Close()
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiThaw), uintptr(unsafe.Pointer(new(int))))
	if errno != 0 && errno != syscall.EINVAL {
		return fmt.Errorf("FITHAW %s: %v", mp, errno)
	}
	return nil
}
