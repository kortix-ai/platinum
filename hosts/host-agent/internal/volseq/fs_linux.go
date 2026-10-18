//go:build linux

package volseq

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

// HostFS is FS on a directory of this host: every path is resolved beneath
// the root without following a symlink or crossing a mount, as the guest
// agent and the replica's native verbs do (vol_replica_local.go), so a
// tenant's symlink can never point a read or a write outside the replica.
//
// A copy is not fsynced unless Sync is set, and on a node replica it must
// not be. An fsync makes nothing more durable there: vold acknowledges a
// flush at once (the volume's durability is its S3 commit). A daemon or
// agent restart keeps the host's page cache, so a renamed copy is whole.
// A host reboot discards the replica's uncommitted state altogether: vold
// drops a mount from an earlier boot, and the replica reopens at its
// committed head under a new epoch. The fsync only waited for the copy to
// be written back through ublk and vold to disk, which took 100-200 ms
// under load on Development and was all of the stream's p99. The cursor is
// kept in step with that: FileCursors is stamped with the boot it was
// written in, and an applier's cursor is keyed by the replica's epoch, so
// no persisted cursor ever claims a copy the replica lost.
type HostFS struct {
	Root string
	// Sync: fsync each copy before its rename (tests, and a filesystem
	// whose own crash keeps state, which no node replica's is).
	Sync bool
}

const resolve = unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_XDEV

func clean(p string) (string, error) {
	if p == "" || strings.HasPrefix(p, "/") || path.Clean(p) != p || p == "." || p == ".." || strings.HasPrefix(p, "../") {
		return "", fmt.Errorf("volseq: bad path %q", p)
	}
	return p, nil
}

// dir opens p's parent as an O_PATH directory fd, and returns p's name.
func (f HostFS) dir(p string) (int, string, error) {
	p, err := clean(p)
	if err != nil {
		return -1, "", err
	}
	rfd, err := unix.Open(f.Root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, "", err
	}
	d, name := path.Split(p)
	d = strings.TrimSuffix(d, "/")
	if d == "" {
		return rfd, name, nil
	}
	fd, err := unix.Openat2(rfd, d, &unix.OpenHow{Flags: unix.O_PATH | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: resolve})
	unix.Close(rfd)
	if err != nil {
		return -1, "", err
	}
	return fd, name, nil
}

func statOf(st *unix.Stat_t) Stat {
	return Stat{Exists: true, Type: st.Mode & typeMask, Mode: st.Mode, UID: st.Uid, GID: st.Gid, Size: st.Size,
		Ino: st.Ino, Dev: uint64(st.Dev), Nlink: uint64(st.Nlink),
		MtimeNs: st.Mtim.Sec*1e9 + st.Mtim.Nsec, CtimeNs: st.Ctim.Sec*1e9 + st.Ctim.Nsec}
}

func absent(err error) bool {
	return errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR)
}

func (f HostFS) lstatAt(dfd int, name string) (Stat, error) {
	var st unix.Stat_t
	if err := unix.Fstatat(dfd, name, &st, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if absent(err) {
			return Stat{}, nil
		}
		return Stat{}, err
	}
	return statOf(&st), nil
}

func (f HostFS) Lstat(p string) (Stat, error) {
	dfd, name, err := f.dir(p)
	if err != nil {
		if absent(err) {
			return Stat{}, nil
		}
		return Stat{}, err
	}
	defer unix.Close(dfd)
	return f.lstatAt(dfd, name)
}

func (f HostFS) ReadFile(p string, max int64) ([]byte, Stat, error) {
	dfd, name, err := f.dir(p)
	if err != nil {
		return nil, Stat{}, err
	}
	defer unix.Close(dfd)
	fd, err := unix.Openat(dfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC|unix.O_NOATIME, 0)
	if errors.Is(err, unix.EPERM) { // O_NOATIME on a file this process does not own
		fd, err = unix.Openat(dfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	}
	if err != nil {
		return nil, Stat{}, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, Stat{}, err
	}
	before := statOf(&st)
	if !before.IsReg() {
		return nil, before, fmt.Errorf("volseq: %s is not a regular file", p)
	}
	if before.Size > max {
		return nil, before, fmt.Errorf("volseq: %s is over %d bytes", p, max)
	}
	data := make([]byte, before.Size, before.Size+1)
	n, err := io.ReadFull(file, data)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, before, err
	}
	// One more byte would mean it grew: read past the size.
	var extra [1]byte
	m, _ := file.Read(extra[:])
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, before, err
	}
	after := statOf(&st)
	if int64(n) != before.Size || m != 0 || !before.Same(after) || before.CtimeNs != after.CtimeNs {
		return nil, after, ErrChanged
	}
	return data, after, nil
}

func (f HostFS) Children(p string) ([]string, error) {
	p, err := clean(p)
	if err != nil {
		return nil, err
	}
	rfd, err := unix.Open(f.Root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	fd, err := unix.Openat2(rfd, p, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: resolve})
	unix.Close(rfd)
	if err != nil {
		return nil, err
	}
	d := os.NewFile(uintptr(fd), p)
	defer d.Close()
	return d.Readdirnames(-1)
}

var tempN atomic.Uint64

// TempPrefix and TempSuffix make a name commits, merges and syncs ignore
// (volimg.IsTransient).
const (
	TempPrefix = ".pt-repl.seq"
	TempSuffix = ".tmp"
)

func tempName() string {
	return fmt.Sprintf("%s%x%04x%s", TempPrefix, time.Now().UnixNano(), tempN.Add(1)&0xffff, TempSuffix)
}

