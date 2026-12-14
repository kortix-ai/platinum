package client2

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Part 3: disk-filesystem behaviour, at the node/handle level (no kernel).

var bg = context.Background()

func openNode(t *testing.T, c *Client, ino uint64, flags uint32) (*node, *handle) {
	n := &node{c: c, ino: ino}
	fh, _, errno := n.Open(bg, flags)
	if errno != 0 {
		t.Fatalf("open %d: %v", ino, errno)
	}
	return n, fh.(*handle)
}

func TestOpenUnlinkedFileStaysUsable(t *testing.T) {
	for _, leased := range []bool{false, true} {
		t.Run(fmt.Sprintf("leased=%v", leased), func(t *testing.T) {
			a, b, _ := realPair(t, nil)
			dir := uint64(wire2.RootIno)
			if leased {
				dir = sharedMkdir(t, a, 1, "L")
				a.requestLease(dir, "test")
				waitLease(t, a, dir)
			}
			ino, errno := a.LibCreateFile(dir, "victim", []byte("hello world"))
			if errno != 0 {
				t.Fatal(errno)
			}
			a.LibFsync(dir)
			n, h := openNode(t, a, ino, syscall.O_RDWR)
			if errno := a.unlinkEntry(dir, "victim", ino); errno != 0 {
				t.Fatal(errno)
			}
			a.LibFsync(dir)
			if _, errno := b.call(wire2.Req{Op: wire2.OLookup, Parent: dir, Name: "victim"}); errno != syscall.ENOENT {
				t.Fatalf("name still there: %v", errno)
			}
			buf := make([]byte, 64)
			rr, errno := h.Read(bg, buf, 0)
			if errno != 0 {
				t.Fatalf("read after unlink: %v", errno)
			}
			if got, _ := rr.Bytes(buf); string(got) != "hello world" {
				t.Fatalf("read %q", got)
			}
			if _, errno := h.Write(bg, []byte("HELLO"), 0); errno != 0 {
				t.Fatalf("write after unlink: %v", errno)
			}
			rr, _ = h.Read(bg, buf, 0)
			if got, _ := rr.Bytes(buf); string(got) != "HELLO world" {
				t.Fatalf("read back %q", got)
			}
			var out fuse.AttrOut
			if errno := n.Getattr(bg, h, &out); errno != 0 || out.Nlink != 0 || out.Size != 11 {
				t.Fatalf("fstat after unlink: %v nlink=%d size=%d", errno, out.Nlink, out.Size)
			}
			h.Flush(bg)
			h.Release(bg)
			if errno := n.Getattr(bg, nil, &out); errno != syscall.ESTALE {
				t.Fatalf("getattr after last close: %v", errno)
			}
		})
	}
}

func readAllDir(t *testing.T, d *dirHandle, max int) []fuse.DirEntry {
	var out []fuse.DirEntry
	for len(out) < max {
		e, errno := d.Readdirent(bg)
		if errno != 0 {
			t.Fatal(errno)
		}
		if e == nil {
			break
		}
		out = append(out, *e)
	}
	return out
}

func TestReaddirStableCookies(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "rd")
	for i := 0; i < 300; i++ {
		ino, _ := b.allocIno()
		b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: fmt.Sprintf("e%03d", i), NewIno: ino, Mode: 0o644})
	}
	n := &node{c: a, ino: d}
	fh, _, errno := n.OpendirHandle(bg, 0)
	if errno != 0 {
		t.Fatal(errno)
	}
	first := readAllDir(t, fh.(*dirHandle), 100)
	if first[0].Name != "." || first[1].Name != ".." || first[0].Off != 1 || first[1].Off != 2 {
		t.Fatalf("dot entries: %v %v", first[0], first[1])
	}
	saved := first[len(first)-1].Off
	// the directory changes between the two halves (others come and go)
	for i := 0; i < 40; i++ {
		ino, _ := b.allocIno()
		b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: fmt.Sprintf("new%d", i), NewIno: ino, Mode: 0o644})
	}
	for i := 250; i < 300; i++ {
		b.call(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: fmt.Sprintf("e%03d", i)})
	}
	time.Sleep(100 * time.Millisecond)
	// resume at the saved offset in a NEW handle (lseek on a fresh fd)
	fh2, _, _ := n.OpendirHandle(bg, 0)
	d2 := fh2.(*dirHandle)
	d2.Seekdir(bg, saved)
	rest := readAllDir(t, d2, 1000)
	seen := map[string]int{}
	for _, e := range append(first, rest...) {
		seen[e.Name]++
	}
	for i := 0; i < 250; i++ { // existed throughout: exactly once
		if nm := fmt.Sprintf("e%03d", i); seen[nm] != 1 {
			t.Fatalf("%s seen %d times", nm, seen[nm])
		}
	}
	for nm, k := range seen {
		if k > 1 {
			t.Fatalf("%s repeated", nm)
		}
	}
	// and the same handle can seek back to an earlier offset
	d2.Seekdir(bg, first[50].Off)
	again := readAllDir(t, d2, 1)
	if len(again) != 1 || again[0].Off <= first[50].Off {
		t.Fatalf("seek back: %v", again)
	}
}

