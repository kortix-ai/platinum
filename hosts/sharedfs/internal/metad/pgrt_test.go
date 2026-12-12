package metad

import (
	"fmt"
	"os"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// TestPgRoundTrips: Postgres round trips per mkdir and per lease grant, one
// client, one op at a time (SFS_PG=dsn SFS_PG_STAMP=group).
func TestPgRoundTrips(t *testing.T) {
	if os.Getenv("SFS_PG") == "" {
		t.Skip("needs SFS_PG")
	}
	e := newEnv(t, nil)
	x := e.dial("v", "X", false, "")
	top := x.ok(mkdir(root, "top")).Inode.Ino
	mid := x.ok(mkdir(top, "mid")).Inode.Ino
	snap := func() [5]int64 {
		return [5]int64{pgTrips.read.Load(), pgTrips.commit.Load(), pgTrips.start.Load(), pgTrips.fns.Load(), pgTrips.pre.Load()}
	}
	report := func(what string, n int, a, b [5]int64) {
		r, c, s, f, p := b[0]-a[0], b[1]-a[1], b[2]-a[2], b[3]-a[3], b[4]-a[4]
		t.Logf("%s: per op %.2f pre-run round trips, %.2f read round trips inside the lock, %.2f lock round trips, %.2f commits (%.2f fns per op; total %.2f)",
			what, float64(p)/float64(n), float64(r)/float64(n), float64(s)/float64(n), float64(c)/float64(n), float64(f)/float64(n), float64(p+r+s+c)/float64(n))
	}
	const n = 200
	dirs := make([]uint64, n)
	a := snap()
	for i := 0; i < n; i++ {
		dirs[i] = x.ok(mkdir(mid, fmt.Sprintf("d%d", i))).Inode.Ino
	}
	report("mkdir (depth 3, shared mode)", n, a, snap())
	a = snap()
	for i := 0; i < n; i++ {
		x.lease(dirs[i])
	}
	report("lease grant (depth 4)", n, a, snap())
}

// TestPgRenewTripsFlat: a renew of many leases reads every lease's rows
// (and its recall time) in one wave: its round trips do not grow with the
// number of leases.
func TestPgRenewTripsFlat(t *testing.T) {
	if os.Getenv("SFS_PG") == "" || !pgGroup {
		t.Skip("needs SFS_PG (group mode)")
	}
	e := newEnv(t, nil)
	x := e.dial("v", "X", false, "")
	top := x.ok(mkdir(root, "top")).Inode.Ino
	trips := func() int64 { return pgTrips.pre.Load() + pgTrips.read.Load() }
	renew := func() int64 {
		a := trips()
		if r := x.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
			t.Fatalf("renew: %d %s", r.Errno, r.Detail)
		}
		return trips() - a
	}
	for i := 0; i < 4; i++ {
		x.mustLease(x.ok(mkdir(top, fmt.Sprintf("s%d", i))).Inode.Ino)
	}
	few := renew()
	for i := 4; i < 64; i++ {
		x.mustLease(x.ok(mkdir(top, fmt.Sprintf("s%d", i))).Inode.Ino)
	}
	many := renew()
	t.Logf("renew round trips: 4 leases %d, 64 leases %d", few, many)
	if many > few+2 {
		t.Fatalf("a renew of 64 leases took %d round trips, of 4 leases %d", many, few)
	}
}
