package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// A node whose storage the installer formatted is sized to that filesystem's
// whole capacity. That budget is only safe while the filesystem under the mount
// is still the one the installer created — and the one moment nobody is
// watching is a reboot.
//
// This is a BOOT-DRIFT DETECTOR, not a security boundary. It answers one
// question: did my array come back at this path? It cannot defend against a
// root-capable attacker on the box, who could write any marker anywhere; what
// keeps the unprivileged agent itself from forging one is that the filesystem
// root stays root-owned 0755.
//
// Earlier designs tried to settle this at install time by predicting what the
// OS would mount: from the mount path, then from device identity, then from
// /etc/fstab. Predicting boot configuration means bug-compatibly parsing fstab,
// blkid ordering and systemd .mount units, and then crypttab, autofs, ZFS,
// x-systemd.automount and mount namespaces — and hardware testing walked past
// every version of it. So the question is not answered in advance any more. It
// is answered after the boot, by looking: a few st_dev comparisons and one file
// read. If the array did not come back, if the filesystem is now mounted where
// the OS wanted it, or if the mount point is a bare directory on the root
// filesystem, the answer changes and this node stops serving.
const (
	storageMarkerName = ".platinum-cache-node"
	// The one value the marker can hold that is not a node id: written by the
	// installer between mkfs and registration handing back an id. A running
	// agent should never see it — if it does, an install died halfway and this
	// node does not own the filesystem yet.
	storageMarkerUnenrolled = "unenrolled"
	// The marker is root-owned and world-READABLE. It has to be: this agent
	// runs as platinum-cache under a unit with an empty CapabilityBoundingSet
	// and empty AmbientCapabilities, so a root-owned 0600 file is one open(2)
	// returns EACCES for — the guard would then refuse forever, on every node.
	// The marker holds a node id and needs no secrecy. Granting the agent
	// CAP_DAC_READ_SEARCH instead would hand a network-facing daemon read
	// access to every file on the box, TLS keys included, to read one node id.
	storageMarkerMode = 0o644
)

// Paths the OS keeps for itself, compared by live device id. Mirrors
// OS_ROLE_PATHS in infra/scripts/install-cache-node.sh; this is the half that
// runs again on every boot, when the mount table is whatever the OS made it.
var storageGuardOSRolePaths = []string{
	"/", "/boot", "/boot/efi", "/var", "/var/log", "/var/lib", "/usr", "/etc",
	"/home", "/opt", "/srv", "/tmp", "/root",
}

type storageGuard struct {
	// The filesystem the installer formatted. Empty disables the guard
	// entirely, which is every shared-directory node: it never claimed a whole
	// filesystem, so there is nothing to re-prove.
	mount string
	// Where the cache actually writes. Checked separately from the mount
	// because that is the pair an earlier design got wrong — it read device
	// identity from the mount table and size from path resolution, so an admin
	// shadowing a mount's parent saw an innocent device while every byte landed
	// on the root filesystem.
	dataRoot  string
	nodeID    string
	osPaths   []string
	sysfsRoot string
	// Injectable seams. Production leaves them nil and gets stat/fstat.
	statDev   func(string) (uint64, error)
	fileDev   func(*os.File) (uint64, error)
	resolve   func(string) (string, error)
	markerUID uint32
}

func newStorageGuard(mount, dataRoot, nodeID string) *storageGuard {
	mount = strings.TrimSpace(mount)
	if mount == "" {
		return nil
	}
	return &storageGuard{
		mount: mount, dataRoot: strings.TrimSpace(dataRoot), nodeID: strings.TrimSpace(nodeID),
		osPaths: storageGuardOSRolePaths, sysfsRoot: "/sys",
	}
}

func storageGuardFromEnv() *storageGuard {
	return newStorageGuard(
		os.Getenv("PT_CACHE_STORAGE_GUARD_MOUNT"),
		envOr("PT_CACHE_ROOT", defaultRoot),
		strings.TrimSpace(os.Getenv("PT_CACHE_NODE_ID")),
	)
}

// armed reports whether this node claimed a whole filesystem and therefore
// re-proves it. The control plane needs this as an unconditional heartbeat
// fact: without it, "guard passing" and "guard never armed" look identical,
// and deleting one line from cache-agent.env silently disarms the check while
// whole-filesystem capacity stays in force.
func (g *storageGuard) armed() bool { return g != nil && g.mount != "" }

func (g *storageGuard) statDevice(path string) (uint64, error) {
	if g.statDev != nil {
		return g.statDev(path)
	}
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		return 0, err
	}
	return uint64(st.Dev), nil
}

func (g *storageGuard) fileDevice(f *os.File) (uint64, error) {
	if g.fileDev != nil {
		return g.fileDev(f)
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		return 0, err
	}
	return uint64(st.Dev), nil
}

func (g *storageGuard) resolvePath(path string) (string, error) {
	if g.resolve != nil {
		return g.resolve(path)
	}
	return filepath.EvalSymlinks(path)
}

// Linux dev_t is split, so the top bits of the major and minor live above the
// low 32. Same decomposition glibc's gnu_dev_major/gnu_dev_minor make.
func devMajor(dev uint64) uint64 { return (dev>>8)&0xfff | (dev >> 32 & ^uint64(0xfff)) }
func devMinor(dev uint64) uint64 { return dev&0xff | (dev >> 12 & ^uint64(0xff)) }