func TestDirVersionMovesOnEveryEntryChange(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "dv")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	n := &node{c: a, ino: d}
	ver := func() string {
		buf := make([]byte, 128)
		sz, errno := n.Getxattr(bg, DirVerXattr, buf)
		if errno != 0 {
			t.Fatal(errno)
		}
		return string(buf[:sz])
	}
	v0 := ver()
	if ver() != v0 {
		t.Fatal("version moved without a change")
	}
	a.LibCreateFile(d, "x", []byte("1")) // local, under the lease
	v1 := ver()
	if v1 == v0 {
		t.Fatal("create did not move the version")
	}
	a.LibWriteFile(a.childAny(d, "x"), []byte("2"), true) // content, not entries
	if ver() != v1 {
		t.Fatal("a data change moved the dir version")
	}
	a.LibRename(d, "x", d, "y")
	v2 := ver()
	if v2 == v1 {
		t.Fatal("rename did not move the version")
	}
	// another client: unlink (recalls A's lease first) → event → new version
	if _, errno := b.call(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: "y"}); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { return ver() != v2 })
	// ctime of the dir moves too
	var out fuse.AttrOut
	if errno := n.Getattr(bg, nil, &out); errno != 0 || out.Ctime == 0 {
		t.Fatal(errno)
	}
}

// tar restores a dir's mtime after it extracted the dir's entries: the
// time it set is what this mount serves, in shared mode and under a lease,
// also after the stream echoed the entries' creates; only an entry change
// after the set raises the dir's mtime again.
func TestDirMtimeSetAfterItsEntriesSticks(t *testing.T) {
	a, _, _ := realPair(t, nil)
	old := time.Date(2020, 1, 2, 3, 4, 5, 6, time.UTC).UnixNano()
	mtime := func(d uint64) int64 {
		var out fuse.AttrOut
		if errno := (&node{c: a, ino: d}).Getattr(bg, nil, &out); errno != 0 {
			t.Fatal(errno)
		}
		return int64(out.Mtime)*1e9 + int64(out.Mtimensec)
	}
	for _, leased := range []bool{false, true} {
		d := sharedMkdir(t, a, 1, fmt.Sprintf("untar-%v", leased))
		if leased {
			a.requestLease(d, "test")
			waitLease(t, a, d)
		}
		for i := 0; i < 20; i++ {
			if _, errno := a.LibCreateFile(d, fmt.Sprintf("f%d", i), []byte("x")); errno != 0 {
				t.Fatal(errno)
			}
		}
		if _, errno := a.LibMkdir(d, "sub"); errno != 0 {
			t.Fatal(errno)
		}
		if _, errno := a.LibSetMtime(d, old); errno != 0 {
			t.Fatal(errno)
		}
		if got := mtime(d); got != old {
			t.Errorf("leased=%v: mtime %d after the set, want %d", leased, got, old)
		}
		time.Sleep(300 * time.Millisecond) // the stream's echo of the creates
		if got := mtime(d); got != old {
			t.Errorf("leased=%v: mtime %d after the echo, want %d", leased, got, old)
		}
		if _, errno := a.LibCreateFile(d, "later", []byte("x")); errno != 0 {
			t.Fatal(errno)
		}
		if got := mtime(d); got <= old {
			t.Errorf("leased=%v: a create after the set left mtime at %d", leased, got)
		}
	}
}

