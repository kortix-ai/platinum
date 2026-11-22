package metad

import (
	"fmt"
	"math/rand"
	"net/url"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
)

// Many clients ask for grants of one volume at once and consume all they
// are given: the volume's growth never passes the quota, they fill it, and
// with grants alone in the store none retried (a volume's grants on one
// metad run one transaction at a time; with SFS_PG, real PostgreSQL, two in
// flight at once conflicted). publish: each client also publishes what it
// consumed (the volume's bytes and its applied growth, as a mutation's
// statAdd), so later grants count it as used, not outstanding; the
// commit/xid PostgreSQL modes may retry a grant against a publish.
func TestQuotaGrantsConcurrent(t *testing.T) {
	for _, publish := range []bool{false, true} {
		t.Run(fmt.Sprintf("publish=%v", publish), func(t *testing.T) { grantsConcurrent(t, publish) })
	}
}

func grantsConcurrent(t *testing.T, publish bool) {
	e := newEnv(t, nil)
	e.dial("gv", "A", false, "")
	v, _, err := e.s.volume("gv", false)
	if err != nil {
		t.Fatal(err)
	}
	const mib = int64(1 << 20)
	const q = 256 * mib
	if err := SetQuota(e.kv, e.prefix, "gv", q); err != nil {
		t.Fatal(err)
	}
	var consumed, grants, retries, generous atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			cid := fmt.Sprintf("c%02d", i)
			r := rand.New(rand.NewSource(int64(i)))
			var used int64
			for {
				want := 1 + r.Int63n(2*mib)
				resp, n, err := v.quotaGrant(cid, used, want)
				if err != nil {
					t.Errorf("%s: %v", cid, err)
					return
				}
				grants.Add(1)
				retries.Add(int64(n - 1))
				if resp.Quota == nil || resp.Quota.Max != q {
					t.Errorf("%s: %+v", cid, resp)
					return
				}
				d := resp.Quota.Grant - used
				if d <= 0 {
					return // full
				}
				if d > want {
					generous.Add(1)
				}
				if publish {
					if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
						tx.Add(v.k.stat("bytes"), d)
						tx.Add(v.k.qapplied(cid), d)
						return nil, nil
					}); err != nil {
						t.Errorf("%s: publish: %v", cid, err)
						return
					}
				}
				used += d
				if c := consumed.Add(d); c > q {
					t.Errorf("consumed %d > quota %d", c, q)
				}
			}
		}(i)
	}
	wg.Wait()
	t.Logf("%d grants, %d generous, %d store retries, consumed %d of %d", grants.Load(), generous.Load(), retries.Load(), consumed.Load(), q)
	if c := consumed.Load(); c != q {
		t.Fatalf("consumed %d, want the quota %d (every grant consumed, the last ones exact)", c, q)
	}
	if n := retries.Load(); n != 0 && (!publish || pgGroup || os.Getenv("SFS_PG") == "") {
		t.Fatalf("%d grant transactions retried in the store", n)
	}
	if generous.Load() == 0 {
		t.Fatal("no grant gave more than asked while the volume was far from its quota")
	}
}

// TestQuotaGrantBench (SFS_PG and SFS_GRANT_BENCH=1): six writers of one
// volume ask for grants as fast as they consume them, through a proxy that
// puts SFS_GRANT_RTT_MS (default 17) of round trip between metad and
// PostgreSQL. Logs each ask's latency (p50, p99), the store retries, and the
// bytes each ask gives; a writer asks for client2's minGrant.
func TestQuotaGrantBench(t *testing.T) {
	dsn := os.Getenv("SFS_PG")
	if dsn == "" || os.Getenv("SFS_GRANT_BENCH") == "" {
		t.Skip("needs SFS_PG and SFS_GRANT_BENCH=1")
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal(err)
	}
	px, err := netfault.Listen("127.0.0.1:0", u.Host)
	if err != nil {
		t.Fatal(err)
	}
	defer px.Close()
	rtt := time.Duration(envInt("SFS_GRANT_RTT_MS", 17)) * time.Millisecond
	px.SetDelay(rtt / 2)
	u.Host = px.Addr()
	kv, err := OpenKV("pg", u.String())
	if err != nil {
		t.Fatal(err)
	}
	cfg := DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = fmt.Sprintf("sfsbench-%d", time.Now().UnixNano()), t.TempDir(), false
	s, err := New(cfg, kv)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	v, _, err := s.volume("bv", true)
	if err != nil {
		t.Fatal(err)
	}
	if err := SetQuota(kv, cfg.Prefix, "bv", 1<<40); err != nil {
		t.Fatal(err)
	}
	dur := time.Duration(envInt("SFS_GRANT_SECS", 20)) * time.Second
	const writers, want = 6, int64(16 << 20)
	var mu sync.Mutex
	var lat []time.Duration
	var retries, granted, errs atomic.Int64
	u0, r0 := txStats.updates.Load(), txStats.retries.Load()
	end := time.Now().Add(dur)
	var wg sync.WaitGroup
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			cid := fmt.Sprintf("w%d", i)
			var used int64
			for time.Now().Before(end) {
				t0 := time.Now()
				resp, n, err := v.quotaGrant(cid, used, want)
				d := time.Since(t0)
				retries.Add(int64(n - 1))
				if err != nil || resp.Quota == nil {
					errs.Add(1)
					continue
				}
				mu.Lock()
				lat = append(lat, d)
				mu.Unlock()
				g := resp.Quota.Grant - used
				granted.Add(g)
				kv.Update(func(tx Tx) (any, error) {
					tx.Add(v.k.stat("bytes"), g)
					tx.Add(v.k.qapplied(cid), g)
					return nil, nil
				})
				used += g
			}
		}(i)
	}
	wg.Wait()
	sort.Slice(lat, func(a, b int) bool { return lat[a] < lat[b] })
	if len(lat) == 0 {
		t.Fatalf("no grant answered (%d errors)", errs.Load())
	}
	p := func(f float64) time.Duration { return lat[int(f*float64(len(lat)-1))] }
	t.Logf("grant bench: rtt=%v writers=%d secs=%.0f asks=%d errors=%d p50=%v p99=%v max=%v grant_retries=%d (%.1f%% of asks) store updates=%d retries=%d mib_per_ask=%.1f",
		rtt, writers, dur.Seconds(), len(lat), errs.Load(), p(0.5), p(0.99), lat[len(lat)-1], retries.Load(),
		100*float64(retries.Load())/float64(len(lat)), txStats.updates.Load()-u0, txStats.retries.Load()-r0,
		float64(granted.Load())/float64(len(lat))/(1<<20))
}
