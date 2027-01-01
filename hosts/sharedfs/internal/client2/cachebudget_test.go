package client2

import (
	"bytes"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func setBudget(c *Client, inodes, dirents, lists int) {
	c.mu.Lock()
	on := c.budgetsOn()
	c.bud.maxInodes, c.bud.maxDirents, c.bud.maxListEnts = inodes, dirents, lists
	for ino := range c.inodes {
		c.bud.ic.add(ino)
	}
	for d := range c.dirs {
		c.bud.dc.add(d)
	}
	c.mu.Unlock()
	if !on {
		go c.evictor()
	}
}

func clock3(t *testing.T) {
	var k clock
	for i := uint64(1); i <= 5; i++ {
		k.add(i)
	}
	// one lap clears the bits new entries start with
	if got := k.sweep(5, 5, func(uint64) bool { return true }, func(uint64) bool { return false }); len(got) != 0 {
		t.Fatalf("evicted fresh entries %v", got)
	}
	k.touch(2)
	k.touch(4)
	got := k.sweep(2, 100, func(uint64) bool { return true }, func(x uint64) bool { return x == 1 })
	// 1 kept, 2 has its bit (cleared, survives), 3 evicted, 4 survives, 5 evicted
	if fmt.Sprint(got) != "[3 5]" {
		t.Fatalf("clock evicted %v", got)
	}
}

func TestClockSecondChance(t *testing.T) { clock3(t) }

func readIn(t *testing.T, c *Client, dir uint64, name string) []byte {
	t.Helper()
	in, errno := c.lookup(dir, name)
	if errno != 0 {
		t.Fatalf("lookup %s: %v", name, errno)
	}
	in, errno = c.getattr(in.Ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	fd, _ := c.file(in.Ino)
	fd.observe(in)
	fd.mu.Lock()
	fd.ensureCurrent()
	sz := fd.size
	fd.mu.Unlock()
	buf := make([]byte, sz)
	n, err := fd.read(buf, 0)
	if err != nil {
		t.Fatal(err)
	}
	return buf[:n]
}

// Under a budget far below the working set, eviction drops clean records
// only: dirty file data and a lease's unflushed creates survive it and
// reach metad intact.
func TestEvictionKeepsDirtyAndLeased(t *testing.T) {
	a, b, _ := realPair(t, nil)
	big := sharedMkdir(t, a, 1, "big")
	for i := 0; i < 1000; i++ {
		ino, _ := b.allocIno()
		if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: big, Name: fmt.Sprintf("c%04d", i), Mode: 0o644, NewIno: ino}); errno != 0 {
			t.Fatal(errno)
		}
	}
	// dirty, unpublished data in a shared dir
	sh := sharedMkdir(t, a, 1, "sh")
	type dirty struct {
		dir  uint64
		name string
		data []byte
		fd   *fileData
	}
	var ds []dirty
	for i := 0; i < 30; i++ {
		ino, _ := a.allocIno()
		name := fmt.Sprintf("d%02d", i)
		r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: sh, Name: name, Mode: 0o644, NewIno: ino})
		if errno != 0 {
			t.Fatal(errno)
		}
		a.putInode(r.Inode)
		fd, _ := a.file(r.Inode.Ino)
		fd.observe(r.Inode)
		data := []byte(fmt.Sprintf("dirty shared %d", i))
		if _, err := fd.write(data, 0); err != nil {
			t.Fatal(err)
		}
		ds = append(ds, dirty{sh, name, data, fd})
	}
	// a lease with local creates and dirty data not yet flushed
	L := sharedMkdir(t, a, 1, "L")
	a.requestLease(L, "test")
	waitLease(t, a, L)
	for i := 0; i < 50; i++ {
		name := fmt.Sprintf("l%02d", i)
		in, _, handled, errno := a.leasedNew(wire2.OCreate, L, name, 0o644, 0, 0, true, "")
		if !handled || errno != 0 {
			t.Fatalf("leased create: %v %v", handled, errno)
		}
		fd, _ := a.file(in.Ino)
		fd.observe(in)
		data := []byte(fmt.Sprintf("dirty leased %d", i))
		if _, err := fd.write(data, 0); err != nil {
			t.Fatal(err)
		}
		ds = append(ds, dirty{L, name, data, fd})
	}
	// pressure: a reads the big dir and every record in it, lists dirs
	setBudget(a, 100, 300, 100)
	if _, errno := a.readdir(big); errno != 0 {
		t.Fatal(errno)
	}
	for i := 0; i < 1000; i++ {
		if _, errno := a.lookup(big, fmt.Sprintf("c%04d", i)); errno != 0 {
			t.Fatal(errno)
		}
		if i%100 == 0 {
			listNames(t, &node{c: a, ino: big})
			listNames(t, &node{c: a, ino: L})
			listNames(t, &node{c: a, ino: sh})
			a.evictOnce()
		}
	}
	a.evictOnce()
	a.mu.Lock()
	ni, ev := len(a.inodes), a.bud.evictedInodes
	evd := a.bud.evictedDirs
	_, haveL := a.dirs[L]
	a.mu.Unlock()
	if ev == 0 || evd == 0 {
		t.Fatalf("nothing evicted: inodes=%d dirs=%d", ev, evd)
	}
	if ni > 100+len(ds)+5 {
		t.Fatalf("inode cache %d over budget + pinned", ni)
	}
	if !haveL {
		t.Fatal("the leased dir's listing was evicted")
	}
	// still a listing of the leased dir with every local create
	if got := listNames(t, &node{c: a, ino: L}); len(got) != 50 {
		t.Fatalf("leased dir lists %d entries", len(got))
	}
	for _, d := range ds {
		if !d.fd.isDirty() {
			t.Fatalf("%s lost its dirty state", d.name)
		}
		if errno := d.fd.publish(); errno != 0 {
			t.Fatalf("publish %s: %v", d.name, errno)
		}
	}
	// b's create in L recalls the lease: a flushes it
	ino, _ := b.allocIno()
	r, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: L, Name: "fromB", Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatalf("B create in L: %v", errno)
	}
	b.settle(r.Stamp)
	waitFor(t, func() bool { return a.leaseFor(L) == nil })
	for _, d := range ds {
		if got := readIn(t, b, d.dir, d.name); !bytes.Equal(got, d.data) {
			t.Fatalf("%s: b reads %q, want %q", d.name, got, d.data)
		}
	}
	t.Logf("evicted inodes=%d dirs=%d lists=%d; inode cache %d", ev, evd, a.bud.evictedLists, ni)
}

