package client2

import (
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A lease load whose listing was read before an event in the dir that the
// stream applied before the load could install it (the grant was recalled
// mid-load by the client whose change the event is): the load must not put
// the older listing back. Here another client renames a new inode over ref
// while a's load is paused between its read and its install.
func TestLeaseLoadDoesNotUndoAnAppliedEvent(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "refs")
	mk := func(name, data string) uint64 {
		f, _, e := b.Create(d, name, 0o644, true, false)
		if e != 0 {
			t.Fatal(e)
		}
		f.WriteAt([]byte(data), 0)
		if e := f.Fsync(); e != 0 {
			t.Fatal(e)
		}
		f.Close()
		return f.Ino
	}
	mk("r", "old")
	newIno := mk("r.lock", "new")
	waitFor(t, func() bool { in, e := a.Lookup(d, "r.lock"); return e == 0 && in.Ino == newIno })
	var once sync.Once
	lh := func(c *Client, dir uint64) {
		if c != a || dir != d {
			return
		}
		once.Do(func() {
			// the rename waits for a's lease to be recalled (or to expire)
			done := make(chan syscall.Errno, 1)
			go func() { done <- b.Rename(d, "r.lock", d, "r", 0) }()
			select {
			case e := <-done:
				if e != 0 {
					t.Errorf("rename: %v", e)
				}
			case <-time.After(20 * time.Second):
				t.Error("rename did not complete")
			}
			// a's stream applies it
			for t0 := time.Now(); ; time.Sleep(10 * time.Millisecond) {
				a.mu.Lock()
				ino := uint64(0)
				if dc := a.dirs[d]; dc != nil {
					ino = dc.ents["r"].Ino
				}
				a.mu.Unlock()
				if ino == newIno || time.Since(t0) > 10*time.Second {
					break
				}
			}
		})
	}
	testLoadHook.Store(&lh)
	defer testLoadHook.Store(nil)
	a.requestLease(d, "busy")
	time.Sleep(3 * time.Second)
	testLoadHook.Store(nil)
	r, _ := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "r"})
	if r == nil || r.Inode == nil || r.Inode.Ino != newIno {
		t.Fatal("the rename did not happen")
	}
	for t0 := time.Now(); !a.fresh() || a.olderThanApplied(r.At); time.Sleep(10 * time.Millisecond) {
		if time.Since(t0) > 10*time.Second {
			t.Fatal("a's stream never caught up")
		}
	}
	in, e := a.Lookup(d, "r")
	if e != 0 || in.Ino != newIno {
		t.Fatalf("a's lookup of r after the rename: ino %d (errno %v), want %d: the lease load put the older listing back", in.Ino, e, newIno)
	}
}
