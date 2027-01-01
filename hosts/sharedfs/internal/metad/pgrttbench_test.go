package metad

import (
	"fmt"
	"net/url"
	"os"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
)

// TestPgCommitLatencyRTT: write latency and Postgres round trips per group
// with the database a round trip away (a netfault proxy adds
// SFS_PG_RTT_MS, default 10, to every round trip). Writers of one volume
// each run Updates that read two keys and write one. Run by hand:
// SFS_PG=dsn SFS_PG_RTT_BENCH=1.
func TestPgCommitLatencyRTT(t *testing.T) {
	dsn := os.Getenv("SFS_PG")
	if dsn == "" || !pgGroup || os.Getenv("SFS_PG_RTT_BENCH") == "" {
		t.Skip("needs SFS_PG (group mode) and SFS_PG_RTT_BENCH")
	}
	rtt := 10 * time.Millisecond
	if v, err := time.ParseDuration(os.Getenv("SFS_PG_RTT_MS") + "ms"); err == nil && v > 0 {
		rtt = v
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	p, err := netfault.Listen("127.0.0.1:0", u.Host)
	if err != nil {
		t.Fatal(err)
	}
	p.SetDelay(rtt / 2)
	u.Host = p.Addr()
	t.Setenv("SFS_PG", u.String())
	e := newEnv(t, nil)
	for _, writers := range []int{1, 4, 100} {
		ops := 200 / writers
		if ops < 10 {
			ops = 10
		}
		g0, tr0 := benchTrips()
		lat := make([]time.Duration, 0, writers*ops)
		var mu sync.Mutex
		var wg sync.WaitGroup
		t0 := time.Now()
		for w := 0; w < writers; w++ {
			wg.Add(1)
			go func(w int) {
				defer wg.Done()
				for i := 0; i < ops; i++ {
					k := func(s string) []byte { return pack(e.prefix, "v", "t", fmt.Sprintf("%s-%d-%d-%d", s, writers, w, i)) }
					s := time.Now()
					_, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
						a, b := tx.Get(k("a")), tx.Get(k("b"))
						must(a)
						must(b)
						tx.Set(k("f"), []byte("x"))
						return nil, nil
					})
					d := time.Since(s)
					if err != nil {
						t.Error(err)
						return
					}
					mu.Lock()
					lat = append(lat, d)
					mu.Unlock()
				}
			}(w)
		}
		wg.Wait()
		el := time.Since(t0)
		g, tr := benchTrips()
		sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
		pct := func(q float64) time.Duration { return lat[int(q*float64(len(lat)-1))].Round(100 * time.Microsecond) }
		t.Logf("rtt %v writers %d: ops %d in %v (%.0f ops/s), latency p50 %v p90 %v p99 %v; groups %d, round trips per group %.2f",
			rtt, writers, len(lat), el.Round(time.Millisecond), float64(len(lat))/el.Seconds(), pct(0.5), pct(0.9), pct(0.99),
			g-g0, float64(tr-tr0)/float64(max(g-g0, 1)))
	}
}

// benchTrips: group transactions of volume partitions, and their round
// trips (pre-run with the start, reads under the lock, lock, commit).
func benchTrips() (groups, trips int64) {
	return pgTrips.groups.Load(), pgTrips.pre.Load() + pgTrips.read.Load() + pgTrips.start.Load() + pgTrips.commit.Load()
}
