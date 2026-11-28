package client2

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A create whose settle gave up (a's stream stalled): its result is applied
// late. If the stream has meanwhile applied the create and a newer change of
// the same name (b renames another file over it), the late apply must not
// put the older result back.
func TestLateOwnApplyDoesNotUndoANewerEvent(t *testing.T) {
	a, b, _ := realPair(t, nil)
	a.cfg.NoLeases, b.cfg.NoLeases = true, true
	d := sharedMkdir(t, b, 1, "refs")
	f, _, e := b.Create(d, "y", 0o644, true, false)
	if e != 0 {
		t.Fatal(e)
	}
	f.WriteAt([]byte("b"), 0)
	f.Fsync()
	f.Close()
	yIno := f.Ino
	waitFor(t, func() bool { in, e := a.Lookup(d, "y"); return e == 0 && in.Ino == yIno })
	// stall a's applier until released
	var stall atomic.Bool
	release := make(chan struct{})
	eh := func(c *Client, ev *wire2.Event) {
		if c == a && stall.Load() {
			<-release
		}
	}
	testEventHook.Store(&eh)
	defer testEventHook.Store(nil)
	var once sync.Once
	lh := func(c *Client) {
		if c != a {
			return
		}
		once.Do(func() {
			if e := b.Rename(d, "y", d, "x", 0); e != 0 {
				t.Errorf("rename: %v", e)
			}
			r, _ := b.call(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "x"})
			stall.Store(false)
			close(release)
			for t0 := time.Now(); r != nil && !a.appliedReached(r.At); time.Sleep(10 * time.Millisecond) {
				if time.Since(t0) > 10*time.Second {
					t.Error("a's stream never caught up")
					return
				}
			}
		})
	}
	testLateHook.Store(&lh)
	defer testLateHook.Store(nil)
	stall.Store(true)
	xf, _, e := a.Create(d, "x", 0o644, false, false) // settle times out: the result is applied late
	if e != 0 {
		t.Fatal(e)
	}
	xf.Close()
	testLateHook.Store(nil)
	for t0 := time.Now(); !a.fresh(); time.Sleep(10 * time.Millisecond) {
		if time.Since(t0) > 10*time.Second {
			t.Fatal("a never fresh")
		}
	}
	in, e := a.Lookup(d, "x")
	if e != 0 || in.Ino != yIno {
		t.Fatalf("a's lookup of x: ino %d (errno %v), want %d (b's rename over it is newer than a's create)", in.Ino, e, yIno)
	}
}
