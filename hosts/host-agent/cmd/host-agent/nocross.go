package main

// A recursive delete that cannot leave its own filesystem.
//
// PROD 2026-10-21, node-4 (51.158.248.124). The host's /dev fell from ~219
// entries to 11 in one GC tick, and every hour after that the nodes the agent
// re-created (kvm, net/tun, null, zero, random, urandom) vanished again. The
// chain, read off the host:
//
//	10-20 21:44:31  a template build's template-from-docker.sh makes
//	          build-tmp/tmp.JwGp5wplsg and, for its chroot apt step,
//	                `mount --bind /dev "$rfs/dev"` (plus proc and sysfs) in
//	                the host's ROOT mount namespace.
//	10-20 22:29:56  the agent SIGKILLs the build at its 45 min active
//	                ceiling. A SIGKILLed bash runs no EXIT trap, so nothing
//	                unmounts: the host /dev stays bind-mounted at
//	                build-tmp/tmp.JwGp5wplsg/rfs/dev.
//	10-21 03:46:31  the dir is past buildScratchGrace (6 h). The hourly
//	                reapBuildScratch os.RemoveAll's it, which walks INTO
//	                rfs/dev and unlinks every device node of the host's
//	                devtmpfs, then reports (03:49:13) "unlinkat
//	                .../rfs/dev/mqueue: device or resource busy".
//	every :46       the dir can never be removed (rfs/dev is still a mount
//	                point), so each hourly GC repeats the walk and deletes
//	                whatever was re-created since.
//
// `mount --make-rslave` on the bind (the 2026-07-22 fix) does not help: it only
// stops MOUNT EVENTS from propagating. An unlink through a bind mount is an
// unlink on the bound filesystem itself, the same superblock as /dev.
//
// removeAllNoCross is the guard: os.RemoveAll's contract, except that it never
// descends into, and never deletes anything on, a filesystem other than the one
// holding path's parent. A directory that is a mount point (any mount, a bind of
// the same filesystem included, through openat2 RESOLVE_NO_XDEV on Linux) is
// refused with errCrossesMount, and everything else it can reach is still
// removed, so a caller that retries does not delete through it either.
// detachMountsUnder (Linux) is the repair for the case it refuses: lazily
// unmount what a dead process left behind, then remove.

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

// errCrossesMount marks the part of a tree removeAllNoCross refused to enter
// because it is another mount.
var errCrossesMount = errors.New("is a mount point: refusing to delete across a filesystem boundary")

// removeAllNoCross removes path and everything under it without ever crossing
// into another mount. A missing path is not an error (as os.RemoveAll). It
// returns the first error met, an *os.PathError wrapping errCrossesMount for a
// refused mount point, after removing everything else it could.
func removeAllNoCross(path string) error {
	if path == "" {
		return nil
	}
	clean := filepath.Clean(path)
	if !filepath.IsAbs(clean) || clean == "/" {
		return fmt.Errorf("removeAllNoCross: refusing %q (needs an absolute path below /)", path)
	}
	parent := filepath.Dir(clean)
	pfd, err := unix.Open(parent, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		return &os.PathError{Op: "open", Path: parent, Err: err}
	}
	defer unix.Close(pfd)
	var st unix.Stat_t
	if err := unix.Fstat(pfd, &st); err != nil {
		return &os.PathError{Op: "fstat", Path: parent, Err: err}
	}
	return removeAtNoCross(pfd, filepath.Base(clean), uint64(st.Dev), clean)
}

