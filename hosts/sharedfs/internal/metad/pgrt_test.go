package metad

import (
	"fmt"
	"os"
	"testing"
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
	snap := func() [4]int64 {
		return [4]int64{pgTrips.read.Load(), pgTrips.commit.Load(), pgTrips.start.Load(), pgTrips.fns.Load()}
	}
	report := func(what string, n int, a, b [4]int64) {
		r, c, s, f := b[0]-a[0], b[1]-a[1], b[2]-a[2], b[3]-a[3]
		t.Logf("%s: per op %.2f read round trips inside the lock, %.2f group starts, %.2f commits (%.2f fns per op; total %.2f)",
			what, float64(r)/float64(n), float64(s)/float64(n), float64(c)/float64(n), float64(f)/float64(n), float64(r+s+c)/float64(n))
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
