//go:build linux

package client2

// Kernel-level checks of the Part 3 behaviours through real FUSE mounts.
// Needs root (allow_other) and /dev/fuse: SFS_FUSE_TEST=1 sudo -E ./client2.test -test.run FUSE

import (
	"bytes"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

func fuseMounts(t *testing.T, n int) []string {
	if os.Getenv("SFS_FUSE_TEST") == "" || os.Geteuid() != 0 {
		t.Skip("set SFS_FUSE_TEST=1 and run as root")
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "fusetest", t.TempDir(), false
	cfg.LeaseTTL = 3 * time.Second
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	var mnts []string
	ended := make(chan struct{}, n)
	for i := 0; i < n; i++ {
		m := filepath.Join(t.TempDir(), "m")
		os.MkdirAll(m, 0o755)
		c := Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "fv", Cache: t.TempDir(),
			ID: "fuse" + string(rune('a'+i)), Mountpoint: m, ReqTimeout: 5 * time.Second}
		go func() {
			Mount(c)
			ended <- struct{}{}
		}()
		for k := 0; k < 100; k++ {
			var st syscall.Statfs_t
			if syscall.Statfs(m, &st) == nil && st.Type == 0x65735546 { // FUSE_SUPER_MAGIC
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		mnts = append(mnts, m)
	}
	t.Cleanup(func() {
		for _, m := range mnts {
			syscall.Unmount(m, 2)
		}
		for range mnts { // they still write to their cache folders until then
			select {
			case <-ended:
			case <-time.After(10 * time.Second):
			}
		}
		s.Close()
	})
	return mnts
}

func TestFUSEOpenUnlinkedAndFstat(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	p := filepath.Join(m, "f")
	os.WriteFile(p, []byte("hello"), 0o644)
	f, err := os.OpenFile(p, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt([]byte("HE"), 0); err != nil {
		t.Fatalf("write after unlink: %v", err)
	}
	b := make([]byte, 5)
	if _, err := f.ReadAt(b, 0); err != nil || string(b) != "HEllo" {
		t.Fatalf("read after unlink %q %v", b, err)
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil || st.Nlink != 0 {
		t.Fatalf("fstat: %v nlink=%d", err, st.Nlink)
	}
	f.Close()
}

func TestFUSEReaddirResume(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	d := filepath.Join(m, "d")
	os.Mkdir(d, 0o755)
	for i := 0; i < 500; i++ {
		os.WriteFile(filepath.Join(d, "n"+string(rune('A'+i%26))+string(rune('a'+i/26))), nil, 0o644)
	}
	fd, err := unix.Open(d, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 2048) // a few entries per getdents
	n, _ := unix.Getdents(fd, buf)
	var first []string
	_, _, first = unix.ParseDirent(buf[:n], -1, nil)
	off, _ := unix.Seek(fd, 0, 1) // telldir
	unix.Close(fd)
	os.WriteFile(filepath.Join(d, "zz-new"), nil, 0o644)
	fd2, _ := unix.Open(d, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if _, err := unix.Seek(fd2, off, 0); err != nil { // seekdir in a new fd
		t.Fatal(err)
	}
	var rest []string
	for {
		n, err := unix.Getdents(fd2, buf)
		if err != nil || n == 0 {
			break
		}
		_, _, rest = unix.ParseDirent(buf[:n], -1, rest)
	}
	unix.Close(fd2)
	seen := map[string]int{}
	for _, s := range append(first, rest...) {
		seen[s]++
	}
	for s, k := range seen {
		if k > 1 {
			t.Fatalf("%s listed %d times", s, k)
		}
	}
	all, _ := os.ReadDir(d)
	for _, e := range all {
		if e.Name() != "zz-new" && seen[e.Name()] != 1 {
			t.Fatalf("%s missing from the resumed listing", e.Name())
		}
	}
	// "." and ".." are listed
	fd3, _ := unix.Open(d, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	n, _ = unix.Getdents(fd3, buf)
	_, _, names := unix.ParseDirent(buf[:n], 2, nil)
	unix.Close(fd3)
	_ = names
	var raw []string
	for b := buf[:n]; len(b) > 0; {
		reclen := int(b[16]) | int(b[17])<<8
		nm := b[19:reclen]
		for i, c := range nm {
			if c == 0 {
				nm = nm[:i]
				break
			}
		}
		raw = append(raw, string(nm))
		b = b[reclen:]
		if len(raw) == 2 {
			break
		}
	}
	sort.Strings(raw)
	if len(raw) < 2 || raw[0] != "." || raw[1] != ".." {
		t.Fatalf("first entries %v", raw)
	}
}

func TestFUSEDirVersionXattrsFifoFallocate(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	d := filepath.Join(m, "v")
	os.Mkdir(d, 0o755)
	ver := func() string {
		b := make([]byte, 128)
		n, err := unix.Getxattr(d, DirVerXattr, b)
		if err != nil {
			t.Fatal(err)
		}
		return string(b[:n])
	}
	v0 := ver()
	os.WriteFile(filepath.Join(d, "a"), []byte("x"), 0o644)
	v1 := ver()
	os.Rename(filepath.Join(d, "a"), filepath.Join(d, "b"))
	if v0 == v1 || ver() == v1 {
		t.Fatal("dir version did not move")
	}
	f := filepath.Join(d, "b")
	if err := unix.Setxattr(f, "user.k", []byte("v"), 0); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 8)
	if n, err := unix.Getxattr(f, "user.k", b); err != nil || string(b[:n]) != "v" {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(d, "fifo"), 0o644); err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	unix.Stat(filepath.Join(d, "fifo"), &st)
	if st.Mode&unix.S_IFMT != unix.S_IFIFO {
		t.Fatalf("fifo mode %o", st.Mode)
	}
	g, _ := os.OpenFile(filepath.Join(d, "g"), os.O_CREATE|os.O_RDWR, 0o644)
	if err := unix.Fallocate(int(g.Fd()), 0, 0, 3<<20); err != nil {
		t.Fatal(err)
	}
	fi, _ := g.Stat()
	if fi.Size() != 3<<20 {
		t.Fatalf("size %d", fi.Size())
	}
	g.Close()
	var sf unix.Statfs_t
	unix.Statfs(m, &sf)
	t.Logf("statfs: blocks=%d bfree=%d files=%d fsid=%v", sf.Blocks, sf.Bfree, sf.Files, sf.Fsid)
}

func TestFUSELocksAcrossMounts(t *testing.T) {
	ms := fuseMounts(t, 2)
	os.WriteFile(filepath.Join(ms[0], "lk"), []byte("x"), 0o644)
	time.Sleep(200 * time.Millisecond)
	f1, _ := os.OpenFile(filepath.Join(ms[0], "lk"), os.O_RDWR, 0)
	f2, _ := os.OpenFile(filepath.Join(ms[1], "lk"), os.O_RDWR, 0)
	if err := unix.Flock(int(f1.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if err := unix.Flock(int(f2.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != unix.EWOULDBLOCK {
		t.Fatalf("flock on the other mount: %v", err)
	}
	lk := unix.Flock_t{Type: unix.F_WRLCK, Whence: 0, Start: 0, Len: 0}
	if err := unix.FcntlFlock(f1.Fd(), unix.F_SETLK, &lk); err != nil {
		t.Fatal(err)
	}
	if err := unix.FcntlFlock(f2.Fd(), unix.F_SETLK, &lk); err == nil {
		t.Fatal("posix lock granted twice across mounts")
	}
	done := make(chan error)
	go func() { done <- unix.FcntlFlock(f2.Fd(), unix.F_SETLKW, &lk) }()
	time.Sleep(300 * time.Millisecond)
	f1.Close() // releases its posix locks (flush) and flock (release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("blocked lock not granted after the holder closed")
	}
	// the flock goes with the holder's RELEASE, which the kernel sends
	// after close(2) returns (posix locks go with its FLUSH, inside close)
	var ferr error
	for t0 := time.Now(); ; time.Sleep(20 * time.Millisecond) {
		if ferr = unix.Flock(int(f2.Fd()), unix.LOCK_EX|unix.LOCK_NB); ferr == nil || time.Since(t0) > 5*time.Second {
			break
		}
	}
	if ferr != nil {
		t.Fatalf("flock after the holder closed: %v", ferr)
	}
	f2.Close()
}

// A save here that is laid on another mount's save: what a program reads
// after it has both. The pages the kernel read in between are of the version
// before.
func TestFUSEReadAfterASaveOnAnotherMountsSave(t *testing.T) {
	ms := fuseMounts(t, 2)
	for _, size := range []int{4000, 3 << 20} {
		name := fmt.Sprint("f", size)
		if err := os.WriteFile(filepath.Join(ms[0], name), bytes.Repeat([]byte("."), size), 0o644); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
		open := func(m string) *os.File {
			f, err := os.OpenFile(filepath.Join(m, name), os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			return f
		}
		at := func(f *os.File, off int64) string {
			b := make([]byte, 6)
			if _, err := f.ReadAt(b, off); err != nil {
				t.Fatal(err)
			}
			return string(b)
		}
		here := open(ms[1])
		if _, err := here.WriteAt([]byte("ours.."), 0); err != nil {
			t.Fatal(err)
		}
		there := open(ms[0])
		if _, err := there.WriteAt([]byte("theirs"), 2000); err != nil {
			t.Fatal(err)
		}
		if err := there.Close(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond) // this mount knows of it, and its pages are gone
		if got := at(here, 2000); got != "......" {
			t.Logf("size %d: the other mount's save is read before ours is saved: %q", size, got)
		}
		if err := here.Sync(); err != nil {
			t.Fatal(err)
		}
		again := open(ms[1])
		if a, b := at(again, 0), at(again, 2000); a != "ours.." || b != "theirs" {
			t.Errorf("size %d: a file opened after both saves reads %q and %q", size, a, b)
		}
		again.Close()
		for try := 0; at(here, 2000) != "theirs"; try++ {
			if try == 40 {
				t.Errorf("size %d: the open file still reads %q", size, at(here, 2000))
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		here.Close()
	}
}