// The small-file bytes inode records carry (readdirplus) stay within their
// own partition: over it the records lose their bytes, never the records,
// and the files still read back whole.
func TestInlineBytesPartition(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "small")
	body := func(i int) []byte { return bytes.Repeat([]byte{byte(i)}, 4000) }
	for i := 0; i < 200; i++ {
		ino, _ := b.allocIno()
		data := body(i)
		if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: fmt.Sprintf("f%03d", i), Mode: 0o644, NewIno: ino,
			Size: int64(len(data)), Data: data, DataLen: len(data)}); errno != 0 {
			t.Fatal(errno)
		}
	}
	a.mu.Lock()
	a.bud.maxInline = 100 * 4000
	a.mu.Unlock()
	ents, errno := a.readdir(d)
	if errno != 0 {
		t.Fatal(errno)
	}
	for _, e := range ents { // records from metad, each with its bytes
		if _, errno := a.getattr(e.Ino, true); errno != 0 {
			t.Fatal(errno)
		}
	}
	count := func() (recs int, carried int64) {
		a.mu.Lock()
		defer a.mu.Unlock()
		for _, in := range a.inodes {
			if in.Type == "f" {
				recs++
				carried += int64(len(in.Inline))
			}
		}
		return
	}
	before, had := count()
	a.evictOnce()
	recs, carried := count()
	a.mu.Lock()
	stripped := a.bud.strippedInline
	a.mu.Unlock()
	if had <= 100*4000 {
		t.Fatalf("the listing brought %d inline bytes in %d records: nothing to trim", had, before)
	}
	if recs != before {
		t.Fatalf("%d file records cached after the trim, %d before (only bytes may go)", recs, before)
	}
	if stripped == 0 || carried > 100*4000 {
		t.Fatalf("inline bytes %d over the partition (stripped %d)", carried, stripped)
	}
	for i := 0; i < 200; i += 17 {
		if got := readIn(t, a, d, fmt.Sprintf("f%03d", i)); !bytes.Equal(got, body(i)) {
			t.Fatalf("f%03d reads %d bytes, want its 4000", i, len(got))
		}
	}
}

// A lease's first load of its dir is not covered by the lease until the
// lease is registered: an eviction in that window drops the listing. The
// lease must not then answer lookups in the dir from the emptied cache
// (every name ENOENT): it loads the dir again.
func TestGrantEvictedBeforeRegisterLoadsAgain(t *testing.T) {
	a, b, _ := realPair(t, nil)
	big := sharedMkdir(t, a, 1, "big")
	for i := 0; i < 200; i++ {
		ino, _ := b.allocIno()
		if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: big, Name: fmt.Sprintf("c%03d", i), Mode: 0o644, NewIno: ino}); errno != 0 {
			t.Fatal(errno)
		}
	}
	setBudget(a, 50, 50, 50)
	evicted := false
	hook := func(c *Client, dir uint64) {
		if c != a || dir != big {
			return
		}
		c.evictOnce()
		c.mu.Lock()
		evicted = c.dirs[big] == nil
		c.mu.Unlock()
	}
	testGrantHook.Store(&hook)
	t.Cleanup(func() { testGrantHook.Store(nil) })
	a.requestLease(big, "test")
	waitLease(t, a, big)
	testGrantHook.Store(nil)
	if !evicted {
		t.Fatal("the eviction in the grant window kept the listing: the test proves nothing")
	}
	for i := 0; i < 200; i++ {
		if _, errno := a.lookup(big, fmt.Sprintf("c%03d", i)); errno != 0 {
			t.Fatalf("lookup c%03d under the new lease: %v", i, errno)
		}
	}
}
