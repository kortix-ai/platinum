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

// Metadata round trips of two tree walks that used to pay one synchronous
// metad call per file: `ls -lR` (listxattr on every inode) and `rm -rf` of a
// tree another mount created (and still leases).

func metaPair(t *testing.T) (*metad.Server, func(string) *Client) {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	s, err := metad.New(cfg, metad.NewMemKV())
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	var all []*Client
	t.Cleanup(func() {
		for _, c := range all {
			c.Close()
		}
		s.Close()
	})
	return s, func(id string) *Client {
		c, err := New(Config{Metad: ol.Addr().String(), HTTP: hl.Addr().String(), Vol: "mb", Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		all = append(all, c)
		return c
	}
}

func opN(s *metad.Server, op string) int64 {
	return s.Stats()["ops"].(map[string]metad.OpStatsOut)[op].N
}

// tree: under root, dirs d0..d(nd-1) of nf files each, created by c the way
// a tar or a writer loop does (dir ops through the auto lease).
func makeTree(t *testing.T, c *Client, root uint64, nd, nf int) []uint64 {
	var dirs []uint64
	for i := 0; i < nd; i++ {
		d, _, errno := c.createEntry(wire2.OMkdir, root, fmt.Sprintf("d%d", i), 0o755, 0, 0, true, "", 0)
		if errno != 0 {
			t.Fatalf("mkdir: %v", errno)
		}
		for j := 0; j < nf; j++ {
			if _, _, errno := c.createEntry(wire2.OCreate, d.Ino, fmt.Sprintf("f%d", j), 0o644, 0, 0, true, "", 0); errno != 0 {
				t.Fatalf("create: %v", errno)
			}
		}
		dirs = append(dirs, d.Ino)
	}
	if errno := c.flushFor(root); errno != 0 {
		t.Fatal(errno)
	}
	for _, d := range dirs {
		if errno := c.flushFor(d); errno != 0 {
			t.Fatal(errno)
		}
	}
	return dirs
}

// lsLR: what GNU `ls -lR` asks per entry: readdir, lookup, listxattr.
func lsLR(t *testing.T, c *Client, dir uint64) int {
	ents, errno := c.readdir(dir)
	if errno != 0 {
		t.Fatalf("readdir: %v", errno)
	}
	n := 0
	for _, e := range ents {
		if _, errno := c.lookup(dir, e.Name); errno != 0 {
			t.Fatalf("lookup %s: %v", e.Name, errno)
		}
		if _, errno := c.xattrs(e.Ino); errno != 0 {
			t.Fatalf("listxattr %s: %v", e.Name, errno)
		}
		n++
		if e.Type == "d" {
			n += lsLR(t, c, e.Ino)
		}
	}
	return n
}

func TestLsLRNoXattrRoundTrips(t *testing.T) {
	s, mk := metaPair(t)
	a, b := mk("a"), mk("b")
	root := sharedMkdir(t, a, wire2.RootIno, "src")
	const nd, nf = 10, 200
	makeTree(t, a, root, nd, nf)
	tagged := sharedMkdir(t, a, root, "tagged")
	tf, _, _ := a.createEntry(wire2.OCreate, tagged, "x", 0o644, 0, 0, true, "", 0)
	a.flushFor(tagged)
	if errno := a.xattrOp(wire2.Req{Op: wire2.OSetxattr, Ino: tf.Ino, Name: "user.k", Data: []byte("v")}); errno != 0 {
		t.Fatal(errno)
	}

	// b's stream has applied a's writes (fills racing an applied event are
	// not cached, by design: a cold mount is idle)
	waitFor(t, func() bool { g := b.evGen.Load(); time.Sleep(50 * time.Millisecond); return b.evGen.Load() == g })

	// the creating mount right after the writes, then a cold mount
	for _, tc := range []struct {
		name string
		c    *Client
	}{{"creator", a}, {"live other mount", b}, {"cold mount", mk("c")}} {
		x0 := opN(s, wire2.OGetxattrs)
		t0 := time.Now()
		n := lsLR(t, tc.c, root)
		x := opN(s, wire2.OGetxattrs) - x0
		t.Logf("ls -lR %s: %d entries, %d getxattrs RPCs, %v", tc.name, n, x, time.Since(t0).Round(time.Millisecond))
		if x > 2 { // the one inode that has xattrs (and its dir, at most)
			t.Errorf("%s: %d getxattrs RPCs for %d entries: want ~0", tc.name, x, n)
		}
		xs, errno := tc.c.xattrs(tf.Ino)
		if errno != 0 || len(xs) != 1 || xs[0].Name != "user.k" {
			t.Fatalf("%s: xattrs of the tagged file: %v %v", tc.name, xs, errno)
		}
	}

	// a set on A after B cached "none" is seen by B (EvAttr drops it)
	f0 := dirIno(t, b, root, "d0")
	ents, _ := b.readdir(f0)
	var victim uint64
	for _, e := range ents {
		if e.Name == "f7" {
			victim = e.Ino
		}
	}
	if xs, _ := b.xattrs(victim); len(xs) != 0 {
		t.Fatalf("f7 has xattrs: %v", xs)
	}
	if errno := a.xattrOp(wire2.Req{Op: wire2.OSetxattr, Ino: victim, Name: "user.new", Data: []byte("1")}); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { xs, _ := b.xattrs(victim); return len(xs) == 1 && xs[0].Name == "user.new" })
	// and a remove
	if errno := a.xattrOp(wire2.Req{Op: wire2.ORemovexattr, Ino: victim, Name: "user.new"}); errno != 0 {
		t.Fatal(errno)
	}
	waitFor(t, func() bool { xs, _ := b.xattrs(victim); return len(xs) == 0 })
}

func dirIno(t *testing.T, c *Client, parent uint64, name string) uint64 {
	in, errno := c.lookup(parent, name)
	if errno != 0 {
		t.Fatalf("lookup %s: %v", name, errno)
	}
	return in.Ino
}

// rmRF: what `rm -rf` sends: readdir, then unlink / rmdir bottom up.
func rmRF(t *testing.T, c *Client, parent uint64, name string, ino uint64) int {
	ents, errno := c.readdir(ino)
	if errno != 0 {
		t.Fatalf("readdir: %v", errno)
	}
	n := 0
	for _, e := range ents {
		if e.Type == "d" {
			n += rmRF(t, c, ino, e.Name, e.Ino)
			continue
		}
		if errno := c.unlinkEntry(ino, e.Name, e.Ino); errno != 0 {
			t.Fatalf("unlink %s: %v", e.Name, errno)
		}
		n++
	}
	if errno := c.rmdirEntry(parent, name); errno != 0 {
		t.Fatalf("rmdir %s: %v", name, errno)
	}
	return n + 1
}

func TestRmRFOfAnotherMountsTree(t *testing.T) {
	s, mk := metaPair(t)
	a, b := mk("a"), mk("b")
	root := sharedMkdir(t, a, wire2.RootIno, "w")
	const nd, nf = 8, 250
	makeTree(t, a, root, nd, nf) // a keeps its leases (a live writer host)
	waitFor(t, func() bool { return len(a.dl.leases) > 0 })
	waitFor(t, func() bool { g := b.evGen.Load(); time.Sleep(50 * time.Millisecond); return b.evGen.Load() == g }) // b has a's tree
	u0, bt0 := opN(s, wire2.OUnlink), opN(s, wire2.OBatch)
	t0 := time.Now()
	n := rmRF(t, b, wire2.RootIno, "w", root)
	if errno := b.flushFor(wire2.RootIno); errno != 0 {
		t.Fatal(errno)
	}
	el := time.Since(t0)
	u, bt := opN(s, wire2.OUnlink)-u0, opN(s, wire2.OBatch)-bt0
	t.Logf("rm -rf of a's tree from b: %d entries in %v (%.0f/s), %d shared unlink RPCs, %d batches", n, el.Round(time.Millisecond), float64(n)/el.Seconds(), u, bt)
	// per dir: the ops before the auto lease (autoLeaseOps) plus the grant's flight
	if u > int64(nd*(autoLeaseOps+16)) {
		t.Errorf("%d of %d removals were synchronous unlink RPCs", u, n)
	}
	if _, errno := a.lookup(wire2.RootIno, "w"); errno != syscall.ENOENT {
		t.Fatalf("a still sees the tree: %v", errno)
	}
}
