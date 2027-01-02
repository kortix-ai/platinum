package volimg

import (
	"context"
	"fmt"
	"runtime"
	"testing"
	"time"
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

// The cached root of an index, written or loaded, keeps nothing of the store it
// came from: a store holds more than the root that the cache counts.
func TestIndexRootCacheKeepsNoStore(t *testing.T) {
	ctx, ref := context.Background(), CommitRef{CommitID: "vc_01J00000000000000000000001"}
	for _, load := range []bool{false, true} {
		freed := make(chan struct{})
		sha := func() string {
			st := NewMemStore()
			runtime.AddCleanup(st, func(c chan struct{}) { close(c) }, freed)
			x, err := WriteIndex(ctx, st, "org_t", nil, []EntryOp{{Entry: &Entry{Path: fmt.Sprintf("of a store, %v", load), Type: TypeFile, Mode: 0o644, Ino: 12, Nlink: 1, Vid: VidOf(ref.CommitID)}}})
			if err != nil {
				t.Fatal(err)
			}
			if load {
				rootCache.del(x.Sha)
				if err := st.PutFile(ctx, CommitDir("org_t", "vol_t", ref.CommitID)+"/index.bin", x.Raw); err != nil {
					t.Fatal(err)
				}
				if _, err := LoadIndex(ctx, st, "org_t", "vol_t", CommitRef{CommitID: ref.CommitID, IndexSha: x.Sha}); err != nil {
					t.Fatal(err)
				}
			}
			return x.Sha
		}()
		for end := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			runtime.GC()
			select {
			case <-freed:
			default:
				if time.Now().Before(end) {
					continue
				}
				t.Errorf("loaded=%v: the store is still there", load)
			}
			break
		}
		if _, ok := rootCache.get(sha); !ok {
			t.Errorf("loaded=%v: the root is not cached", load)
		}
	}
}
