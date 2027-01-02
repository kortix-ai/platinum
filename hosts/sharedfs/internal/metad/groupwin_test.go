package metad

import (
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// heldKV: while it is held, no transaction that writes gets to the store.
type heldKV struct {
	KV
	gate atomic.Pointer[chan struct{}]
}

func (h *heldKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	if g := h.gate.Load(); g != nil {
		<-*g
	}
	return h.KV.Update(fn)
}

func (h *heldKV) hold() {
	g := make(chan struct{})
	h.gate.Store(&g)
}

func (h *heldKV) release() { close(*h.gate.Swap(nil)) }

// Lease batches that come while a group transaction runs wait for each other, and go
// together: once the window is full, or when it ends. One that comes while none runs
// goes at once. The test sends one batch after another and holds the running
// transaction, and the window here does not end by itself, so how fast the machine is
// does not matter.
func TestGroupWindowGroupsSmallBatches(t *testing.T) {
	kv, prefix := testKV(t)
	held := &heldKV{KV: kv}
	e := newEnvOn(t, held, prefix, nil)
	oldMax, oldEWMA := groupWinMax, commitEWMAus.Load()
	t.Cleanup(func() { groupWinMax = oldMax; commitEWMAus.Store(oldEWMA) })
	groupWinMax = time.Hour
	c := e.dial("v", "H", false, "")
	type dir struct{ ino, gen, next uint64 }
	ds := make([]dir, groupWinBatches+1)
	for i := range ds {
		d := c.ok(mkdir(root, fmt.Sprintf("s%d", i))).Inode.Ino
		ds[i] = dir{d, c.mustLease(d), c.ok(wire2.Req{Op: wire2.OAllocInos}).First}
	}
	v, _, err := e.s.volume("v", false)
	if err != nil {
		t.Fatal(err)
	}
	commitEWMAus.Store(4 * time.Hour.Microseconds())
	n := 0
	done := make(chan *wire2.RespL, len(ds))
	send := func(i int) {
		cr := create(ds[i].ino, fmt.Sprintf("f%d", n))
		cr.NewIno = ds[i].next
		ds[i].next++
		n++
		go func() { done <- c.batch(ds[i].ino, ds[i].gen, cr) }()
	}
	answers := func(want int) {
		t.Helper()
		for range want {
			select {
			case r := <-done:
				if r.Errno != 0 {
					t.Fatalf("batch: %+v", r)
				}
			case <-time.After(time.Minute):
				t.Fatal("a batch has no answer")
			}
		}
	}
	// until so many transactions run, and so many batches wait
	until := func(running, queued int) {
		t.Helper()
		for end := time.Now().Add(time.Minute); ; time.Sleep(100 * time.Microsecond) {
			v.comb.mu.Lock()
			r, q := v.comb.running, len(v.comb.q)
			v.comb.mu.Unlock()
			if r == running && q == queued {
				return
			}
			if r > running || time.Now().After(end) {
				held.release()
				t.Fatalf("%d transactions run and %d batches wait, want %d and %d", r, q, running, queued)
			}
		}
	}

	send(0) // none runs: it does not wait for the window, which would be for an hour
	answers(1)

	for _, full := range []bool{true, false} {
		g0, b0 := e.s.stats.groups.Load(), e.s.stats.groupBatches.Load()
		held.hold()
		send(0)
		until(1, 0)
		others := groupWinBatches
		if !full {
			others = 5
		}
		for i := 1; i <= others; i++ {
			if send(i); i < groupWinBatches {
				until(1, i)
			}
		}
		if !full {
			v.comb.mu.Lock()
			v.comb.win.Reset(0)
			v.comb.mu.Unlock()
		}
		until(2, 0)
		held.release()
		answers(1 + others)
		groups, batches := e.s.stats.groups.Load()-g0, e.s.stats.groupBatches.Load()-b0
		if groups != 2 || batches != int64(1+others) {
			t.Errorf("the window is full %v: %d batches in %d transactions, want %d in 2", full, batches, groups, 1+others)
		}
	}
	for _, d := range ds {
		c.ok(wire2.Req{Op: wire2.OGetattr, Ino: d.ino})
	}
}
