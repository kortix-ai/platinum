package volimg

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

// widthCatalog is a catalog that answers after a delay and counts the
// claims in flight.
type widthCatalog struct {
	*memCatalog
	delay         time.Duration
	claims, inNow atomic.Int64
	maxIn         atomic.Int64
}

func (c *widthCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	c.claims.Add(1)
	n := c.inNow.Add(1)
	defer c.inNow.Add(-1)
	for {
		m := c.maxIn.Load()
		if n <= m || c.maxIn.CompareAndSwap(m, n) {
			break
		}
	}
	time.Sleep(c.delay)
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

// A write's claims of one batch run together, up to claimWidthMax, and
// every chunk still reads back: the commit's time is a few round trips, not
// one per claim.
func TestChunkedClaimsRunTogether(t *testing.T) {
	f := newRetryFixture(48<<20, 4)
	small := NewChunker(CDCParams{Min: 256, Avg: 1024, Max: 4096})
	cat := &widthCatalog{memCatalog: newMemCatalog(), delay: 40 * time.Millisecond}
	st := NewMemStore()
	t0 := time.Now()
	_, err := f.write(context.Background(), st, cat, small, nil)
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	f.check(t, st)
	n := cat.claims.Load()
	if n < 20 {
		t.Fatalf("only %d claims: not a backlog", n)
	}
	if m := cat.maxIn.Load(); m < 2 || m > int64(claimWidthMax) {
		t.Fatalf("%d claims in flight at most, want between 2 and %d", m, claimWidthMax)
	}
	serial := time.Duration(n) * cat.delay
	if took > serial*9/10 {
		t.Fatalf("%d claims took %s in all, against %s one after another", n, took, serial)
	}
	t.Logf("%d claims, %d at once at most, %s against %s serial", n, cat.maxIn.Load(), took.Round(time.Millisecond), serial)
}
