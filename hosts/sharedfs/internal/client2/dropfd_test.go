package client2

import (
	mrand "math/rand"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// swarm x1k/x10k: 1 in ~360k reads of a final file returned 0 bytes. An open
// takes the inode's data cache (c.file) and only then counts itself open; if
// the rename that replaces that inode is applied in between, dropFile sees
// opens == 0, deletes the cache file and forgets fd, and the open then reads
// a fresh, empty cache file that the old fd still believes holds the data.
func TestOpenRacingDropReadsData(t *testing.T) {
	a, b, _ := realPair(t, nil)
	f, _, e := a.Create(wire2.RootIno, "f", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	data := make([]byte, 4096)
	for i := range data {
		data[i] = 'x'
	}
	f.WriteAt(data, 0)
	f.Close()
	time.Sleep(100 * time.Millisecond)
	in, e := b.Lookup(wire2.RootIno, "f")
	if e != 0 {
		t.Fatal(e)
	}
	rf, e := b.OpenIno(in.Ino, false) // b caches the data
	if e != 0 {
		t.Fatal(e)
	}
	if got, _, _ := rf.ReadAll(); len(got) != 4096 {
		t.Fatalf("first read %d bytes", len(got))
	}
	rf.Close()
	fd, _ := b.file(in.Ino) // an open has taken fd ...
	b.dropFile(in.Ino)      // ... when an event drops the inode's cache
	rf, e = b.openFD(fd, in.Ino, false)
	if e != 0 {
		t.Fatal(e)
	}
	got, _, _ := rf.ReadAll()
	rf.Close()
	if len(got) != 4096 {
		t.Fatalf("read after a racing drop: %d bytes, want 4096", len(got))
	}
}

// The window the first fix left in node.Open: the drop lands after the
// dropped check but before opens++. liveFD returns fd locked, so the check
// and the count are one critical section; here the drop happens inside prep
// (as an event applied between c.file and the lock would).
func TestLiveFDDropDuringPrep(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino := dropfdFile(t, a, b, "p")
	fd, _ := b.file(ino)
	first := true
	got, errno := b.liveFD(ino, fd, func(f *fileData) syscall.Errno {
		if first {
			first = false
			b.dropFile(ino)
		}
		return 0
	})
	if errno != 0 {
		t.Fatal(errno)
	}
	if got == fd || got.dropped {
		t.Fatalf("liveFD returned the dropped fd")
	}
	got.mu.Unlock()
}

// -race stress: opens (FUSE node.Open and the library OpenIno) racing one
// dropFile of the inode's (warm) data cache at a random point of the open
// (the inode is alive at metad, so every read must see all of its bytes).
// The window between c.file and the fd lock is too narrow to hit reliably
// here; TestOpenRacingDropReadsData and TestLiveFDDropDuringPrep pin it.
// This one is for the race detector over the concurrent paths.
func TestOpenDropStress(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino := dropfdFile(t, a, b, "s")
	n := 1000
	if testing.Short() {
		n = 100
	}
	read := func(i int, viaNode bool) []byte {
		if viaNode {
			_, h := openNode(t, b, ino, syscall.O_RDONLY)
			buf := make([]byte, 8192)
			rr, errno := h.Read(bg, buf, 0)
			got, _ := rr.Bytes(buf)
			h.Release(bg)
			if errno != 0 {
				t.Fatalf("iteration %d: read %v", i, errno)
			}
			return append([]byte(nil), got...)
		}
		f, errno := b.OpenIno(ino, false)
		if errno != 0 {
			t.Fatalf("iteration %d: open %v", i, errno)
		}
		got, _, _ := f.ReadAll()
		f.Close()
		return got
	}
	bad := 0
	for i := 0; i < n; i++ {
		viaNode := i%2 == 0
		read(i, viaNode) // warm: the cache holds the data
		var wg sync.WaitGroup
		wg.Add(1)
		spin := mrand.Intn(60)
		go func() {
			defer wg.Done()
			for j := 0; j < spin; j++ { // land the drop somewhere inside the open
				runtime.Gosched()
			}
			b.dropFile(ino)
		}()
		got := read(i, viaNode)
		wg.Wait()
		if len(got) != 4096 || got[4095] != 'x' {
			bad++
			t.Errorf("iteration %d (node.Open=%v): %d bytes", i, viaNode, len(got))
		}
	}
	if bad > 0 {
		t.Fatalf("%d of %d reads racing a drop were short", bad, n)
	}
}

// A setattr-truncate whose fd is dropped mid-way (Setattr takes c.file, then
// truncates and publishes without counting itself open). dropFile only drops
// an inode that is gone at metad (last link replaced or unlinked), and
// publishOnce does nothing for a gone fd: the truncate lands on an
// unreachable inode, as if it had been ordered before the rename. Nothing
// is committed, nothing is resurrected, the replacement is untouched.
func TestTruncateRacingDropIsHarmless(t *testing.T) {
	a, b, mk := realPair(t, nil)
	old := dropfdFile(t, a, b, "f")
	g, _, e := a.Create(wire2.RootIno, "g", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	g.WriteAt([]byte("replacement"), 0)
	g.Close()
	fd, _ := b.file(old) // Setattr took the fd (prepFile done) ...
	if e := a.Rename(wire2.RootIno, "g", wire2.RootIno, "f", 0); e != 0 {
		t.Fatal(e)
	}
	b.dropFile(old) // ... the rename's event dropped it
	terr := fd.truncate(100)
	perr := fd.publish()
	t.Logf("truncate on the dropped fd: %v, publish: %v", terr, perr)
	c := mk("c3")
	in, e := c.Lookup(wire2.RootIno, "f")
	if e != 0 || in.Ino == old {
		t.Fatalf("lookup f: %+v %v", in, e)
	}
	f, e := c.OpenIno(in.Ino, false)
	if e != 0 {
		t.Fatal(e)
	}
	got, _, _ := f.ReadAll()
	f.Close()
	if string(got) != "replacement" {
		t.Fatalf("replacement reads %q", got)
	}
	if _, e := c.call(wire2.Req{Op: wire2.OGetattr, Ino: old}); e == 0 {
		t.Fatalf("the replaced inode %d is alive again", old)
	}
}

// dropfdFile: a creates name with 4096 bytes, b has it cached.
func dropfdFile(t *testing.T, a, b *Client, name string) uint64 {
	t.Helper()
	f, _, e := a.Create(wire2.RootIno, name, 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	data := make([]byte, 4096)
	for i := range data {
		data[i] = 'x'
	}
	f.WriteAt(data, 0)
	f.Close()
	time.Sleep(100 * time.Millisecond)
	in, e := b.Lookup(wire2.RootIno, name)
	if e != 0 {
		t.Fatal(e)
	}
	rf, e := b.OpenIno(in.Ino, false)
	if e != 0 {
		t.Fatal(e)
	}
	if got, _, _ := rf.ReadAll(); len(got) != 4096 {
		t.Fatalf("first read %d bytes", len(got))
	}
	rf.Close()
	return in.Ino
}
