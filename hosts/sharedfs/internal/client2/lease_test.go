package client2

import (
	"fmt"
	"net"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// realPair runs the real metad (memKV) in-process and two clients on it.
func realPair(t *testing.T, mod func(*metad.Config)) (*Client, *Client, func(string) *Client) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	if mod != nil {
		mod(&cfg)
	}
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	var all []*Client
	mk := func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "lt", Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		all = append(all, c)
		return c
	}
	a, b := mk("a"), mk("b")
	t.Cleanup(func() {
		for _, c := range all {
			c.Close()
		}
		s.Close()
	})
	return a, b, mk
}

func sharedMkdir(t *testing.T, c *Client, parent uint64, name string) uint64 {
	ino, _ := c.allocIno()
	r, errno := c.call(wire2.Req{Op: wire2.OMkdir, Parent: parent, Name: name, Mode: 0o755, NewIno: ino})
	if errno != 0 {
		t.Fatalf("mkdir: %v", errno)
	}
	c.settle(r.Stamp)
	c.setParent(r.Inode.Ino, parent)
	return r.Inode.Ino
}

func waitLease(t *testing.T, c *Client, dir uint64) *lease {
	var l *lease
	waitFor(t, func() bool { l = c.leaseFor(dir); return l != nil && l.usableNow() })
	return l
}

func TestLeaseLocalOpsFlushAndRecall(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	for i := 0; i < 300; i++ {
		in, _, handled, errno := a.leasedNew(wire2.OCreate, d, fmt.Sprintf("f%d", i), 0o644, 0, 0, true, "")
		if !handled || errno != 0 {
			t.Fatalf("leased create %d: handled=%v errno=%v", i, handled, errno)
		}
		if i%3 == 0 {
			fd, _ := a.file(in.Ino)
			fd.observe(in)
			fd.write([]byte(fmt.Sprintf("data %d", i)), 0)
			if errno := fd.publish(); errno != 0 {
				t.Fatal(errno)
			}
		}
	}
	if _, _, _, errno := a.leasedNew(wire2.OCreate, d, "f1", 0o644, 0, 0, true, ""); errno != syscall.EEXIST {
		t.Fatalf("excl create of existing: %v", errno)
	}
	if h, errno := a.leasedRename(d, "f1", d, "g1", 0); !h || errno != 0 {
		t.Fatal("rename", h, errno)
	}
	if h, errno := a.leasedUnlink(d, "f2"); !h || errno != 0 {
		t.Fatal("unlink", h, errno)
	}
	if a.stats.localOps.Load() < 300 {
		t.Fatalf("local ops %d", a.stats.localOps.Load())
	}
	// B sees flushed state via events (≤5 ms); a mutation inside A's lease
	// recalls it first: A flushes + releases, then B's op commits.
	bino, _ := b.allocIno()
	t0 := time.Now()
	br, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fromB", Mode: 0o644, NewIno: bino})
	if errno != 0 {
		t.Fatalf("B create in leased dir: %v", errno)
	}
	b.settle(br.Stamp)
	t.Logf("B's create in A's leased dir took %v (recall)", time.Since(t0))
	waitFor(t, func() bool { return a.leaseFor(d) == nil })
	in, errno := b.lookup(d, "f3")
	if errno != 0 {
		t.Fatalf("B lookup f3: %v", errno)
	}
	if a.stats.recalls.Load() == 0 || l.active {
		t.Fatal("A was not recalled")
	}
	fd, _ := b.file(in.Ino)
	fd.observe(in)
	buf := make([]byte, 64)
	n, _ := fd.read(buf, 0)
	if string(buf[:n]) != "data 3" {
		t.Fatalf("B read %q", buf[:n])
	}
	ents, errno := b.readdir(d)
	if errno != 0 {
		t.Fatal(errno)
	}
	names := map[string]bool{}
	for _, e := range ents {
		names[e.Name] = true
	}
	if len(ents) != 300 || !names["fromB"] || !names["g1"] || names["f1"] || names["f2"] {
		t.Fatalf("B listing %d entries g1=%v f1=%v f2=%v", len(ents), names["g1"], names["f1"], names["f2"])
	}
	// A in shared mode again: its own view equals B's
	var ea []wire2.Dirent
	waitFor(t, func() bool { ea, _ = a.readdir(d); return len(ea) == 300 })
	if len(ea) != 300 {
		t.Fatalf("A listing %d", len(ea))
	}
}

func TestLeaseCancelCreateUnlink(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "c")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	l.mu.Lock()
	l.timer = time.AfterFunc(time.Hour, func() {}) // keep it all queued
	l.mu.Unlock()
	in, _, _, _ := a.leasedNew(wire2.OCreate, d, "tmp1", 0o644, 0, 0, true, "")
	fd, _ := a.file(in.Ino)
	fd.observe(in)
	fd.write([]byte("scratch"), 0)
	fd.publish()
	a.leasedRename(d, "tmp1", d, "tmp2", 0)
	a.leasedNew(wire2.OCreate, d, "keep", 0o644, 0, 0, true, "")
	if h, errno := a.leasedUnlink(d, "tmp2"); !h || errno != 0 {
		t.Fatal(h, errno)
	}
	if a.stats.cancelled.Load() != 3 { // create (publish folded in), rename + the unlink itself
		t.Fatalf("cancelled %d", a.stats.cancelled.Load())
	}
	if errno := a.flush(l); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { _, e := b.lookup(d, "keep"); return e == 0 })
	ents, _ := b.readdir(d)
	if len(ents) != 1 {
		t.Fatalf("B sees %d entries, want only keep", len(ents))
	}
}