func TestXattrsSharedAcrossClients(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, _ := a.LibCreateFile(1, "xf", []byte("x"))
	na, nb := &node{c: a, ino: ino}, &node{c: b, ino: ino}
	if errno := na.Setxattr(bg, "user.color", []byte("blue"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := na.Setxattr(bg, "user.color", []byte("red"), 1 /* XATTR_CREATE */); errno != syscall.EEXIST {
		t.Fatalf("create of existing: %v", errno)
	}
	if errno := na.Setxattr(bg, "trusted.x", []byte("1"), 0); errno != syscall.ENOTSUP {
		t.Fatalf("trusted.*: %v", errno)
	}
	if errno := na.Setxattr(bg, "user.big", make([]byte, 64<<10+1), 0); errno != syscall.E2BIG {
		t.Fatalf("big: %v", errno)
	}
	buf := make([]byte, 64)
	waitFor(t, func() bool {
		sz, errno := nb.Getxattr(bg, "user.color", buf)
		return errno == 0 && string(buf[:sz]) == "blue"
	})
	if sz, errno := nb.Getxattr(bg, "user.color", nil); errno != 0 || sz != 4 {
		t.Fatalf("size probe %d %v", sz, errno)
	}
	if _, errno := nb.Getxattr(bg, "user.color", make([]byte, 2)); errno != syscall.ERANGE {
		t.Fatalf("small buffer: %v", errno)
	}
	nb.Setxattr(bg, "user.other", []byte("1"), 0)
	waitFor(t, func() bool {
		sz, _ := na.Listxattr(bg, buf)
		return string(buf[:sz]) == "user.color\x00user.other\x00"
	})
	if errno := na.Removexattr(bg, "user.color"); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { _, e := nb.Getxattr(bg, "user.color", buf); return e == syscall.ENODATA })
	if _, errno := na.Getxattr(bg, "security.capability", buf); errno != syscall.ENODATA {
		t.Fatal(errno)
	}
}

func TestMknodFallocateBlocksStatfsNlink(t *testing.T) {
	a, b, _ := realPair(t, nil)
	in, _, errno := a.createEntry(wire2.OMknod, 1, "fifo", syscall.S_IFIFO|0o640, 0, 0, true, "", 0)
	if errno != 0 || in.Type != "p" {
		t.Fatalf("mknod: %v %+v", errno, in)
	}
	var ao fuse.Attr
	a.fillAttr(in, &ao)
	if ao.Mode&syscall.S_IFMT != syscall.S_IFIFO || ao.Mode&0o777 != 0o640 {
		t.Fatalf("fifo mode %o", ao.Mode)
	}
	if s, _, errno := a.createEntry(wire2.OMknod, 1, "sock", syscall.S_IFSOCK|0o600, 0, 0, true, "", 0); errno != 0 || s.Type != "s" {
		t.Fatal(errno)
	}
	if _, _, errno := a.createEntry(wire2.OMknod, 1, "dev", syscall.S_IFCHR|0o600, 0, 0, true, "", 0); errno != syscall.EPERM {
		t.Fatalf("char device: %v", errno)
	}
	if bi, errno := b.lookup(1, "fifo"); errno != 0 || bi.Type != "p" {
		t.Fatal("fifo from b", errno)
	}
	// fallocate + st_blocks
	data := make([]byte, 4<<20)
	for i := range data {
		data[i] = byte(i%251 + 1)
	}
	ino, _ := a.LibCreateFile(1, "big", data)
	n, h := openNode(t, a, ino, syscall.O_RDWR)
	blocks := func() uint64 {
		var out fuse.AttrOut
		n.Getattr(bg, h, &out)
		return out.Blocks
	}
	if bl := blocks(); bl != 8192 {
		t.Fatalf("blocks %d, want 8192", bl)
	}
	if errno := h.Allocate(bg, 1<<20, 2<<20, fallocPunchHole|fallocKeepSize); errno != 0 {
		t.Fatal(errno)
	}
	h.Flush(bg) // publish
	if bl := blocks(); bl != 4096 {
		t.Fatalf("blocks after punching 2 MiB: %d, want 4096", bl)
	}
	buf := make([]byte, 16)
	rr, _ := h.Read(bg, buf, 2<<20)
	if got, _ := rr.Bytes(buf); string(got) != string(make([]byte, 16)) {
		t.Fatalf("punched range reads %v", got)
	}
	if errno := h.Allocate(bg, 1, 1, fallocPunchHole); errno != syscall.EINVAL {
		t.Fatalf("punch without keep-size: %v", errno)
	}
	if errno := h.Allocate(bg, 4<<20, 1<<20, 0); errno != 0 {
		t.Fatal(errno)
	}
	var out fuse.AttrOut
	n.Getattr(bg, h, &out)
	if out.Size != 5<<20 {
		t.Fatalf("size after allocate %d", out.Size)
	}
	if errno := h.Allocate(bg, 8<<20, 1<<20, fallocKeepSize); errno != 0 {
		t.Fatal(errno)
	}
	n.Getattr(bg, h, &out)
	if out.Size != 5<<20 {
		t.Fatalf("keep-size changed the size: %d", out.Size)
	}
	// zeros past the size are an extend, not writes: a ZERO_RANGE of 4 GiB
	// that starts at the end returns at once
	t0 := time.Now()
	if errno := h.Allocate(bg, 5<<20, 4<<30, fallocZeroRange); errno != 0 {
		t.Fatalf("zero range past the end: %v", errno)
	}
	n.Getattr(bg, h, &out)
	if out.Size != 5<<20+4<<30 {
		t.Fatalf("size after zero range past the end %d", out.Size)
	}
	// zeros inside the (sparse) file are refused past zeroRangeMax, not
	// written for as long as the range is large
	if errno := h.Allocate(bg, 0, 4<<30, fallocZeroRange|fallocKeepSize); errno != syscall.EOPNOTSUPP {
		t.Fatalf("zero range of 4 GiB inside the file: %v, want EOPNOTSUPP", errno)
	}
	if errno := h.Allocate(bg, 1<<30, 2<<30, fallocPunchHole|fallocKeepSize); errno != syscall.EOPNOTSUPP {
		t.Fatalf("punch of 2 GiB: %v, want EOPNOTSUPP", errno)
	}
	// no file grows past maxFileSize, however it is asked to
	if errno := h.Allocate(bg, 0, 1<<50, 0); errno != syscall.EFBIG {
		t.Fatalf("allocate to 1 PiB: %v, want EFBIG", errno)
	}
	if errno := h.Allocate(bg, 1<<50, 1, fallocZeroRange); errno != syscall.EFBIG {
		t.Fatalf("zero range at 1 PiB: %v, want EFBIG", errno)
	}
	if _, errno := h.Write(bg, []byte("x"), 1<<50); errno != syscall.EFBIG {
		t.Fatalf("write at 1 PiB: %v, want EFBIG", errno)
	}
	var sa fuse.SetAttrIn
	sa.Valid, sa.Size = fuse.FATTR_SIZE, 1<<50
	if errno := n.Setattr(bg, h, &sa, &out); errno != syscall.EFBIG {
		t.Fatalf("truncate to 1 PiB: %v, want EFBIG", errno)
	}
	if errno := h.Allocate(bg, math.MaxUint64-10, 100, fallocZeroRange); errno != syscall.EFBIG {
		t.Fatalf("zero range past 2^63: %v, want EFBIG", errno)
	}
	if el := time.Since(t0); el > 10*time.Second {
		t.Fatalf("huge ranges took %v", el)
	}
	// a small zero range inside still zeroes
	if errno := h.Allocate(bg, 0, 16, fallocZeroRange|fallocKeepSize); errno != 0 {
		t.Fatal(errno)
	}
	rr, _ = h.Read(bg, buf, 0)
	if got, _ := rr.Bytes(buf); string(got) != string(make([]byte, 16)) {
		t.Fatalf("zeroed range reads %v", got)
	}
	h.Release(bg)
	// statfs from the volume's usage
	var sf fuse.StatfsOut
	root := &node{c: a, ino: 1}
	root.Statfs(bg, &sf)
	if sf.Blocks == 0 || sf.Bfree >= sf.Blocks || sf.Files < 4 {
		t.Fatalf("statfs %+v", sf)
	}
	// directory nlink = 2 + subdirs
	sharedMkdir(t, a, 1, "s1")
	sharedMkdir(t, a, 1, "s2")
	a.readdir(1)
	var ro fuse.AttrOut
	root.Getattr(bg, nil, &ro)
	if ro.Nlink != 4 {
		t.Fatalf("root nlink %d, want 4", ro.Nlink)
	}
	// atime: relatime-like, per mount
	fi, _ := a.LibCreateFile(1, "at", []byte("x"))
	var o1 fuse.AttrOut
	fn := &node{c: a, ino: fi}
	fn.Getattr(bg, nil, &o1)
	if o1.Atime != o1.Mtime {
		t.Fatal("atime before any read should equal mtime")
	}
	time.Sleep(1100 * time.Millisecond)
	_, fh := openNode(t, a, fi, syscall.O_RDONLY)
	fh.Release(bg)
	fn.Getattr(bg, nil, &o1)
	if o1.Atime <= o1.Mtime {
		t.Fatalf("atime %d not after mtime %d after a read", o1.Atime, o1.Mtime)
	}
}

func TestLocksCoherentAcrossClients(t *testing.T) {
	a, b, _ := realPair(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
	ino, _ := a.LibCreateFile(1, "lk", []byte("x"))
	wr := &fuse.FileLock{Start: 0, End: 1<<63 - 1, Typ: fWrlck}
	if errno := a.setlk(bg, ino, 7, wr, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, ino, 9, wr, 0, false); errno != syscall.EAGAIN {
		t.Fatalf("second writer: %v", errno)
	}
	var got fuse.FileLock
	if errno := b.getlk(ino, 9, wr, 0, &got); errno != 0 || got.Typ != fWrlck {
		t.Fatalf("getlk: %v %+v", errno, got)
	}
	// flock is a separate space (as on Linux)
	if errno := b.setlk(bg, ino, 9, wr, fuse.FUSE_LK_FLOCK, false); errno != 0 {
		t.Fatalf("flock while a posix lock is held: %v", errno)
	}
	// blocking: b waits until a releases (here: a's close drops its posix locks)
	var wg sync.WaitGroup
	wg.Add(1)
	var berr syscall.Errno
	var waited time.Duration
	go func() {
		defer wg.Done()
		t0 := time.Now()
		berr = b.setlk(bg, ino, 9, wr, 0, true)
		waited = time.Since(t0)
	}()
	time.Sleep(300 * time.Millisecond)
	(&lockRaw{c: a, RawFileSystem: fuse.NewDefaultRawFileSystem()}).Flush(nil, &fuse.FlushIn{InHeader: fuse.InHeader{NodeId: ino}, LockOwner: 7})
	wg.Wait()
	if berr != 0 || waited < 250*time.Millisecond {
		t.Fatalf("blocking lock: %v after %v", berr, waited)
	}
	// client death: b dies holding it; a gets it once b's locks expire (TTL)
	b.Close()
	t0 := time.Now()
	if errno := a.setlk(bg, ino, 7, wr, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if w := time.Since(t0); w > 5*time.Second {
		t.Fatalf("dead holder released after %v", w)
	}
	if a.locksHeld() != 1 {
		t.Fatalf("held %d", a.locksHeld())
	}
	// a keeps it past the TTL (renewed)
	time.Sleep(3 * time.Second)
	c3 := realThird(t, a)
	if errno := c3.setlk(bg, ino, 1, wr, 0, false); errno != syscall.EAGAIN {
		t.Fatalf("lock of a live holder was lost: %v", errno)
	}
}

func realThird(t *testing.T, a *Client) *Client {
	c, err := New(Config{Metad: a.cfg.Metad, HTTP: a.cfg.HTTP, Vol: a.cfg.Vol, Cache: t.TempDir(), ID: "third", Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

// Part 4: other clients' changes come out of the mount as paths.
func TestChangeNotifications(t *testing.T) {
	var mu sync.Mutex
	var got []Change
	_, b, mk := realPair(t, nil)
	_ = b
	cfgSink := ChangeFunc(func(cs []Change) { mu.Lock(); got = append(got, cs...); mu.Unlock() })
	a := mkWith(t, mk, "watcher", func(c *Config) { c.OnChange = cfgSink })
	d := sharedMkdir(t, b, 1, "proj")
	a.readdir(1)
	a.readdir(d)
	ino, _ := b.LibCreateFile(d, "main.go", []byte("package main"))
	b.LibRename(d, "main.go", d, "app.go")
	b.LibWriteFile(ino, []byte("package app"), true)
	b.LibUnlink(d, "app.go")
	a.LibCreateFile(d, "mine", []byte("own changes are not reported"))
	want := []string{"create /proj", "create /proj/main.go", "rename-from /proj/main.go", "rename-to /proj/app.go", "modify /proj/app.go", "remove /proj/app.go"}
	waitFor(t, func() bool { mu.Lock(); defer mu.Unlock(); return len(got) >= len(want) })
	time.Sleep(100 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	var s []string
	for _, c := range got {
		if c.Kind == ChangeModify && strings.HasPrefix(c.Path, "/proj/main.go") {
			continue // the create's own data publish (same file, before the rename)
		}
		s = append(s, c.Kind+" "+c.Path)
	}
	j := strings.Join(s, ", ")
	for _, w := range want {
		if !strings.Contains(j, w) {
			t.Fatalf("missing %q in %s", w, j)
		}
	}
	if strings.Contains(j, "mine") {
		t.Fatalf("own change reported: %s", j)
	}
	sort.Strings(s)
}

func mkWith(t *testing.T, mk func(string) *Client, id string, mod func(*Config)) *Client {
	c0 := mk(id + "-probe") // same metad as the pair
	c, err := New(Config{Metad: c0.cfg.Metad, HTTP: c0.cfg.HTTP, Vol: c0.cfg.Vol, Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	mod(&c.cfg)
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}
