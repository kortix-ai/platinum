package volimg

import (
	"context"
	"fmt"
	"testing"
)

// The pages a build caches are copies, never windows of the run they were
// cut from: a delta that lands millions of paths in one page merges them all
// into one array, and one cached window of it kept every entry (and path)
// alive after the build.
func TestBuildIndexCachesPageCopies(t *testing.T) {
	vid := VidOf("vc_01J00000000000000000000001")
	ops := make([]EntryOp, 0, 20000)
	for i := 0; i < cap(ops); i++ {
		ops = append(ops, EntryOp{Entry: &Entry{Path: fmt.Sprintf("d/f%06d", i), Type: TypeFile, Mode: 0o644, Ino: uint64(i + 2), Nlink: 1, Vid: vid}})
	}
	x, _, err := BuildIndex(context.Background(), NewMemStore(), "org_t", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	if len(x.Root.Pages) < 4 || len(x.Root.InoPages) < 2 {
		t.Fatalf("%d pages, %d ino pages: too few to tell", len(x.Root.Pages), len(x.Root.InoPages))
	}
	// A copy's capacity is its length, rounded up to a size class at most.
	near := func(n, c int) bool { return c < n+n/4+64 }
	for _, ref := range x.Root.Pages {
		if p, ok := pageCache.get(ref.Sha.String()); ok && !near(len(p), cap(p)) {
			t.Fatalf("cached page of %d entries holds an array of %d", len(p), cap(p))
		}
	}
	for _, ref := range x.Root.InoPages {
		if p, ok := inoPageCache.get(ref.Sha.String()); ok && !near(len(p), cap(p)) {
			t.Fatalf("cached ino page of %d rows holds an array of %d", len(p), cap(p))
		}
	}
}
