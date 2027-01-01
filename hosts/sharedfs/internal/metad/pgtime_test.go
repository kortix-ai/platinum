package metad

import (
	"errors"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Group transactions that run out of time (kv_pgs.go). A fn the store cannot
// finish within the group's time failed the group, and the group's fns were
// re-run together up to 100 times, each run holding the volume's partition
// lock for the whole time: every write of the volume waited or failed with
// it. Needs SFS_PG (group mode).

func pgsShortGroups(t *testing.T, d time.Duration) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	old := pgsGroupTimeout
	pgsGroupTimeout = d
	t.Cleanup(func() { pgsGroupTimeout = old })
}

// TestPgSlowFnAlone: a fn slower than a group's time, queued with others of
// its volume: the others commit at once, the slow one gets errTxnTime after
// a bounded number of runs, nothing of it committed.
func TestPgSlowFnAlone(t *testing.T) {
	pgsShortGroups(t, 300*time.Millisecond)
	e := newEnv(t, nil)
	key := func(n string) []byte { return pack(e.prefix, "v", "t", n) }
	// a group in flight, so the slow fn and the fast ones queue together
	busy := make(chan struct{})
	go e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(key("busy"), []byte("x"))
		<-busy
		return nil, nil
	})
	time.Sleep(50 * time.Millisecond)
	var wg sync.WaitGroup
	var slowErr error
	var slowTook time.Duration
	wg.Add(1)
	go func() {
		defer wg.Done()
		t0 := time.Now()
		_, _, _, slowErr = e.kv.Update(func(tx Tx) (any, error) {
			must(tx.Get(key("slow-read")))
			time.Sleep(500 * time.Millisecond) // past the group's time
			must(tx.Get(key("slow-read2")))
			tx.Set(key("slow"), []byte("x"))
			return nil, nil
		})
		slowTook = time.Since(t0)
	}()
	time.Sleep(10 * time.Millisecond)
	const nf = 8
	took := make([]time.Duration, nf)
	errs := make([]error, nf)
	for i := 0; i < nf; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			t0 := time.Now()
			_, _, _, errs[i] = e.kv.Update(func(tx Tx) (any, error) {
				must(tx.Get(key(fmt.Sprint("r", i))))
				tx.Set(key(fmt.Sprint("f", i)), []byte("x"))
				return nil, nil
			})
			took[i] = time.Since(t0)
		}(i)
	}
	time.Sleep(20 * time.Millisecond)
	close(busy)
	wg.Wait()
	for i := 0; i < nf; i++ {
		if errs[i] != nil || took[i] > 2*time.Second {
			t.Fatalf("fast fn %d beside a slow one: err %v after %v", i, errs[i], took[i])
		}
	}
	if !errors.Is(slowErr, errTxnTime) || slowTook > 5*time.Second {
		t.Fatalf("slow fn: err %v after %v, want errTxnTime within a few group times", slowErr, slowTook)
	}
	if kvErrno(slowErr) != wire2.EIO { // answered, not "outcome unknown": nothing committed
		t.Fatalf("slow fn's error maps to errno %d", kvErrno(slowErr))
	}
	r, _ := e.kv.Read(func(tx Tx) (any, error) { return must(tx.Get(key("slow"))), nil })
	if r.([]byte) != nil {
		t.Fatal("the slow fn committed")
	}
	t.Logf("fast fns took up to %v; the slow one failed after %v: %v", maxDur(took), slowTook, slowErr)
}

func maxDur(ds []time.Duration) time.Duration {
	var m time.Duration
	for _, d := range ds {
		m = max(m, d)
	}
	return m
}

// TestPgLeaseGroupHalves: lease batches whose group transaction cannot
// finish in its time commit in smaller groups, every batch answered OK.
func TestPgLeaseGroupHalves(t *testing.T) {
	pgsShortGroups(t, 500*time.Millisecond)
	e := newEnv(t, nil)
	e.s.live.groups.init(1, 1, 1) // one lease group at a time: the batches below queue into one
	const nb = 6
	xs := make([]*tc, nb)
	dirs := make([]uint64, nb)
	gens := make([]uint64, nb)
	var slow sync.Map // dirs whose batches take 150 ms each to apply
	for i := range xs {
		xs[i] = e.dial("v", fmt.Sprint("X", i), false, "")
		dirs[i] = xs[i].ok(mkdir(root, fmt.Sprint("w", i))).Inode.Ino
		gens[i] = xs[i].mustLease(dirs[i])
		slow.Store(dirs[i], true)
	}
	block := make(chan struct{})
	var once sync.Once
	testHookGroupRead = func(dir uint64) {
		if _, ok := slow.Load(dir); ok {
			once.Do(func() { <-block }) // the first group holds the runner while the rest queue
			time.Sleep(150 * time.Millisecond)
		}
	}
	t.Cleanup(func() { testHookGroupRead = nil })
	inos := make([]uint64, nb)
	for i := range inos { // before the first batch holds the volume's lock
		inos[i] = xs[i].ok(wire2.Req{Op: wire2.OAllocInos}).First
	}
	waits := make([]func() *wire2.RespL, nb)
	for i := 0; i < nb; i++ {
		c := create(dirs[i], "f")
		c.NewIno = inos[i]
		waits[i] = xs[i].sendL(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: dirs[i], Gen: gens[i], Ops: []wire2.Req{c}})
		if i == 0 {
			time.Sleep(50 * time.Millisecond)
		}
	}
	time.Sleep(50 * time.Millisecond)
	t0 := time.Now()
	halved := groupHalvings.Load()
	close(block)
	for i, w := range waits {
		if r := w(); r.Errno != 0 {
			t.Fatalf("batch %d: errno %d %s", i, r.Errno, r.Detail)
		}
	}
	el := time.Since(t0)
	if el > 15*time.Second {
		t.Fatalf("batches answered after %v", el)
	}
	if groupHalvings.Load() == halved {
		t.Fatal("the group of 5 batches (750 ms of work, 500 ms of time) was not split")
	}
	for i := 0; i < nb; i++ {
		xs[i].ok(wire2.Req{Op: wire2.OLookup, Parent: dirs[i], Name: "f"})
	}
	t.Logf("%d batches answered in %v (%d halvings)", nb, el, groupHalvings.Load()-halved)
}
