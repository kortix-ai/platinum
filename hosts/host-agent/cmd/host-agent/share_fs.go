package main

// Race-free file operations beneath a per-sandbox share root.
//
// The share dir is writable by the guest over virtio-fs while the host-agent
// operates on it as root outside any mount namespace. Any check-then-open on a
// path string is therefore a TOCTOU: the guest can swap a component for a
// symlink between the check and the op. Every helper here instead resolves
// relative to an fd of the share root, so the kernel enforces containment at the
// moment of the open:
//
//   - Linux: openat2(RESOLVE_BENEATH|RESOLVE_NO_MAGICLINKS). Symlinks that stay
//     inside the share still resolve; anything that would leave it fails EXDEV.
//   - Elsewhere (and on kernels without openat2): a component-by-component
//     openat(O_NOFOLLOW) walk that refuses every symlink.
//
// Mutations (mkdir, unlink, create) are done with the *at syscalls against a
// parent fd obtained the same way, and recursive deletes descend by fd with
// O_NOFOLLOW, so no step ever re-walks a guest-controlled path string.

import (
	"errors"
	"io/fs"
	"os"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// errShareEscape means the path, as it exists right now, leaves the share root.
var errShareEscape = errors.New("path escapes share root (symlink)")

// shareComponents splits an already-Clean'd "/a/b/c" into ["a","b","c"].
// The root ("/") yields an empty slice.
func shareComponents(clean string) []string {
	trimmed := strings.Trim(clean, "/")
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

// openShareRoot opens the share root directory itself. The root path is built
// by the host-agent (dataRoot/vms/<sbx>/share), never by the guest, so opening
// it by path is fine; O_NOFOLLOW still refuses a root that is itself a symlink.
func openShareRoot(shareRoot string) (int, error) {
	fd, err := unix.Open(shareRoot, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: shareRoot, Err: err}
	}
	return fd, nil
}

// openBeneath opens comps (relative to rootFd) with flags, never resolving
// outside rootFd. An empty comps opens the root itself.
func openBeneath(rootFd int, comps []string, flags int, mode uint32) (int, error) {
	flags |= unix.O_CLOEXEC
	rel := "."
	if len(comps) > 0 {
		rel = strings.Join(comps, "/")
	}
	fd, err := openat2Beneath(rootFd, rel, flags, mode)
	if err == nil {
		return fd, nil
	}
	if !errors.Is(err, errNoOpenat2) {
		return -1, mapBeneathErr(rel, err)
	}
	return openNoFollowWalk(rootFd, comps, flags, mode)
}

// openNoFollowWalk is the portable fallback: open each directory component with
// O_NOFOLLOW relative to the previous one, so a symlink anywhere in the path is
// refused rather than followed.
func openNoFollowWalk(rootFd int, comps []string, flags int, mode uint32) (int, error) {
	if len(comps) == 0 {
		fd, err := unix.Openat(rootFd, ".", flags, mode)
		if err != nil {
			return -1, &os.PathError{Op: "open", Path: ".", Err: err}
		}
		return fd, nil
	}
	dir := rootFd
	closeDir := func() {
		if dir != rootFd {
			unix.Close(dir)
		}
	}
	defer closeDir()
	for i, c := range comps {
		last := i == len(comps)-1
		f := unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
		var m uint32
		if last {
			f = flags | unix.O_NOFOLLOW
			m = mode
		}
		next, err := unix.Openat(dir, c, f, m)
		if err != nil {
			var st unix.Stat_t
			if unix.Fstatat(dir, c, &st, unix.AT_SYMLINK_NOFOLLOW) == nil && st.Mode&unix.S_IFMT == unix.S_IFLNK {
				return -1, errShareEscape
			}
			return -1, &os.PathError{Op: "open", Path: strings.Join(comps[:i+1], "/"), Err: err}
		}
		if last {
			return next, nil
		}
		closeDir()
		dir = next
	}
	return -1, errShareEscape // unreachable: loop always returns on the last component
}

func mapBeneathErr(rel string, err error) error {
	if errors.Is(err, unix.EXDEV) || errors.Is(err, unix.ELOOP) {
		return errShareEscape
	}
	return &os.PathError{Op: "open", Path: rel, Err: err}
}

// mkdirAllBeneath is os.MkdirAll for comps under rootFd. Each level is created
// with mkdirat against a parent fd resolved beneath the root.
func mkdirAllBeneath(rootFd int, comps []string, perm uint32) error {
	for i := range comps {
		parent, err := openBeneath(rootFd, comps[:i], unix.O_RDONLY|unix.O_DIRECTORY, 0)
		if err != nil {
			return err
		}
		err = unix.Mkdirat(parent, comps[i], perm)
		unix.Close(parent)
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return &os.PathError{Op: "mkdir", Path: strings.Join(comps[:i+1], "/"), Err: err}
		}
	}
	// Like os.MkdirAll: the final path must now be a directory (an existing
	// file there is an error).
	fd, err := openBeneath(rootFd, comps, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	unix.Close(fd)
	return nil
}

// removeBeneath is os.Remove for a non-root path: unlink, or rmdir if it is an
// (empty) directory. The final component is never followed.
func removeBeneath(rootFd int, comps []string) error {
	parent, err := openBeneath(rootFd, comps[:len(comps)-1], unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer unix.Close(parent)
	name := comps[len(comps)-1]
	e := unix.Unlinkat(parent, name, 0)
	if e == nil {
		return nil
	}
	e2 := unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
	if e2 == nil {
		return nil
	}
	// Report the more meaningful of the two errors, as os.Remove does.
	if !errors.Is(e2, unix.ENOTDIR) {
		e = e2
	}
	return &os.PathError{Op: "remove", Path: strings.Join(comps, "/"), Err: e}
}

// removeAllBeneath is os.RemoveAll for a non-root path. A missing path is not
// an error. Descent is by fd with O_NOFOLLOW, so a symlink is removed, never
// traversed.
func removeAllBeneath(rootFd int, comps []string) error {
	parent, err := openBeneath(rootFd, comps[:len(comps)-1], unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	defer unix.Close(parent)
	if err := removeAllAt(parent, comps[len(comps)-1]); err != nil {
		return &os.PathError{Op: "unlinkat", Path: strings.Join(comps, "/"), Err: err}
	}
	return nil
}

func removeAllAt(parent int, name string) error {
	err := unix.Unlinkat(parent, name, 0)
	if err == nil || errors.Is(err, unix.ENOENT) {
		return nil
	}
	if !errors.Is(err, unix.EISDIR) && !errors.Is(err, unix.EPERM) {
		return err
	}
	unlinkErr := err
	// A directory: empty it by fd, then rmdir it. O_NOFOLLOW means a
	// directory swapped for a symlink here fails instead of being traversed.
	// Retry the drain if something was added concurrently (ENOTEMPTY).
	for attempt := 0; ; attempt++ {
		dfd, err := unix.Openat(parent, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		if err != nil {
			switch {
			case errors.Is(err, unix.ENOENT):
				return nil
			case errors.Is(err, unix.ENOTDIR):
				return unlinkErr // not a directory after all: the unlink error is the real one
			}
			return err
		}
		if err := drainDirFd(dfd, name); err != nil {
			return err
		}
		err = unix.Unlinkat(parent, name, unix.AT_REMOVEDIR)
		if err == nil || errors.Is(err, unix.ENOENT) {
			return nil
		}
		if (!errors.Is(err, unix.ENOTEMPTY) && !errors.Is(err, unix.EEXIST)) || attempt >= 4 {
			return err
		}
	}
}

// drainDirFd removes every entry of the directory open at dfd, then closes it.
func drainDirFd(dfd int, name string) error {
	d := os.NewFile(uintptr(dfd), name)
	defer d.Close()
	for {
		names, rerr := d.Readdirnames(256)
		for _, n := range names {
			if err := removeAllAt(dfd, n); err != nil {
				return err
			}
		}
		if rerr != nil || len(names) == 0 {
			return nil
		}
	}
}

// shareStat is the subset of file metadata the share API returns.
type shareStat struct {
	Size  int64
	Mode  fs.FileMode
	Mtime time.Time
}

func (s shareStat) IsDir() bool { return s.Mode.IsDir() }

func shareStatFrom(st *unix.Stat_t) shareStat {
	return shareStat{
		Size:  st.Size,
		Mode:  fileModeFromUnix(uint32(st.Mode)),
		Mtime: time.Unix(int64(st.Mtim.Sec), int64(st.Mtim.Nsec)),
	}
}

// fileModeFromUnix mirrors the os package's st_mode -> fs.FileMode mapping.
func fileModeFromUnix(m uint32) fs.FileMode {
	mode := fs.FileMode(m & 0o777)
	switch m & unix.S_IFMT {
	case unix.S_IFBLK:
		mode |= fs.ModeDevice
	case unix.S_IFCHR:
		mode |= fs.ModeDevice | fs.ModeCharDevice
	case unix.S_IFDIR:
		mode |= fs.ModeDir
	case unix.S_IFIFO:
		mode |= fs.ModeNamedPipe
	case unix.S_IFLNK:
		mode |= fs.ModeSymlink
	case unix.S_IFSOCK:
		mode |= fs.ModeSocket
	}
	if m&unix.S_ISGID != 0 {
		mode |= fs.ModeSetgid
	}
	if m&unix.S_ISUID != 0 {
		mode |= fs.ModeSetuid
	}
	if m&unix.S_ISVTX != 0 {
		mode |= fs.ModeSticky
	}
	return mode
}

// statBeneath is os.Stat (follows an in-share final symlink) beneath rootFd.
func statBeneath(rootFd int, comps []string) (shareStat, error) {
	fd, err := openBeneath(rootFd, comps, statOpenFlags, 0)
	if err != nil {
		return shareStat{}, err
	}
	defer unix.Close(fd)
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return shareStat{}, &os.PathError{Op: "stat", Path: strings.Join(comps, "/"), Err: err}
	}
	return shareStatFrom(&st), nil
}

type shareDirEntry struct {
	Name string
	shareStat
}

// listBeneath is os.ReadDir + DirEntry.Info (lstat) beneath rootFd, sorted by
// name. Entry metadata is read with fstatat against the directory fd, so it can
// never describe a file outside the share.
func listBeneath(rootFd int, comps []string) ([]shareDirEntry, error) {
	fd, err := openBeneath(rootFd, comps, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	d := os.NewFile(uintptr(fd), strings.Join(comps, "/"))
	defer d.Close()
	names, err := d.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	sort.Strings(names)
	out := make([]shareDirEntry, 0, len(names))
	for _, n := range names {
		var st unix.Stat_t
		if unix.Fstatat(fd, n, &st, unix.AT_SYMLINK_NOFOLLOW) != nil {
			continue // raced with a delete; os.ReadDir callers skipped these too
		}
		out = append(out, shareDirEntry{Name: n, shareStat: shareStatFrom(&st)})
	}
	return out, nil
}
