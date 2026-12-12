package client2

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// metad commits shared mutations in groups (metad/sgroup.go): every op of a
// group answers with the group's one stamp, and the group's events reach the
// stream under that stamp, one after another. An op must not count as
// settled when the stream has applied an earlier op of its group but not
// its own: the cache would still hold the state before it. Seen as
// "unlink u answered ok, then the same client's lookup found u" in the
// acked checker (checker/acked runProof).
func TestSettleWaitsForTheWholeGroup(t *testing.T) {
	metad.SetTestSharedWindow(30 * time.Millisecond) // hold ops so they group
	t.Cleanup(func() { metad.SetTestSharedWindow(0) })
	a, b := sharedPair(t)
	root := uint64(wire2.RootIno)

	type seen struct {
		stamp, kind, name string
	}
	var mu sync.Mutex
	var log []seen
	var block chan struct{}
	hook := func(c *Client, e *wire2.Event) {
		if c != b {
			return
		}
		mu.Lock()
		log = append(log, seen{e.Stamp, e.Kind, e.Name})
		blk := block
		mu.Unlock()
		if e.Kind == wire2.EvUnlink && e.Name == "u" {
			// b's applier stops right before b's own unlink event (the
			// event before it in the group is applied)
			select {
			case <-blk:
			case <-time.After(3 * time.Second):
			}
		}
	}
	testEventHook.Store(&hook)
	t.Cleanup(func() { testEventHook.Store(nil) })

	for try := 0; try < 20; try++ {
		d, e := a.LibMkdir(root, fmt.Sprintf("d%d", try))
		if e != 0 {
			t.Fatal(e)
		}
		if _, e := a.LibCreateFile(d, "u", []byte("u")); e != 0 {
			t.Fatal(e)
		}
		// b caches u (its dentry and inode)
		if _, e := b.LibServerLookup(d, "u"); e != 0 {
			t.Fatal(e)
		}
		if _, e := b.Lookup(d, "u"); e != 0 {
			t.Fatal(e)
		}
		time.Sleep(50 * time.Millisecond)
		blk := make(chan struct{})
		var once sync.Once
		mu.Lock()
		log, block = nil, blk
		mu.Unlock()
		// a's create goes first into the group, b's unlink of u joins it
		done := make(chan struct{})
		go func() {
			a.LibCreateFile(d, "x", []byte("x"))
			close(done)
		}()
		time.Sleep(5 * time.Millisecond)
		// b's applier goes on a moment later: the unlink settles then
		go func() { time.Sleep(200 * time.Millisecond); once.Do(func() { close(blk) }) }()
		ue := b.Unlink(d, "u")
		_, le := b.Lookup(d, "u")
		once.Do(func() { close(blk) })
		<-done
		time.Sleep(50 * time.Millisecond)
		if ue != 0 {
			t.Fatalf("unlink u: %v", ue)
		}
		// did this try group the two with x first?
		mu.Lock()
		var xs, us string
		for _, s := range log {
			if s.name == "x" && xs == "" {
				xs = s.stamp
			}
			if s.name == "u" && s.kind == wire2.EvUnlink && us == "" {
				us = s.stamp
				if xs == "" {
					xs = "after"
				}
			}
		}
		mu.Unlock()
		grouped := xs != "" && xs == us
		if le == 0 {
			t.Fatalf("try %d: unlink of u answered ok, then the same client's lookup found u (grouped with x first: %v)", try, grouped)
		}
		if grouped {
			t.Logf("try %d: x and u in one group, lookup said %v", try, le)
			return
		}
	}
	t.Skip("no try put the create and the unlink in one group in that order")
}
