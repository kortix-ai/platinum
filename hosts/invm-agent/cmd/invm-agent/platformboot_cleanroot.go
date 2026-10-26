package main

// Clean root: every cold boot through the platform initramfs hands the disk's
// init a /run that is empty except for what the image itself put there, and a
// root disk without the pid and lock files of the boot before.
//
// Why: a sandbox's root disk persists across stop/start, restore and fork, and
// most images keep /run on that disk (Docker never mounts a tmpfs there). The
// pid files of the last boot then outlive it: dockerd refuses to start when
// /var/run/docker.pid names a pid that a new process happens to hold, Xvfb
// when /tmp/.X99-lock does, and so on. A real Linux machine starts every boot
// with an empty /run tmpfs; so does a platform boot now.
//
// What it does, on the new root before the hand-off (prepareCleanRoot):
//
//  1. When the kernel's boot id differs from /var/lib/pt/last-boot-id, it
//     removes the stale pid and lock files (platformBootStaleFiles) from the
//     disk itself, so they are gone even if the tmpfs cannot be mounted.
//  2. It mounts a tmpfs on /run (or where a /run symlink points), keeping a
//     /var/run -> /run symlink as it is. The disk's /run directories and
//     symlinks are recreated in it with their modes and owners (an image that
//     ran `mkdir /run/sshd` or `/run/postgresql` at build time still has them),
//     but nothing s6-overlay or the agent owns: those are made at runtime.
//  3. It writes /run/pt/boot.json {boot_id, reason, contract} for the guest's
//     own tooling, and records the boot id in /var/lib/pt/last-boot-id.
//
// A read-only root gets the tmpfs and boot.json only.

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

// platformBootContract is the clean-root contract a booted guest can read from
// /run/pt/boot.json. Bump it when what the platform boot owns changes.
const platformBootContract = 1

const (
	platformBootIDPath   = "/proc/sys/kernel/random/boot_id"
	platformLastBootID   = "/var/lib/pt/last-boot-id"
	platformBootJSONDir  = "/run/pt"
	platformBootJSONName = "boot.json"
)

// Why the boot record says this boot happened, as far as the initramfs knows.
const (
	bootReasonFirst   = "first-boot"      // no boot id recorded on this disk
	bootReasonReboot  = "reboot"          // a different kernel boot wrote the last one
	bootReasonSame    = "same-boot"       // this boot already ran the clean root
	bootReasonUnknown = "boot-id-unknown" // the kernel's boot id could not be read
)

// platformBootStaleFiles are what a boot leaves behind that a later boot must
// not find. Wildcards only in the last element; each pattern is resolved
// inside the root (symlinks included), and only regular files are removed.
// /run's own entries go with the tmpfs; these are for a disk-backed /var/run,
// /var/lock and /tmp, and for the disk under the tmpfs.
var platformBootStaleFiles = []string{
	"/run/*.pid",
	"/run/*.lock",
	"/run/lock/*",
	"/var/run/*.pid",
	"/var/run/*.lock",
	"/var/run/docker.pid",
	"/var/run/docker/containerd/containerd.pid",
	"/var/run/containerd/containerd.pid",
	"/var/lock/*",
	"/tmp/.X*-lock",
	// s6-overlay's envdir holds the env secrets pt-apply-env wrote. The tmpfs
	// would hide the disk's copy where snapscrub's scrub_env (which skips a
	// tmpfs envdir) can no longer reach it, and a scrubbed snapshot would then
	// carry the secrets to every clone's disk. s6-overlay rebuilds the envdir
	// at every start and pt-apply-env rewrites it, so nothing needs the old one.
	"/run/s6/container_environment/*",
}

// runSkeletonSkip names the top-level /run entries never recreated in the new
// tmpfs: s6-overlay builds its own tree there at boot (and refuses or misbehaves
// on a stale one), the agent makes its own state under pt, pt-vol and
// platinum, and dockerd and containerd keep per-container state under docker
// and containerd (an empty task dir from the last boot only makes containerd
// run a shim delete for it at start).
func runSkeletonSkip(name string) bool {
	switch {
	case name == "docker" || name == "containerd":
		return true
	case name == "s6" || strings.HasPrefix(name, "s6-") || strings.HasPrefix(name, "s6:"):
		return true
	case strings.HasPrefix(name, "s6-rc"):
		return true
	case name == "service" || name == "uncaught-logs":
		return true
	case name == "pt" || name == "pt-vol" || name == ".pt-vol" || name == "platinum":
		return true
	}
	return false
}

const (
	runSkeletonMaxDepth   = 4
	runSkeletonMaxEntries = 2048
)

// cleanRootEnv is everything prepareCleanRoot touches, so tests run it on a
// fake root without privileges.
type cleanRootEnv struct {
	root     string // the new root, /newroot in the initramfs
	bootID   string // "" when it could not be read
	readOnly bool
	// mountTmpfs mounts a fresh tmpfs at target (a host path).
	mountTmpfs func(target string, mode os.FileMode, uid, gid uint32) error
	logf       func(format string, a ...any)
}

