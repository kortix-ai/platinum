package client2

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A lookup reply that raced an event: the reply (ref -> old inode) passed
// its freshness checks, then, before it was written into the cache, the
// stream applied a rename of a new inode over ref. The fill must not undo
// that event: a later cached lookup answers the new inode (the ref update
// that read the old one built a second update on the same base).
func TestFillDoesNotUndoARacingEvent(t *testing.T) {
	a, b, _ := realPair(t, nil)
	a.cfg.NoLeases, b.cfg.NoLeases = true, true
	d := sharedMkdir(t, b, 1, "refs")
	mk := func(name, data string) uint64 {
		f, _, e := b.Create(d, name, 0o644, true, false)
		if e != 0 {
			t.Fatal(e)
		}
		if e := f.WriteAt([]byte(data), 0); e != 0 {
			t.Fatal(e)
		}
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
	var fired atomic.Bool
	fh := func(c *Client) {
		if c != a {
			return
		}
		once.Do(func() {
			fired.Store(true)
			if e := b.Rename(d, "r.lock", d, "r", 0); e != 0 {
				t.Errorf("rename: %v", e)
			}
			time.Sleep(300 * time.Millisecond) // the event reaches a (and, without the fix, is applied)
		})
	}
	testFillHook.Store(&fh)
	defer testFillHook.Store(nil)
	// a server lookup whose reply names the old inode (repeated until one
	// fill reaches the hook: a busy applier makes a fill skip the cache)
	for i := 0; !fired.Load(); i++ {
		if i > 200 {
			t.Fatal("no fill reached the hook")
		}
		if _, e := a.lookupAt(d, "r", true); e != 0 {
			t.Fatal(e)
		}
	}
	testFillHook.Store(nil)
	// a's stream has applied the rename (its stamp is what b's server lookup reports)
	r, _ := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "r"})
	if r == nil || r.Inode == nil || r.Inode.Ino != newIno {
		t.Fatal("the rename is not visible at metad")
	}
	for t0 := time.Now(); !a.fresh() || a.olderThanApplied(r.At); time.Sleep(10 * time.Millisecond) {
		if time.Since(t0) > 10*time.Second {
			t.Fatal("a's stream never caught up")
		}
	}
	in, e := a.Lookup(d, "r")
	if e != 0 || in.Ino != newIno {
		t.Fatalf("a's cached lookup of r after the rename: ino %d (errno %v), want %d: the racing fill rolled the cache back", in.Ino, e, newIno)
	}
}