// setMeta gives the object open as fd (dfd/name) m's owner, mode and mtime.
// A process without CAP_CHOWN keeps its own owner (tests).
func setMeta(fd, dfd int, name string, m Meta) error {
	if err := unix.Fchown(fd, int(m.UID), int(m.GID)); err != nil && !errors.Is(err, unix.EPERM) {
		return err
	}
	if err := unix.Fchmod(fd, m.Mode&0o7777); err != nil {
		return err
	}
	ts := []unix.Timespec{{Nsec: unix.UTIME_OMIT}, unix.NsecToTimespec(m.MtimeNs)}
	return unix.UtimesNanoAt(dfd, name, ts, unix.AT_SYMLINK_NOFOLLOW)
}

func (f HostFS) WriteTemp(p string, data []byte, m Meta) (string, Stat, error) {
	dfd, _, err := f.dir(p)
	if err != nil {
		return "", Stat{}, err
	}
	defer unix.Close(dfd)
	name := tempName()
	fd, err := unix.Openat(dfd, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return "", Stat{}, err
	}
	file := os.NewFile(uintptr(fd), name)
	tmp := path.Join(path.Dir(p), name)
	if path.Dir(p) == "." {
		tmp = name
	}
	fail := func(err error) (string, Stat, error) {
		file.Close()
		_ = unix.Unlinkat(dfd, name, 0)
		return "", Stat{}, err
	}
	if _, err := file.Write(data); err != nil {
		return fail(err)
	}
	if err := setMeta(fd, dfd, name, m); err != nil {
		return fail(err)
	}
	if f.Sync {
		if err := unix.Fsync(fd); err != nil {
			return fail(err)
		}
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return fail(err)
	}
	file.Close()
	return tmp, statOf(&st), nil
}

func (f HostFS) RemoveTemp(tmp string) {
	dfd, name, err := f.dir(tmp)
	if err != nil {
		return
	}
	defer unix.Close(dfd)
	_ = unix.Unlinkat(dfd, name, 0)
}

// matches: what is at name is still expect (or still nothing).
func (f HostFS) matches(dfd int, name string, expect Stat) (bool, error) {
	cur, err := f.lstatAt(dfd, name)
	if err != nil {
		return false, err
	}
	if !expect.Exists {
		return !cur.Exists, nil
	}
	return cur.Same(expect), nil
}

func (f HostFS) RenameOver(tmp, p string, expect Stat) (bool, error) {
	if path.Dir(tmp) != path.Dir(p) {
		return false, fmt.Errorf("volseq: %s is not beside %s", tmp, p)
	}
	dfd, name, err := f.dir(p)
	if err != nil {
		return false, err
	}
	defer unix.Close(dfd)
	tname := path.Base(tmp)
	ok, err := f.matches(dfd, name, expect)
	if err != nil || !ok {
		_ = unix.Unlinkat(dfd, tname, 0)
		return false, err
	}
	if err := unix.Renameat(dfd, tname, dfd, name); err != nil {
		_ = unix.Unlinkat(dfd, tname, 0)
		return false, err
	}
	return true, nil
}

func (f HostFS) Unlink(p string, expect Stat) (bool, error) {
	dfd, name, err := f.dir(p)
	if err != nil {
		if absent(err) {
			return false, nil
		}
		return false, err
	}
	defer unix.Close(dfd)
	if ok, err := f.matches(dfd, name, expect); err != nil || !ok {
		return false, err
	}
	if err := unix.Unlinkat(dfd, name, 0); err != nil {
		if absent(err) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (f HostFS) Mkdir(p string, m Meta) (bool, Stat, error) {
	dfd, name, err := f.dir(p)
	if err != nil {
		if absent(err) {
			return false, Stat{}, nil
		}
		return false, Stat{}, err
	}
	defer unix.Close(dfd)
	if err := unix.Mkdirat(dfd, name, 0o700); err != nil {
		if errors.Is(err, unix.EEXIST) {
			return false, Stat{}, nil
		}
		return false, Stat{}, err
	}
	fd, err := unix.Openat(dfd, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return true, Stat{}, err
	}
	defer unix.Close(fd)
	if err := setMeta(fd, dfd, name, m); err != nil {
		return true, Stat{}, err
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return true, Stat{}, err
	}
	return true, statOf(&st), nil
}

func (f HostFS) Rmdir(p string, expect Stat) (bool, error) {
	dfd, name, err := f.dir(p)
	if err != nil {
		if absent(err) {
			return false, nil
		}
		return false, err
	}
	defer unix.Close(dfd)
	cur, err := f.lstatAt(dfd, name)
	if err != nil || !cur.IsDir() || cur.Ino != expect.Ino {
		return false, err
	}
	if err := unix.Unlinkat(dfd, name, unix.AT_REMOVEDIR); err != nil {
		if errors.Is(err, unix.ENOTEMPTY) || errors.Is(err, unix.EEXIST) || absent(err) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

// StatLine is a stat in the form the replica's syncs record and compare
// copies by: GNU stat's '%s|%i|%F|%y' as their jailed stat prints it
// (LC_ALL=C, no zone file: UTC), for a regular file or a folder.
func StatLine(s Stat) string {
	kind := "regular file"
	switch {
	case s.IsDir():
		kind = "directory"
	case s.IsReg() && s.Size == 0:
		kind = "regular empty file"
	}
	t := time.Unix(0, s.MtimeNs).UTC()
	return strconv.FormatInt(s.Size, 10) + "|" + strconv.FormatUint(s.Ino, 10) + "|" + kind + "|" +
		t.Format("2006-01-02 15:04:05.000000000 +0000")
}