type cleanRootResult struct {
	Reason   string
	RunDir   string   // the root-relative directory the tmpfs went on, "" if none
	RunTmpfs bool     // the tmpfs is mounted
	Removed  []string // root-relative paths of the stale files removed
	BootJSON bool     // /run/pt/boot.json was written
}

type platformBootRecord struct {
	BootID   string `json:"boot_id"`
	Reason   string `json:"reason"`
	Contract int    `json:"contract"`
}

// mountRunTmpfs is the guest's mountTmpfs: what a booted machine's /run is.
// Executable (s6-overlay runs scripts from /run), no suid or devices, and half
// of RAM at most; a tmpfs only takes what is written to it.
func mountRunTmpfs(target string, mode os.FileMode, uid, gid uint32) error {
	opts := fmt.Sprintf("mode=%04o,uid=%d,gid=%d,size=50%%", uint32(mode)&0o7777, uid, gid)
	return unix.Mount("tmpfs", target, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, opts)
}

func readBootID(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// prepareCleanRoot runs the clean root on e.root. It never fails the boot: a
// step that cannot run is logged and the boot goes on as before.
func prepareCleanRoot(e cleanRootEnv) cleanRootResult {
	logf := e.logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	var res cleanRootResult

	last := ""
	if p, err := resolveInRoot(e.root, platformLastBootID); err == nil {
		last = readBootID(p)
	}
	switch {
	case e.bootID == "":
		res.Reason = bootReasonUnknown
	case last == "":
		res.Reason = bootReasonFirst
	case last == e.bootID:
		res.Reason = bootReasonSame
	default:
		res.Reason = bootReasonReboot
	}

	// 1. Stale files, from the disk itself. The initramfs is always a new
	// boot, so an unreadable boot id still cleans.
	if !e.readOnly && res.Reason != bootReasonSame {
		res.Removed = removeStaleBootFiles(e.root, logf)
	}

	// 2. A fresh /run.
	res.RunDir, res.RunTmpfs = mountCleanRun(e, logf)

	// 3. The boot record, and the id for the next boot to compare against.
	if res.RunTmpfs || !e.readOnly {
		if err := writeBootRecord(e.root, platformBootRecord{BootID: e.bootID, Reason: res.Reason, Contract: platformBootContract}); err != nil {
			logf("boot record: %v", err)
		} else {
			res.BootJSON = true
		}
	}
	if !e.readOnly && e.bootID != "" && res.Reason != bootReasonSame {
		if err := writeLastBootID(e.root, e.bootID); err != nil {
			logf("last boot id: %v", err)
		}
	}
	return res
}

// removeStaleBootFiles removes every regular file platformBootStaleFiles names
// and returns their root-relative paths.
func removeStaleBootFiles(root string, logf func(string, ...any)) []string {
	var removed []string
	seen := map[string]bool{}
	for _, pat := range platformBootStaleFiles {
		dir, base := path.Split(pat)
		hostDir, err := resolveInRoot(root, dir)
		if err != nil {
			continue
		}
		entries, err := os.ReadDir(hostDir)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if ok, _ := path.Match(base, ent.Name()); !ok {
				continue
			}
			p := filepath.Join(hostDir, ent.Name())
			if seen[p] {
				continue
			}
			seen[p] = true
			var st unix.Stat_t
			if unix.Lstat(p, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
				continue
			}
			if err := unix.Unlink(p); err != nil {
				logf("remove %s: %v", rootRel(root, p), err)
				continue
			}
			removed = append(removed, rootRel(root, p))
		}
	}
	sort.Strings(removed)
	return removed
}

