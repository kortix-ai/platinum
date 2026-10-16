package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// Volume sync writes into a mount that processes in this guest change while
// the host works: a directory on the way to the target can be swapped for a
// symlink between the host's checks and the write, which would land the file
// (with the volume's bytes, as root) anywhere in the guest. A request that
// names its mount (req.Root) resolves every directory beneath that mount and
// never follows a symlink; the leaf is opened, created and renamed relative to
// the directory it resolved. A request without Root (the files API) keeps
// plain path semantics.

// beneathRel returns p relative to root ("" for root itself). Both must be
// absolute and clean, and p must be root or lie under it.
func beneathRel(root, p string) (string, error) {
	if !filepath.IsAbs(root) || filepath.Clean(root) != root || !filepath.IsAbs(p) || filepath.Clean(p) != p {
		return "", fmt.Errorf("bad path %q under %q", p, root)
	}
	if p == root {
		return "", nil
	}
	if root == "/" {
		return p[1:], nil
	}
	if !strings.HasPrefix(p, root+"/") {
		return "", fmt.Errorf("path %q is not under %q", p, root)
	}
	return p[len(root)+1:], nil
}

// openDirBeneath opens dir (root or under it) as an O_PATH directory fd
// without following a symlink anywhere below root: openat2 with
// RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS, or, on a kernel without openat2, one
// O_NOFOLLOW openat per component. mk creates missing directories (0755).
func openDirBeneath(root, dir string, mk bool) (int, error) {
	rel, err := beneathRel(root, dir)
	if err != nil {
		return -1, err
	}
	const dflags = unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC
	rfd, err := unix.Open(root, dflags, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: root, Err: err}
	}
	if rel == "" {
		return rfd, nil
	}
	fd, err := -1, error(unix.ENOSYS)
	if !forceOpenat2Fallback {
		fd, err = unix.Openat2(rfd, rel, &unix.OpenHow{Flags: dflags,
			Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS})
	}
	if err == nil {
		unix.Close(rfd)
		return fd, nil
	}
	if !errors.Is(err, unix.ENOSYS) && !(mk && errors.Is(err, unix.ENOENT)) {
		unix.Close(rfd)
		return -1, &os.PathError{Op: "resolve", Path: dir, Err: err}
	}
	// No openat2, or directories to create: walk it one component at a
	// time, each relative to the fd of the one before.
	fd = rfd
	for _, c := range strings.Split(rel, "/") {
		nfd, err := unix.Openat(fd, c, dflags|unix.O_NOFOLLOW, 0)
		if errors.Is(err, unix.ENOENT) && mk {
			if err = unix.Mkdirat(fd, c, 0o755); err == nil || errors.Is(err, unix.EEXIST) {
				nfd, err = unix.Openat(fd, c, dflags|unix.O_NOFOLLOW, 0)
			}
		}
		unix.Close(fd)
		if err != nil {
			return -1, &os.PathError{Op: "resolve", Path: dir, Err: err}
		}
		fd = nfd
	}
	return fd, nil
}

// forceOpenat2Fallback takes the per-component walk (tests).
var forceOpenat2Fallback bool

// leafDir runs file operations on the entries of one directory: by path when
// fd < 0 (no Root given), else relative to a directory fd from
// openDirBeneath, never following a symlink at the leaf.
type leafDir struct{ fd int }

func plainDir() leafDir { return leafDir{fd: -1} }

// beneathDir resolves the directory holding path beneath root.
func beneathDir(root, path string, mk bool) (leafDir, error) {
	fd, err := openDirBeneath(root, filepathDir(path), mk)
	if err != nil {
		return leafDir{}, err
	}
	return leafDir{fd: fd}, nil
}

func (d leafDir) close() {
	if d.fd >= 0 {
		unix.Close(d.fd)
	}
}

func (d leafDir) open(path string, flags int, mode os.FileMode) (*os.File, error) {
	if d.fd < 0 {
		return os.OpenFile(path, flags, mode)
	}
	fd, err := unix.Openat(d.fd, filepath.Base(path), flags|unix.O_NOFOLLOW|unix.O_CLOEXEC, uint32(mode.Perm()))
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

func (d leafDir) rename(from, to string) error {
	if d.fd < 0 {
		return os.Rename(from, to)
	}
	if err := unix.Renameat(d.fd, filepath.Base(from), d.fd, filepath.Base(to)); err != nil {
		return &os.LinkError{Op: "rename", Old: from, New: to, Err: err}
	}
	return nil
}

func (d leafDir) remove(path string) error {
	if d.fd < 0 {
		return os.Remove(path)
	}
	if err := unix.Unlinkat(d.fd, filepath.Base(path), 0); err != nil {
		return &os.PathError{Op: "remove", Path: path, Err: err}
	}
	return nil
}
