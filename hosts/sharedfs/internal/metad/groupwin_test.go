package metad

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Many leases, each flushing a tiny batch at the same moment, while commits
// take a few ms: the combiner groups them (several batches per transaction)
// instead of one transaction per batch. A lone batch on an idle volume
// still commits without waiting for the window.
func TestGroupWindowGroupsSmallBatches(t *testing.T) {
	e := newEnv(t, nil)
	if e.kv != nil {
		if _, mem := e.kv.(*memKV); mem {
			old := commitEWMAus.Load()
			commitEWMAus.Store(4000) // as if commits took 4 ms: window 2 ms
			t.Cleanup(func() { commitEWMAus.Store(old) })
		}
	}
	const n = 200
	cs := make([]*tc, 20)
	for i := range cs {
		cs[i] = e.dial("v", fmt.Sprintf("H%d", i), false, "")
	}
	type ld struct {
		c        *tc
		dir, gen uint64
		ino      uint64
	}
	ls := make([]ld, n)
	for i := range ls {
		c := cs[i%len(cs)]
		d := c.ok(mkdir(root, fmt.Sprintf("s%d", i))).Inode.Ino
		ls[i] = ld{c, d, c.mustLease(d), c.ok(wire2.Req{Op: wire2.OAllocInos}).First}
	}
	// a lone batch on an idle volume
	g0, b0 := e.s.stats.groups.Load(), e.s.stats.groupBatches.Load()
	t0 := time.Now()
	cr := create(ls[0].dir, "lone")
	cr.NewIno = ls[0].ino
	if r := ls[0].c.batch(ls[0].dir, ls[0].gen, cr); r.Errno != 0 {
		t.Fatalf("lone batch %+v", r)
	}
	lone := time.Since(t0)
	for round := 0; round < 5; round++ {
		var wg sync.WaitGroup
		for i := range ls {
			wg.Add(1)
			go func(i, round int) {
				defer wg.Done()
				l := ls[i]
				cr := create(l.dir, fmt.Sprintf("f%d", round))
				cr.NewIno = l.ino + 1 + uint64(round)
				if r := l.c.batch(l.dir, l.gen, cr); r.Errno != 0 {
					t.Errorf("batch %+v", r)
				}
			}(i, round)
		}
		wg.Wait()
	}
	groups, batches := e.s.stats.groups.Load()-g0, e.s.stats.groupBatches.Load()-b0
	per := float64(batches) / float64(groups)
	t.Logf("lone batch %v; %d batches in %d transactions (%.1f per transaction)", lone, batches, groups, per)
	if per < 4 {
		t.Fatalf("%.1f batches per transaction: the window did not group", per)
	}
	if _, mem := e.kv.(*memKV); mem && lone > 50*time.Millisecond {
		t.Fatalf("lone batch took %v", lone)
	}
	for _, l := range ls[:5] {
		cs[0].ok(wire2.Req{Op: wire2.OLookup, Parent: l.dir, Name: "f4"})
	}
}