// removeAtNoCross removes the entry name of the directory dirfd, which lies on
// the filesystem dev. Every operation is relative to an fd the walk itself
// opened, so a rename or a symlink swapped in mid-walk cannot steer it
// elsewhere: a symlink is unlinked, never followed.
func removeAtNoCross(dirfd int, name string, dev uint64, path string) error {
	var st unix.Stat_t
	if err := unix.Fstatat(dirfd, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		return &os.PathError{Op: "fstatat", Path: path, Err: err}
	}
	if uint32(st.Mode)&unix.S_IFMT != unix.S_IFDIR {
		if err := unix.Unlinkat(dirfd, name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return &os.PathError{Op: "unlinkat", Path: path, Err: err}
		}
		return nil
	}
	if uint64(st.Dev) != dev {
		return &os.PathError{Op: "remove", Path: path, Err: errCrossesMount}
	}
	var firstErr error
	keep := func(err error) {
		if err != nil && firstErr == nil {
			firstErr = err
		}
	}
	// Up to three passes: names are listed in full before any is deleted (no
	// unlink can disturb the listing), and a pass that leaves the directory
	// non-empty because something was created meanwhile gets another.
	for pass := 0; ; pass++ {
		d, err := listDirNoCross(dirfd, name, dev, path)
		if err != nil {
			if !errors.Is(err, unix.ENOENT) {
				keep(err)
			}
			return firstErr
		}
		for _, n := range d.names {
			keep(removeAtNoCross(d.fd, n, dev, filepath.Join(path, n)))
		}
		d.close()
		if firstErr != nil {
			// Something below is refused or failed: the directory cannot be
			// empty, so do not try to remove it.
			return firstErr
		}
		err = unix.Unlinkat(dirfd, name, unix.AT_REMOVEDIR)
		if err == nil || errors.Is(err, unix.ENOENT) {
			return nil
		}
		refill := errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST)
		if !refill || pass == 2 {
			// EBUSY is a mount point the checks above could not see (a bind
			// of this same filesystem, off Linux): it is left in place.
			return &os.PathError{Op: "unlinkat", Path: path, Err: err}
		}
	}
}

// dirNames is a directory's entry names plus the fd they were read from, held
// open so the entries are removed relative to that very directory.
type dirNames struct {
	fd    int
	f     *os.File
	names []string
}

func (d dirNames) close() { _ = d.f.Close() }

// listDirNoCross opens dirfd/name as a directory on dev and lists it. A mount
// point is refused (errCrossesMount) before anything in it is read.
func listDirNoCross(dirfd int, name string, dev uint64, path string) (dirNames, error) {
	fd, err := openDirNoCross(dirfd, name)
	if err != nil {
		if errors.Is(err, unix.EXDEV) {
			return dirNames{}, &os.PathError{Op: "remove", Path: path, Err: errCrossesMount}
		}
		return dirNames{}, &os.PathError{Op: "openat", Path: path, Err: err}
	}
	f := os.NewFile(uintptr(fd), path)
	// Re-check on the fd itself: the fstatat before the open raced with it.
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		_ = f.Close()
		return dirNames{}, &os.PathError{Op: "fstat", Path: path, Err: err}
	}
	if uint64(st.Dev) != dev {
		_ = f.Close()
		return dirNames{}, &os.PathError{Op: "remove", Path: path, Err: errCrossesMount}
	}
	names, err := f.Readdirnames(-1)
	if err != nil && err != io.EOF {
		_ = f.Close()
		return dirNames{}, &os.PathError{Op: "readdir", Path: path, Err: err}
	}
	return dirNames{fd: fd, f: f, names: names}, nil
}

// mountTargetsUnder returns every mount point listed in a mountinfo-format
// file that is dir or lies beneath it, deepest first (so detaching them in
// order never detaches a parent before its children). A mount stacked several
// times on one point is listed once per mount.
func mountTargetsUnder(mountinfo, dir string) ([]string, error) {
	b, err := os.ReadFile(mountinfo)
	if err != nil {
		return nil, err
	}
	dir = filepath.Clean(dir)
	var out []string
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		target := unescapeMountInfo(f[4])
		if target == dir || strings.HasPrefix(target, dir+"/") {
			out = append(out, target)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return strings.Count(out[i], "/") > strings.Count(out[j], "/")
	})
	return out, nil
}
