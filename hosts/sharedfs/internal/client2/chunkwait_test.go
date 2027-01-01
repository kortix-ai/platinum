package client2

import (
	"bytes"
	"crypto/rand"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// An fsync under a lease sends its batch while the chunk's PUT is still in
// flight (ReqL.Needs), and metad commits that batch only once the PUT is
// stored: while the PUT is held, another mount still reads the version
// before, and the fsync has not returned; once it lands, both see the new
// bytes. Waiting in the transaction (FoundationDB's way) and before it.
func TestBatchWaitsForItsChunks(t *testing.T) {
	for _, inTxn := range []bool{true, false} {
		t.Run(map[bool]string{true: "in-txn", false: "before-txn"}[inTxn], func(t *testing.T) {
			metad.SetTestNeedsInTxn(inTxn)
			defer metad.SetTestNeedsInTxn(false)
			batchWaitsForChunks(t)
		})
	}
}

func batchWaitsForChunks(t *testing.T) {
	a, b, _ := realPair(t, nil)
	if !b.k.chunkWait.Load() {
		t.Fatal("metad did not offer ChunkWait")
	}
	d := sharedMkdir(t, b, 1, "d")
	b.requestLease(d, "test")
	waitLease(t, b, d)
	f, _, errno := b.Create(d, "db", 0o644, false, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	want := make([]byte, 3*wire2.InlineMax+5000)
	rand.Read(want)
	if errno := f.WriteAt(want, 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.Fsync(); errno != 0 {
		t.Fatal(errno)
	}
	ver := func() uint64 {
		r, errno := a.call(wire2.Req{Op: wire2.OGetattr, Ino: f.fd.ino})
		if errno != 0 {
			t.Fatal(errno)
		}
		return r.Inode.Ver
	}
	v0 := ver()
	nb := b.stats.needBatches.Load()

	var mu sync.Mutex
	gate := make(chan struct{})
	held := make(chan string, 4)
	metad.SetTestPutHold(func(sha string) {
		mu.Lock()
		g := gate
		mu.Unlock()
		select {
		case held <- sha:
		default:
		}
		<-g
	})
	defer metad.SetTestPutHold(nil)
	page := make([]byte, 4096)
	rand.Read(page)
	copy(want[1000:], page)
	if errno := f.WriteAt(page, 1000); errno != 0 {
		t.Fatal(errno)
	}
	done := make(chan syscall.Errno, 1)
	go func() { done <- f.Fsync() }()
	<-held // the PUT reached metad and is held there
	waitFor(t, func() bool { return b.stats.needBatches.Load() > nb })
	time.Sleep(300 * time.Millisecond) // the batch is at metad, its PUT held
	select {
	case e := <-done:
		t.Fatalf("fsync returned (%v) while its chunk's PUT was held", e)
	default:
	}
	if v := ver(); v != v0 {
		t.Fatalf("metad committed the publish (ver %d -> %d) before its chunk was stored", v0, v)
	}
	mu.Lock()
	close(gate)
	gate = make(chan struct{})
	close(gate)
	mu.Unlock()
	if e := <-done; e != 0 {
		t.Fatal(e)
	}
	if v := ver(); v <= v0 {
		t.Fatalf("ver %d after the fsync, was %d", v, v0)
	}
	f.Close()
	g, errno := a.OpenIno(f.fd.ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	got := make([]byte, len(want)+10)
	n, errno := g.ReadAt(got, 0)
	if errno != 0 || !bytes.Equal(got[:n], want) {
		t.Fatalf("read back %d bytes, errno %v, equal %v", n, errno, bytes.Equal(got[:n], want))
	}
	g.Close()
}

// A write-behind PUT still in flight when the fsync publishes is named in
// the lease batch (wbOpen) rather than waited for before the batch goes;
// the batch still commits only once that PUT is stored.
func TestBatchNamesWriteBehindPuts(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	b.requestLease(d, "test")
	waitLease(t, b, d)
	f, _, errno := b.Create(d, "big", 0o644, false, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.WriteAt([]byte("x"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := f.Fsync(); errno != 0 {
		t.Fatal(errno)
	}
	ver := func() uint64 {
		r, errno := a.call(wire2.Req{Op: wire2.OGetattr, Ino: f.fd.ino})
		if errno != 0 {
			t.Fatal(errno)
		}
		return r.Inode.Ver
	}
	v0 := ver()

	gate := make(chan struct{})
	held := make(chan string, 8)
	metad.SetTestPutHold(func(sha string) {
		select {
		case held <- sha:
		default:
		}
		<-gate
	})
	defer metad.SetTestPutHold(nil)
	want := make([]byte, cs+4096)
	rand.Read(want)
	if errno := f.WriteAt(want, 0); errno != 0 { // completes chunk 0: its write-behind starts
		t.Fatal(errno)
	}
	<-held // chunk 0's write-behind PUT is at metad, held
	nb := b.stats.needBatches.Load()
	done := make(chan syscall.Errno, 1)
	go func() { done <- f.Fsync() }()
	waitFor(t, func() bool { return b.stats.wbNamed.Load() > 0 && b.stats.needBatches.Load() > nb })
	time.Sleep(300 * time.Millisecond) // the batch is at metad, both PUTs held
	select {
	case e := <-done:
		t.Fatalf("fsync returned (%v) while a write-behind PUT it names was held", e)
	default:
	}
	if v := ver(); v != v0 {
		t.Fatalf("metad committed the publish (ver %d -> %d) before its chunks were stored", v0, v)
	}
	close(gate)
	if e := <-done; e != 0 {
		t.Fatal(e)
	}
	f.Close()
	g, errno := a.OpenIno(f.fd.ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	got := make([]byte, len(want)+10)
	n, errno := g.ReadAt(got, 0)
	if errno != 0 || !bytes.Equal(got[:n], want) {
		t.Fatalf("read back %d bytes, errno %v, equal %v", n, errno, bytes.Equal(got[:n], want))
	}
	g.Close()
}