func TestLeaseAsyncChunkUpload(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "u")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	data := rnd(3<<20 + 5)
	in, _, _, _ := a.leasedNew(wire2.OCreate, d, "big", 0o644, 0, 0, true, "")
	fd, _ := a.file(in.Ino)
	fd.observe(in)
	fd.write(data, 0)
	if errno := fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.flushFor(in.Ino); errno != 0 { // fsync: waits upload, then batch
		t.Fatal(errno)
	}
	var bi *wire2.Inode
	waitFor(t, func() bool {
		var e syscall.Errno
		bi, e = b.lookup(d, "big")
		return e == 0 && bi.Size == int64(len(data))
	})
	bi, _ = b.getattr(bi.Ino, true)
	fb, _ := b.file(bi.Ino)
	fb.observe(bi)
	got := make([]byte, len(data))
	off := 0
	for off < len(got) {
		n, err := fb.read(got[off:], int64(off))
		if err != nil || n == 0 {
			t.Fatalf("read at %d: %v", off, err)
		}
		off += n
	}
	if string(got) != string(data) {
		t.Fatal("content mismatch")
	}
}

func TestLeaseCoalesceCreatePublishChmod(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "co")
	a.requestLease(d, "test")
	l := waitLease(t, a, d)
	l.mu.Lock()
	l.timer = time.AfterFunc(time.Hour, func() {}) // no timed flush mid-test
	l.mu.Unlock()
	for i := 0; i < 50; i++ {
		in, _, _, _ := a.leasedNew(wire2.OCreate, d, fmt.Sprintf("p%d", i), 0o644, 0, 0, true, "")
		fd, _ := a.file(in.Ino)
		fd.observe(in)
		fd.write([]byte(fmt.Sprintf("pkg file %d", i)), 0)
		fd.publish()
		a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: in.Ino, Set: wire2.SetMode, Mode: 0o755})
	}
	if a.stats.coalesced.Load() != 100 {
		t.Fatalf("coalesced %d, want 100", a.stats.coalesced.Load())
	}
	a.flushFor(d)
	var in *wire2.Inode
	waitFor(t, func() bool { var e syscall.Errno; in, e = b.lookup(d, "p7"); return e == 0 })
	in, _ = b.getattr(in.Ino, true)
	if in.Mode != 0o755 || string(in.Inline) != "pkg file 7" {
		t.Fatalf("B sees mode %o inline %q", in.Mode, in.Inline)
	}
}

// A new file saved several times before its create went out: the version this
// mount counts is never ahead of metad's, so it takes the next one another
// mount publishes for what it is.
func TestSavesFoldedIntoACreateAreNotOvercounted(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	for saves := 1; saves <= 5; saves++ {
		ino, errno := a.LibCreateFile(d, fmt.Sprintf("f%d", saves), []byte("a1"))
		if errno != 0 {
			t.Fatal(errno)
		}
		fd, _ := a.file(ino)
		for i := 2; i <= saves; i++ {
			if _, err := fd.write([]byte{'a', byte('0' + i)}, 0); err != nil {
				t.Fatal(err)
			}
			if errno := fd.publish(); errno != 0 {
				t.Fatal(errno)
			}
		}
		if errno := a.flushFor(ino); errno != 0 {
			t.Fatal(errno)
		}
		r, errno := b.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
		if errno != 0 {
			t.Fatal(errno)
		}
		fd.mu.Lock()
		ver := fd.ver
		fd.mu.Unlock()
		if ver > r.Inode.Ver {
			t.Errorf("%d saves: this mount counts version %d, metad is at %d", saves, ver, r.Inode.Ver)
		}
	}
	for saves := 1; saves <= 5; saves++ {
		in, errno := b.lookup(d, fmt.Sprintf("f%d", saves))
		if errno != 0 {
			t.Fatal(errno)
		}
		bf, _ := b.file(in.Ino)
		bf.observe(in)
		if _, err := bf.write([]byte("b!"), 0); err != nil {
			t.Fatal(err)
		}
		if errno := bf.publish(); errno != 0 {
			t.Fatal(errno)
		}
		fd, _ := a.file(in.Ino)
		got := make([]byte, 2)
		for end := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			fd.mu.Lock()
			err := fd.ensureCurrent()
			fd.mu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			if _, err := fd.read(got, 0); err != nil {
				t.Fatal(err)
			}
			if string(got) == "b!" {
				break
			}
			if time.Now().After(end) {
				t.Errorf("%d saves, then one of another mount: this mount still reads %q", saves, got)
				break
			}
		}
	}
}
