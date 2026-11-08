package volimg

import (
	"context"
	"testing"
	"time"
)

// A chunked write says where its plan time went: blocked handing batches
// off, the final drain, and the catalog's wall time per lane. The parts fit
// inside the plan, a slow catalog shows up as catalog time, and a write with
// no catalog reports none.
func TestChunkedPlanSplit(t *testing.T) {
	check := func(t *testing.T, res ChunkedResult) {
		t.Helper()
		if res.PlanBlocked < 0 || res.PlanDrain < 0 || res.PlanBlocked+res.PlanDrain > res.PlanDur {
			t.Fatalf("blocked %s + drain %s does not fit in plan %s", res.PlanBlocked, res.PlanDrain, res.PlanDur)
		}
		t.Logf("plan=%s blocked=%s drain=%s claims=%s reg=%s polls=%s reports=%s",
			res.PlanDur, res.PlanBlocked, res.PlanDrain, res.CatalogClaims, res.CatalogReg, res.CatalogPolls, res.CatalogReports)
	}
	small := NewChunker(CDCParams{Min: 256, Avg: 1024, Max: 4096})

	t.Run("no catalog", func(t *testing.T) {
		f := newRetryFixture(8<<20, 2)
		st := NewMemStore()
		res, err := f.write(context.Background(), st, nil, small, nil)
		if err != nil {
			t.Fatal(err)
		}
		check(t, res)
		if res.CatalogClaims != 0 || res.CatalogReg != 0 || res.CatalogPolls != 0 || res.CatalogReports != 0 {
			t.Fatalf("catalog time without a catalog: %+v", res)
		}
		f.check(t, st)
	})

	t.Run("fast catalog", func(t *testing.T) {
		f := newRetryFixture(8<<20, 2)
		st := NewMemStore()
		res, err := f.write(context.Background(), st, newMemCatalog(), small, nil)
		if err != nil {
			t.Fatal(err)
		}
		check(t, res)
		f.check(t, st)
	})

	t.Run("slow catalog", func(t *testing.T) {
		old := catalogBudget
		catalogBudget = 300 * time.Millisecond
		t.Cleanup(func() { catalogBudget = old })
		f := newRetryFixture(48<<20, 4)
		st := NewMemStore()
		cat := &latentCatalog{memCatalog: newMemCatalog(), delay: 50 * time.Millisecond}
		res, err := f.write(context.Background(), st, cat, small, nil)
		if err != nil {
			t.Fatal(err)
		}
		check(t, res)
		// The planner's lane spends its budget and then stops claiming. An absolute
		// bound (budget + 2 x delay) flaked under -race on a loaded CI runner
		// (#3100's go-volimg (chunk), 2026-11-08: claims 643ms against 400ms), and a
		// lane that ignores the budget claims only ~2.4x the budget here (725ms), so
		// no fixed bound tells the two apart under load. The same write with no
		// budget, on the same machine, does: a lane that keeps its budget claims well
		// under the unbudgeted lane, one that ignores it claims the same.
		if res.CatalogClaims < catalogBudget/2 {
			t.Fatalf("claims %s, under half the %s budget", res.CatalogClaims, catalogBudget)
		}
		catalogBudget = time.Hour
		free, err := newRetryFixture(48<<20, 4).write(context.Background(), NewMemStore(),
			&latentCatalog{memCatalog: newMemCatalog(), delay: cat.delay}, small, nil)
		catalogBudget = 300 * time.Millisecond
		if err != nil {
			t.Fatal(err)
		}
		if res.CatalogClaims*4 >= free.CatalogClaims*3 {
			t.Fatalf("claims %s with a %s budget against %s with none: the budget did not stop the lane",
				res.CatalogClaims, catalogBudget, free.CatalogClaims)
		}
		t.Logf("claims %s with the budget, %s without", res.CatalogClaims, free.CatalogClaims)
		// The lanes overlap, so together they cover at least the time a claim
		// was in flight at all.
		cat.bmu.Lock()
		busy := cat.busy
		cat.bmu.Unlock()
		if got := res.CatalogClaims + res.CatalogReg; got+cat.delay < busy {
			t.Fatalf("claims %s + reg %s under the %s a claim was in flight", res.CatalogClaims, res.CatalogReg, busy)
		}
		if cat.stored.Load() > 0 && res.CatalogReports < cat.delay {
			t.Fatalf("%d reports at %s each, but reports %s", cat.stored.Load(), cat.delay, res.CatalogReports)
		}
		f.check(t, st)
	})
}
