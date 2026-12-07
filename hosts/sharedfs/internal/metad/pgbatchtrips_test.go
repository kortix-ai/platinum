package metad

import (
	"fmt"
	"os"
	"sync"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestPgLeaseBatchPreRunTrips: 40 holders send lease batches at once
// (create + publish in their own leased dir), so groups carry many batches.
// A group's pre-run reads each batch's lease rows, op record and recall
// time in shared waves: its round trips do not grow with the batches it
// carries.
func TestPgLeaseBatchPreRunTrips(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	e := newEnv(t, nil)
	x := e.dial("v", "X", false, "")
	top := x.ok(mkdir(root, "home")).Inode.Ino
	const nc, rounds = 40, 20
	type cl struct {
		c          *tc
		d, gen, f0 uint64
	}
	cs := make([]cl, nc)
	for i := range cs {
		c := e.dial("v", fmt.Sprintf("C%d", i), false, "")
		sb := c.ok(mkdir(top, fmt.Sprintf("sb%d", i))).Inode.Ino
		d := c.ok(mkdir(sb, "work")).Inode.Ino
		gen := c.mustLease(d)
		f0 := c.ok(wire2.Req{Op: wire2.OAllocInos}).First
		cs[i] = cl{c, d, gen, f0}
	}
	pre0, st0 := pgTrips.pre.Load(), pgTrips.groups.Load()
	var wg sync.WaitGroup
	for i := range cs {
		wg.Add(1)
		go func(c cl) {
			defer wg.Done()
			for r := 0; r < rounds; r++ {
				f := c.f0 + uint64(r)
				cr := create(c.d, fmt.Sprintf("f%d", r))
				cr.NewIno = f
				ops := []wire2.Req{cr, {Op: wire2.OPublish, Ino: f, Size: 2, Data: []byte("hi")}}
				if r > 0 {
					ops = append(ops, wire2.Req{Op: wire2.OPublish, Ino: f - 1, Size: 3, Data: []byte("hey")})
				}
				if res := c.c.batch(c.d, c.gen, ops...); res.Errno != 0 {
					t.Errorf("batch: %d %s", res.Errno, res.Detail)
					return
				}
			}
		}(cs[i])
	}
	wg.Wait()
	pre, st := pgTrips.pre.Load()-pre0, pgTrips.groups.Load()-st0
	per := float64(pre) / float64(max(st, 1))
	t.Logf("groups %d, prerun trips %d (%.1f per group)", st, pre, per)
	if per > 8 {
		t.Fatalf("%.1f pre-run round trips per group of lease batches", per)
	}
}
