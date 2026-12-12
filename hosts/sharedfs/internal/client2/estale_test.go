package client2

import (
	"context"
	"fmt"
	"net"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A name replaced by rename while the reader's stream lags (swarm x1k, leases
// on, event lag up to 6.5 s: "read:open:stale NFS file handle" after the
// harness's one lookup+open retry). The reader's lookup is answered from its
// cache (no frame is waiting locally, so fresh() holds) and names an inode the
// writer already replaced; the open asks metad (the applier was behind at that
// moment) and gets ENOENT -> ESTALE. Before the fix the client forgot only the
// inode record: the name stayed, unpinned, so the lagging stream replayed the
// writer's intermediate state (tmp -> f naming the next inode, also dead by
// now) and the retried lookup was answered from the cache again: ESTALE twice
// for a name that exists.

func esWrite(t *testing.T, c *Client, dir uint64, name, body string) uint64 {
	t.Helper()
	f, _, e := c.Create(dir, name, 0o644, true, false)
	if e != 0 {
		t.Fatalf("create %s: %v", name, e)
	}
	if e := f.WriteAt([]byte(body), 0); e != 0 {
		t.Fatalf("write %s: %v", name, e)
	}
	if e := f.Close(); e != 0 {
		t.Fatalf("close %s: %v", name, e)
	}
	return f.Ino
}

// esRig: writer a (leases on or off) on metad; reader b on metad directly or
// through a hostd (interest filtered).
func esRig(t *testing.T, leases bool, via, cto string) (a, b *Client) {
	mk := func(id, ops, http string, noLeases bool) *Client {
		c, err := New(Config{Metad: ops, HTTP: http, Vol: "es", Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: noLeases, CTO: cto})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	if via == "hostd" {
		r := newFilterRig(t, true)
		return mk("w", r.mdOps, r.mdHTP, !leases), mk("r", r.hOps, r.hHTP, true)
	}
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	t.Cleanup(s.Close)
	return mk("w", ol.Addr().String(), hl.Addr().String(), !leases), mk("r", ol.Addr().String(), hl.Addr().String(), true)
}

// esStall: the reader's applier has had a frame waiting for longer than
// maxApplyLag (as when a big batch frame is being applied): fresh() is false
// until esUnstall. Only meaningful while the applier is idle (recv gate held).
func esStall(c *Client)   { c.pendSince.Store(time.Now().Add(-time.Second).UnixNano()) }
func esUnstall(c *Client) { c.pendSince.Store(0) }

// esDrain waits until the reader applied every frame it received.
func esDrain(t *testing.T, c *Client) {
	t.Helper()
	waitFor(t, func() bool {
		c.emu.Lock()
		defer c.emu.Unlock()
		return len(c.evq) == 0 && c.applying == nil
	})
}

func esRead(t *testing.T, f *File) string {
	t.Helper()
	b, _, e := f.ReadAll()
	if e != 0 {
		t.Fatalf("read: %v", e)
	}
	return string(b)
}

type esState struct {
	a, b       *Client
	d          uint64
	i0, i1, i2 uint64 // f's inodes: original, intermediate, current
	keep       *File  // b's handle on i0, opened before the replacements
}

// esSetup: f = i0 ("v0") cached by b (and open on b if keep); b's stream is
// then held upstream while a replaces f twice by rename (i1 "v1", i2 "v2"),
// both committed. Then b's held frames are released up to i2's events, so
// b's cache shows the intermediate state f -> i1.
func esSetup(t *testing.T, leases bool, via string, keep bool, cto string) *esState {
	a, b := esRig(t, leases, via, cto)
	din, e := a.Mkdir(wire2.RootIno, "d", 0o755)
	if e != 0 {
		t.Fatal(e)
	}
	s := &esState{a: a, b: b, d: din.Ino}
	if leases {
		waitLease(t, a, s.d)
	}
	s.i0 = esWrite(t, a, s.d, "f", "v0")
	pfE(t, "a fsync", a.flushFor(s.d), 0)
	waitFor(t, func() bool { in, e := b.Lookup(s.d, "f"); return e == 0 && in.Ino == s.i0 && in.Size == 2 })
	pfWarm(t, b, s.d)
	if keep {
		f, e := b.OpenIno(s.i0, false)
		pfE(t, "b open f (i0)", e, 0)
		if got := esRead(t, f); got != "v0" {
			t.Fatalf("b read i0: %q", got)
		}
		s.keep = f
	}
	esDrain(t, b)
	// b's own reads pinned f until its stream passes them: wait, so b's
	// lookup is answered from its cache as on a quiet stream
	waitFor(t, func() bool { return !b.namePinned(s.d, "f") && !b.attrPinned(s.i0) })
	b.testRecv.hold()
	// a frame that slipped in before the hold may still be applying (and
	// pin): settle again with the gate closed
	esDrain(t, b)
	waitFor(t, func() bool { return b.fresh() && !b.namePinned(s.d, "f") && !b.attrPinned(s.i0) })
	// and b has f -> i0 cached (a read that raced an event is not cached)
	waitFor(t, func() bool {
		b.mu.Lock()
		d := b.dirs[s.d]
		ok := d != nil && d.ents["f"].Ino == s.i0 && b.inodes[s.i0] != nil
		b.mu.Unlock()
		if !ok {
			b.Lookup(s.d, "f")
		}
		return ok
	})
	s.i1 = esWrite(t, a, s.d, "tmp", "v1")
	pfE(t, "a rename 1", a.Rename(s.d, "tmp", s.d, "f", 0), 0)
	pfE(t, "a fsync 1", a.flushFor(s.d), 0)
	s.i2 = esWrite(t, a, s.d, "tmp", "v2")
	pfE(t, "a rename 2", a.Rename(s.d, "tmp", s.d, "f", 0), 0)
	pfE(t, "a fsync 2", a.flushFor(s.d), 0)
	t.Cleanup(func() { b.releaseRecv(nil) })
	return s
}

// replay: b's stream delivers everything before i2's first event.
func (s *esState) replay(t *testing.T) {
	names := func(e *wire2.Event) bool {
		return e.Ino == s.i2 || e.Ino2 == s.i2 || (e.Inode != nil && e.Inode.Ino == s.i2)
	}
	g := &s.b.testRecv
	waitFor(t, func() bool { // every frame up to i2's has reached the gate
		g.mu.Lock()
		defer g.mu.Unlock()
		for _, es := range g.buf {
			for i := range es.Events {
				if names(&es.Events[i]) {
					return true
				}
			}
		}
		return false
	})
	s.b.releaseRecv(names)
	esDrain(t, s.b)
}

func esVariants(t *testing.T, f func(t *testing.T, leases bool, via string)) {
	for _, leases := range []bool{true, false} {
		for _, via := range []string{"direct", "hostd"} {
			leases, via := leases, via
			t.Run(fmt.Sprintf("leases=%v/%s", leases, via), func(t *testing.T) { f(t, leases, via) })
		}
	}
}

// The harness's (and the kernel's) sequence: lookup + open, and once more
// after ESTALE. The retry must reach the current file.
func TestEstaleRetriedLookupReachesNewFile(t *testing.T) {
	esVariants(t, func(t *testing.T, leases bool, via string) {
		s := esSetup(t, leases, via, false, "")
		b := s.b
		in, e := b.Lookup(s.d, "f")
		pfE(t, "b lookup 1", e, 0)
		if in.Ino != s.i0 {
			t.Fatalf("b lookup 1: ino %d, want the cached i0 %d (the stream is held)", in.Ino, s.i0)
		}
		esStall(b) // the open finds the applier behind: getattr asks metad
		_, e = b.OpenIno(in.Ino, false)
		esUnstall(b)
		pfE(t, "b open i0 (replaced, gone at metad)", e, syscall.ESTALE)
		s.replay(t) // the lagging stream now shows f -> i1 (dead as well)
		in, e = b.Lookup(s.d, "f")
		pfE(t, "b lookup 2", e, 0)
		if in.Ino != s.i2 {
			t.Fatalf("b lookup 2 after ESTALE: ino %d, want i2 %d (i0 %d, i1 %d): the cache answered for a name metad just disproved", in.Ino, s.i2, s.i0, s.i1)
		}
		esStall(b)
		f, e := b.OpenIno(in.Ino, false)
		esUnstall(b)
		pfE(t, "b open 2", e, 0)
		if got := esRead(t, f); got != "v2" {
			t.Fatalf("b read f: %q, want v2", got)
		}
		f.Close()
	})
}

// OpenName (lookup + open, one in-client retry against metad): the
// application sees the current file, never ESTALE for a name that exists,
// and a true ENOENT once the name is gone. -cto strict: every open asks
// metad while lookups are answered from the (lagging) cache; the stream
// replays the intermediate state between the two attempts.
func TestEstaleOpenNameSeesNewFileOrENOENT(t *testing.T) {
	esVariants(t, func(t *testing.T, leases bool, via string) {
		s := esSetup(t, leases, via, false, "strict")
		b := s.b
		hook := func() { s.replay(t) }
		testOpenRetry.Store(&hook)
		defer testOpenRetry.Store(nil)
		f, e := b.OpenName(s.d, "f", false)
		pfE(t, "b open f", e, 0)
		if f.Ino != s.i2 {
			t.Fatalf("b open f: ino %d, want i2 %d", f.Ino, s.i2)
		}
		if got := esRead(t, f); got != "v2" {
			t.Fatalf("b read f: %q, want v2", got)
		}
		f.Close()
		testOpenRetry.Store(nil)
		// f removed for real while b still lags: a true ENOENT
		pfE(t, "a unlink f", s.a.Unlink(s.d, "f"), 0)
		pfE(t, "a fsync", s.a.flushFor(s.d), 0)
		_, e = b.OpenName(s.d, "f", false)
		pfE(t, "b open f after unlink", e, syscall.ENOENT)
	})
}

// Open handles keep POSIX semantics: the file b opened before it was replaced
// stays readable and fstat-able (nlink 0) until close, and is not switched to
// the new file, even when metad has already answered that the inode is gone.
func TestEstaleOpenHandleOfReplacedFile(t *testing.T) {
	esVariants(t, func(t *testing.T, leases bool, via string) {
		s := esSetup(t, leases, via, true, "")
		b := s.b
		esStall(b)
		if _, e := b.getattr(s.i0, false); e != syscall.ENOENT { // metad: i0 is gone
			t.Fatalf("b getattr i0: %v, want ENOENT", e)
		}
		esUnstall(b)
		n := &node{c: b, ino: s.i0}
		var ao fuse.AttrOut
		esStall(b)
		e := n.Getattr(context.Background(), nil, &ao)
		esUnstall(b)
		pfE(t, "fstat on the open handle", e, 0)
		if ao.Nlink != 0 || ao.Size != 2 {
			t.Fatalf("fstat on the open handle: nlink %d size %d, want 0 and 2", ao.Nlink, ao.Size)
		}
		if got := esRead(t, s.keep); got != "v0" {
			t.Fatalf("read on the open handle: %q, want v0", got)
		}
		var si fuse.SetAttrIn
		si.Valid = fuse.FATTR_SIZE
		si.Size = 1
		esStall(b)
		e = n.Setattr(context.Background(), nil, &si, &ao)
		esUnstall(b)
		pfE(t, "ftruncate on the open handle", e, 0)
		if got := esRead(t, s.keep); got != "v" {
			t.Fatalf("read after ftruncate: %q, want v", got)
		}
		s.keep.Close()
		// and the name reaches the current file
		f, e := b.OpenName(s.d, "f", false)
		pfE(t, "b open f", e, 0)
		if got := esRead(t, f); got != "v2" {
			t.Fatalf("b read f: %q, want v2", got)
		}
		f.Close()
	})
}

// No gap between naming an inode and opening it: the writer replaces f
// again between the reader's (metad-answered) lookup and its open. The open
// uses the lookup's own record, so the reader gets the version the name had
// at the lookup, never ESTALE.
func TestOpenNameNoGapBetweenLookupAndOpen(t *testing.T) {
	esVariants(t, func(t *testing.T, leases bool, via string) {
		s := esSetup(t, leases, via, false, "strict")
		b := s.b
		replay := func() { s.replay(t) }
		testOpenRetry.Store(&replay)
		defer testOpenRetry.Store(nil)
		n := 0
		gap := func() { // after each lookup: f replaced once more and committed
			n++
			esWrite(t, s.a, s.d, "tmp", fmt.Sprintf("g%d", n))
			pfE(t, "a rename (gap)", s.a.Rename(s.d, "tmp", s.d, "f", 0), 0)
			pfE(t, "a fsync (gap)", s.a.flushFor(s.d), 0)
		}
		testOpenGap.Store(&gap)
		defer testOpenGap.Store(nil)
		f, e := b.OpenName(s.d, "f", false)
		pfE(t, "b open f with a replace between lookup and open", e, 0)
		if got := esRead(t, f); got != "v2" && (got == "" || got[0] != 'g') {
			t.Fatalf("b read f: %q", got)
		}
		f.Close()
	})
}