// A real block device has a major number and an entry under /sys/dev/block.
// Anonymous device classes — tmpfs, overlayfs, and everything else the kernel
// hands a major-0 dev_t — have neither. One allowlist-shaped rule, rather than
// an enumeration of filesystem types that is wrong the moment a new one ships.
func (g *storageGuard) blockBackedIssue(dev uint64) error {
	maj, min := devMajor(dev), devMinor(dev)
	if maj == 0 {
		return fmt.Errorf("device %d:%d has no major number, so it is not a block device (tmpfs, overlayfs, or another anonymous filesystem)", maj, min)
	}
	sysfs := g.sysfsRoot
	if sysfs == "" {
		sysfs = "/sys"
	}
	entry := filepath.Join(sysfs, "dev", "block", fmt.Sprintf("%d:%d", maj, min))
	if _, err := os.Stat(entry); err != nil {
		return fmt.Errorf("device %d:%d has no %s entry, so it is not a block device", maj, min, entry)
	}
	return nil
}

// verify answers, from live path resolution alone, whether this node still owns
// the filesystem it was sized against. A nil guard, or one with no mount, is a
// shared-directory node and always passes.
func (g *storageGuard) verify() error {
	if !g.armed() {
		return nil
	}
	mountDev, err := g.statDevice(g.mount)
	if err != nil {
		return fmt.Errorf("storage %s cannot be resolved: %w", g.mount, err)
	}
	resolved, err := g.resolvePath(g.mount)
	if err != nil {
		return fmt.Errorf("storage %s cannot be resolved: %w", g.mount, err)
	}
	realDev, err := g.statDevice(resolved)
	if err != nil {
		return fmt.Errorf("storage %s cannot be resolved: %w", g.mount, err)
	}
	if realDev != mountDev {
		return fmt.Errorf("storage %s resolves to device %d, not to device %d its own path names",
			g.mount, realDev, mountDev)
	}
	if err := g.blockBackedIssue(mountDev); err != nil {
		return fmt.Errorf("storage %s is not on a block device: %w", g.mount, err)
	}
	if g.dataRoot != "" {
		dataDev, err := g.statDevice(g.dataRoot)
		if err != nil {
			return fmt.Errorf("cache data root %s cannot be resolved: %w", g.dataRoot, err)
		}
		if dataDev != mountDev {
			return fmt.Errorf("cache data root %s is on device %d, not on the cache's own filesystem %s (device %d)",
				g.dataRoot, dataDev, g.mount, mountDev)
		}
	}
	for _, path := range g.osPaths {
		dev, err := g.statDevice(path)
		if err != nil {
			// A path that is not there says nothing. It cannot be the
			// filesystem this cache is sitting on.
			continue
		}
		if dev == mountDev {
			return fmt.Errorf("%s resolves to the same filesystem (device %d) as the cache mount %s, so the cache is on an OS filesystem",
				path, dev, g.mount)
		}
	}
	id, err := g.readMarker(mountDev)
	if err != nil {
		return fmt.Errorf("storage %s carries no %s marker (%v), so it is not the filesystem this node was enrolled against",
			g.mount, storageMarkerName, err)
	}
	if id == storageMarkerUnenrolled {
		return fmt.Errorf("%s on %s still reads %q, so the install that claimed this filesystem never finished",
			storageMarkerName, g.mount, storageMarkerUnenrolled)
	}
	if g.nodeID != "" && id != g.nodeID {
		return fmt.Errorf("%s on %s names cache node %q, not this node (%q)",
			storageMarkerName, g.mount, id, g.nodeID)
	}
	return nil
}

// readMarker returns the node id the marker names. The file has to be a regular
// file (O_NOFOLLOW, so a symlink cannot answer for a filesystem the marker does
// not live on), mode 0644, owned by root, and — mountDev — actually ON the
// filesystem being checked. That last one is not theoretical: a single-file
// bind mount carries a perfectly valid marker onto any substitute path, which
// is exactly the drift this guard exists to catch, and it was reproduced on
// hardware.
func (g *storageGuard) readMarker(mountDev uint64) (string, error) {
	path := filepath.Join(g.mount, storageMarkerName)
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("not a regular file")
	}
	if info.Mode().Perm() != storageMarkerMode {
		return "", fmt.Errorf("mode is %o, want %o", info.Mode().Perm(), os.FileMode(storageMarkerMode))
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", errors.New("cannot read file ownership")
	}
	if st.Uid != g.markerUID {
		return "", fmt.Errorf("owned by uid %d, want %d", st.Uid, g.markerUID)
	}
	markerDev, err := g.fileDevice(f)
	if err != nil {
		return "", fmt.Errorf("cannot read the device it lives on: %w", err)
	}
	if markerDev != mountDev {
		return "", fmt.Errorf("lives on device %d, not on device %d that %s is, so it was bind-mounted in from elsewhere",
			markerDev, mountDev, g.mount)
	}
	if info.Size() > 4096 {
		return "", fmt.Errorf("is %d bytes, want at most 4096", info.Size())
	}
	buf := make([]byte, 4096)
	n, err := f.Read(buf)
	if err != nil && n == 0 {
		return "", err
	}
	line := strings.TrimSpace(strings.SplitN(string(buf[:n]), "\n", 2)[0])
	if line == "" {
		return "", errors.New("is empty")
	}
	return line, nil
}