// mountCleanRun mounts the tmpfs on the root's /run, or on the directory a
// /run symlink points to inside the root. It returns that directory
// (root-relative) and whether the tmpfs is on it.
func mountCleanRun(e cleanRootEnv, logf func(string, ...any)) (string, bool) {
	if e.mountTmpfs == nil {
		return "", false
	}
	target, err := resolveInRoot(e.root, "/run")
	if err != nil {
		logf("/run: %v", err)
		return "", false
	}
	var st unix.Stat_t
	if err := unix.Stat(target, &st); err != nil {
		if e.readOnly || !os.IsNotExist(err) {
			logf("/run: %v", err)
			return "", false
		}
		if err := os.MkdirAll(target, 0o755); err != nil {
			logf("/run: %v", err)
			return "", false
		}
		if err := unix.Stat(target, &st); err != nil {
			logf("/run: %v", err)
			return "", false
		}
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR {
		logf("/run is not a directory; keeping it")
		return "", false
	}
	rel := rootRel(e.root, target)
	skel := readRunSkeleton(target)
	mode := os.FileMode(st.Mode & 0o7777)
	if mode == 0 {
		mode = 0o755
	}
	if err := e.mountTmpfs(target, mode, st.Uid, st.Gid); err != nil {
		logf("mount tmpfs on %s: %v; keeping the disk's", rel, err)
		return rel, false
	}
	for _, s := range skel {
		p := filepath.Join(target, s.rel)
		if s.link != "" {
			if err := os.Symlink(s.link, p); err == nil {
				_ = unix.Lchown(p, int(s.uid), int(s.gid))
			}
			continue
		}
		if err := os.Mkdir(p, s.mode.Perm()); err != nil {
			continue
		}
		_ = unix.Lchown(p, int(s.uid), int(s.gid))
		_ = unix.Chmod(p, uint32(s.mode&0o7777))
	}
	return rel, true
}

type runSkelEntry struct {
	rel      string // relative to /run
	link     string // symlink target, "" for a directory
	mode     os.FileMode
	uid, gid uint32
}

// readRunSkeleton lists the directories and symlinks under dir, breadth first
// (parents before children, and a deep runtime tree from the last boot cannot
// push a top-level image dir past runSkeletonMaxEntries), leaving out what
// runSkeletonSkip names at the top. Files, sockets and fifos are runtime state
// and stay behind on the disk.
func readRunSkeleton(dir string) []runSkelEntry {
	var out []runSkelEntry
	level := []string{""}
	for depth := 1; depth <= runSkeletonMaxDepth && len(level) > 0; depth++ {
		var next []string
		for _, rel := range level {
			entries, err := os.ReadDir(filepath.Join(dir, rel))
			if err != nil {
				continue
			}
			for _, ent := range entries {
				if len(out) >= runSkeletonMaxEntries {
					return out
				}
				if depth == 1 && runSkeletonSkip(ent.Name()) {
					continue
				}
				r := filepath.Join(rel, ent.Name())
				var st unix.Stat_t
				if unix.Lstat(filepath.Join(dir, r), &st) != nil {
					continue
				}
				switch st.Mode & unix.S_IFMT {
				case unix.S_IFDIR:
					out = append(out, runSkelEntry{rel: r, mode: os.FileMode(st.Mode & 0o7777), uid: st.Uid, gid: st.Gid})
					next = append(next, r)
				case unix.S_IFLNK:
					if t, err := os.Readlink(filepath.Join(dir, r)); err == nil {
						out = append(out, runSkelEntry{rel: r, link: t, uid: st.Uid, gid: st.Gid})
					}
				}
			}
		}
		level = next
	}
	return out
}

func writeBootRecord(root string, rec platformBootRecord) error {
	dir, err := resolveInRoot(root, platformBootJSONDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, platformBootJSONName), append(b, '\n'), 0o644, false)
}

func writeLastBootID(root, id string) error {
	dir, err := resolveInRoot(root, path.Dir(platformLastBootID))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(dir, path.Base(platformLastBootID)), []byte(id+"\n"), 0o644, true)
}

// writeFileAtomic writes p through a sibling temp file and a rename, with an
// fsync for a file that must survive a crash.
func writeFileAtomic(p string, data []byte, mode os.FileMode, durable bool) error {
	tmp := p + ".pt-boot"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if durable {
		if err := f.Sync(); err != nil {
			f.Close()
			os.Remove(tmp)
			return err
		}
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, p); err != nil {
		os.Remove(tmp)
		return err
	}
	if durable {
		fsyncDir(filepath.Dir(p))
	}
	return nil
}

// resolveInRoot maps the absolute guest path p to a host path under root,
// following symlinks as the guest would after the switch to root (an absolute
// target is relative to root, and ".." never leaves it). The last element may
// be missing; earlier ones must exist or be creatable later by the caller.
func resolveInRoot(root, p string) (string, error) {
	const maxLinks = 40
	links := 0
	resolved := "/" // guest path resolved so far
	rest := strings.Split(path.Clean("/"+p), "/")
	for len(rest) > 0 {
		name := rest[0]
		rest = rest[1:]
		switch name {
		case "", ".":
			continue
		case "..":
			resolved = path.Dir(resolved)
			continue
		}
		next := path.Join(resolved, name)
		host := filepath.Join(root, next)
		fi, err := os.Lstat(host)
		if err != nil {
			if os.IsNotExist(err) {
				// Missing: kept as a plain name, and the walk goes on. Taking the
				// rest literally would let a guest symlink "x/../y" reach a "y"
				// that is itself a symlink without resolving it.
				resolved = next
				continue
			}
			return "", err
		}
		if fi.Mode()&os.ModeSymlink == 0 {
			resolved = next
			continue
		}
		if links++; links > maxLinks {
			return "", fmt.Errorf("%s: too many symlinks", p)
		}
		target, err := os.Readlink(host)
		if err != nil {
			return "", err
		}
		if strings.HasPrefix(target, "/") {
			resolved = "/"
		}
		rest = append(strings.Split(target, "/"), rest...)
	}
	return filepath.Join(root, resolved), nil
}

func rootRel(root, host string) string {
	r, err := filepath.Rel(root, host)
	if err != nil {
		return host
	}
	return "/" + filepath.ToSlash(r)
}
