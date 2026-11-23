package client2

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

func listNames(t *testing.T, n *node) map[string]bool {
	t.Helper()
	ents, errno := n.listing()
	if errno != 0 {
		t.Fatalf("listing %d: %v", n.ino, errno)
	}
	out := map[string]bool{}
	for _, e := range ents[2:] { // past "." and ".."
		out[e.Name] = true
	}
	return out
}

func mkFile(t *testing.T, c *Client, dir uint64, name string) string {
	t.Helper()
	ino, _ := c.allocIno()
	r, errno := c.call(wire2.Req{Op: wire2.OCreate, Parent: dir, Name: name, Mode: 0o644, NewIno: ino})
	if errno != 0 {
		t.Fatalf("create %s: %v", name, errno)
	}
	return r.Stamp
}

// A change in one dir invalidates that dir's cached listing only.
func TestListingPerDirInvalidation(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d1 := sharedMkdir(t, a, 1, "d1")
	d2 := sharedMkdir(t, a, 1, "d2")
	for i := 0; i < 5; i++ {
		mkFile(t, a, d2, fmt.Sprintf("f%d", i))
	}
	st := mkFile(t, a, d1, "x0")
	waitFor(t, func() bool { return b.appliedReached(st) })
	n1, n2 := &node{c: b, ino: d1}, &node{c: b, ino: d2}
	for i := 0; i < 2; i++ { // fill (a fetch, then a build from the dirc)
		listNames(t, n1)
		listNames(t, n2)
	}
	h0 := b.stats.listCacheHits.Load()
	listNames(t, n2)
	if b.stats.listCacheHits.Load() != h0+1 {
		t.Fatal("d2 listing not cached")
	}
	st = mkFile(t, a, d1, "x1")
	waitFor(t, func() bool { return b.appliedReached(st) })
	if got := listNames(t, n1); !got["x1"] {
		t.Fatalf("d1 listing after the event lacks x1: %v", got)
	}
	h1 := b.stats.listCacheHits.Load()
	if got := listNames(t, n2); len(got) != 5 {
		t.Fatalf("d2: %v", got)
	}
	if b.stats.listCacheHits.Load() != h1+1 {
		t.Fatal("a change in d1 invalidated d2's listing")
	}
	// a resync (events lost) replaces every dirc: nothing cached survives it
	b.ResyncForTest()
	waitFor(t, func() bool { return b.stats.resyncs.Load() > 0 && !b.resyncing.Load() })
	h2 := b.stats.listCacheHits.Load()
	listNames(t, n2)
	if b.stats.listCacheHits.Load() != h2 {
		t.Fatal("a listing outlived a resync")
	}
}

// A reader never serves a listing older than an event it has applied for
// that dir, while a writer keeps changing it.
func TestListingNeverStaleAfterEvent(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, a, 1, "w")
	other := sharedMkdir(t, a, 1, "o")
	mkFile(t, a, other, "keep")
	type op struct {
		name     string
		mk, rm   string // stamps ("" = not yet)
		removing bool
	}
	var mu sync.Mutex
	var ops []*op
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			o := &op{name: fmt.Sprintf("n%d", i)}
			st := mkFile(t, a, d, o.name)
			mu.Lock()
			o.mk = st
			ops = append(ops, o)
			mu.Unlock()
			if i >= 3 {
				mu.Lock()
				v := ops[i-3]
				v.removing = true
				mu.Unlock()
				r, errno := a.call(wire2.Req{Op: wire2.OUnlink, Parent: d, Name: v.name})
				if errno != 0 {
					t.Errorf("unlink %s: %v", v.name, errno)
					return
				}
				mu.Lock()
				v.rm = r.Stamp
				mu.Unlock()
			}
		}
	}()
	n, no := &node{c: b, ino: d}, &node{c: b, ino: other}
	checks := 0
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		before := b.appliedStampNow()
		got := listNames(t, n)
		listNames(t, no) // the other dir is read throughout
		mu.Lock()
		for _, o := range ops {
			if o.rm != "" && o.rm <= before && got[o.name] {
				t.Fatalf("listing shows %s after its unlink %s was applied (applied %s)", o.name, o.rm, before)
			}
			if o.mk != "" && o.mk <= before && !o.removing && !got[o.name] {
				t.Fatalf("listing lacks %s after its create %s was applied (applied %s)", o.name, o.mk, before)
			}
		}
		mu.Unlock()
		checks++
	}
	close(stop)
	wg.Wait()
	if b.stats.listCacheHits.Load() == 0 {
		t.Fatal("no listing was ever served from the cache")
	}
	t.Logf("checks=%d ops=%d hits=%d misses=%d", checks, len(ops), b.stats.listCacheHits.Load(), b.stats.listCacheMiss.Load())
}
