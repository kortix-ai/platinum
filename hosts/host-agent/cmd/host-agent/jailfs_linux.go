//go:build linux

package main

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/unix"
)

const jailResolveFlags = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS

// openInJail opens rel beneath jailDir without following symlinks or escaping
// jailDir. Both jailDir and every intermediate component of rel are resolved
// with O_NOFOLLOW / openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS|RESOLVE_NO_MAGICLINKS).
func openInJail(jailDir, rel string, flags uint64, mode uint32) (*os.File, error) {
	if jailDir == "" || rel == "" || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("jailfs: invalid path (%q, %q)", jailDir, rel)
	}
	dirfd, err := unix.Open(jailDir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer unix.Close(dirfd)

	how := &unix.OpenHow{
		Flags:   flags | unix.O_CLOEXEC,
		Mode:    uint64(mode),
		Resolve: jailResolveFlags,
	}
	fd, err := unix.Openat2(dirfd, rel, how)
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
		// Pre-5.6 kernel or restrictive seccomp: require single clean segment and O_NOFOLLOW.
		if filepath.Base(rel) != rel || rel == "." || rel == ".." {
			return nil, fmt.Errorf("jailfs: nested path %q unsupported without openat2", rel)
		}
		fd, err = unix.Openat(dirfd, rel, int(flags|unix.O_NOFOLLOW|unix.O_CLOEXEC), mode)
	}
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), filepath.Join(jailDir, rel)), nil
}

// openRegularInJail opens rel inside jailDir and confirms the opened descriptor
// refers to a regular file (S_IFREG), never a symlink, FIFO, socket, or device.
func openRegularInJail(jailDir, rel string, flags uint64, mode uint32) (*os.File, error) {
	f, err := openInJail(jailDir, rel, flags|unix.O_NONBLOCK, mode)
	if err != nil {
		return nil, err
	}
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		f.Close()
		return nil, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		f.Close()
		return nil, fmt.Errorf("jailfs: %s is not a regular file", rel)
	}
	return f, nil
}

// verifyRegularInJail checks without following symlinks that rel beneath jailDir
// is a regular file.
func verifyRegularInJail(jailDir, rel string) error {
	f, err := openInJail(jailDir, rel, unix.O_PATH, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		return fmt.Errorf("jailfs: %s is not a regular file", rel)
	}
	return nil
}

// writeFileInJail creates or truncates a regular file strictly inside jailDir.
func writeFileInJail(jailDir, rel string, data []byte, perm uint32) error {
	f, err := openRegularInJail(jailDir, rel, unix.O_CREAT|unix.O_WRONLY|unix.O_TRUNC, perm)
	if err != nil {
		return err
	}
	if len(data) > 0 {
		if _, err := f.Write(data); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

// readFileInJailCapped reads up to maxBytes from a regular file strictly inside
// jailDir, refusing symlinks and special files.
func readFileInJailCapped(jailDir, rel string, maxBytes int64) ([]byte, error) {
	f, err := openRegularInJail(jailDir, rel, unix.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

// truncateRegularInJail resizes a regular file strictly inside jailDir using
// ftruncate on a symlink-verified descriptor (no fork+exec).
func truncateRegularInJail(jailDir, rel string, size int64) error {
	f, err := openRegularInJail(jailDir, rel, unix.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Ftruncate(int(f.Fd()), size)
}

// verifySocketInJail verifies without following symlinks that name beneath
// jailDir is a Unix domain socket (S_IFSOCK).
func verifySocketInJail(jailDir, name string) error {
	f, err := openInJail(jailDir, name, unix.O_PATH, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFSOCK {
		return fmt.Errorf("jailfs: %s is not a socket", name)
	}
	return nil
}

// fchownChmodSocketInJail atomically verifies that name inside jailDir is a
// non-symlink Unix socket and applies gid + mode directly to the pinned inode
// via Fchownat(AT_EMPTY_PATH) and /proc/self/fd/<fd>, never following symlinks.
func fchownChmodSocketInJail(jailDir, name string, gid int, mode uint32) error {
	f, err := openInJail(jailDir, name, unix.O_PATH, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	fd := int(f.Fd())
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFSOCK {
		return fmt.Errorf("jailfs: %s is not a socket", name)
	}
	if err := unix.Fchownat(fd, "", -1, gid, unix.AT_EMPTY_PATH); err != nil {
		return err
	}
	return unix.Fchmodat(unix.AT_FDCWD, "/proc/self/fd/"+strconv.Itoa(fd), mode, 0)
}

// verifyUnixPeerUID checks SO_PEERCRED on a connected Unix socket when
// expectedUID >= 0, rejecting connections redirected to a peer running under
// another UID.
func verifyUnixPeerUID(conn net.Conn, expectedUID int) error {
	if expectedUID < 0 {
		return nil
	}
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return nil
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return err
	}
	if credErr != nil {
		return credErr
	}
	if int(cred.Uid) != expectedUID {
		return fmt.Errorf("jailfs: unix peer uid %d != expected %d", cred.Uid, expectedUID)
	}
	return nil
}
