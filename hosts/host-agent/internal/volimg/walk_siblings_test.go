package volimg

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
)

// siblingIndex is an index whose folder d has siblings that sort between
// "d" and its first descendant "d/…" ('!', '-' and '.' sort before '/'):
// "d!x", and n files each in "d-old" and "d.bak". "d0" sorts after d's
// subtree.
func siblingIndex(t *testing.T, st BlockStore, n int) *Index {
	t.Helper()
	var ops []EntryOp
	add := func(p string, typ uint8) {
		ops = append(ops, EntryOp{Entry: &Entry{Path: p, Type: typ, Ino: uint64(12 + len(ops)), Igen: 1, Nlink: 1}})
	}
	add("a", TypeFile)
	add("d", TypeDir)
	add("d!x", TypeFile)
	add("d-old", TypeDir)
	add("d.bak", TypeDir)
	for i := 0; i < n; i++ {
		add(fmt.Sprintf("d-old/f%04d", i), TypeFile)
		add(fmt.Sprintf("d.bak/f%04d", i), TypeFile)
	}
	add("d/x", TypeFile)
	add("d/y", TypeDir)
	add("d/y/z", TypeFile)
	add("d0", TypeDir)
	add("d0/q", TypeFile)
	add("e", TypeFile)
	x, err := WriteIndex(context.Background(), st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

// walkPaths is the paths Walk(dir) visits, stopping after stop rows when
// stop > 0.
func walkPaths(t *testing.T, x *Index, dir string, stop int) []string {
	t.Helper()
	var got []string
	if err := x.Walk(context.Background(), dir, func(e *Entry) bool {
		got = append(got, e.Path)
		return stop <= 0 || len(got) < stop
	}); err != nil {
		t.Fatal(err)
	}
	return got
}

// Walk(dir) visits the rows under dir, in order, and no other: the rows a
// walk of the whole index sees under dir, whatever sorts between dir and
// its descendants. The same holds on an index spread one row per page, and
// for a walk that stops early.
func TestWalkVisitsTheSameRowsPastSiblings(t *testing.T) {
	st := NewMemStore()
	compact := siblingIndex(t, st, 40)
	spread := &Index{st: st, org: "org", Root: spreadIndex(t, st, compact)}
	all := walkPaths(t, compact, "", 0)
	dirs := []string{"", "a", "d", "d!x", "d-old", "d.bak", "d/x", "d/y", "d/y/z", "d0", "e", "c", "d/w", "zz"}
	for _, c := range []struct {
		name string
		x    *Index
	}{{"compact", compact}, {"spread", spread}} {
		for _, dir := range dirs {
			var want []string
			for _, p := range all {
				if IsUnder(p, dir) {
					want = append(want, p)
				}
			}
			if got := walkPaths(t, c.x, dir, 0); !slices.Equal(got, want) {
				t.Errorf("%s: Walk(%q) = %v, want %v", c.name, dir, got, want)
			}
			for stop := 1; stop <= min(len(want), 3); stop++ {
				if got := walkPaths(t, c.x, dir, stop); !slices.Equal(got, want[:stop]) {
					t.Errorf("%s: Walk(%q) stopping after %d rows = %v, want %v", c.name, dir, stop, got, want[:stop])
				}
			}
		}
	}
	if got, want := walkPaths(t, spread, "d", 0), []string{"d", "d/x", "d/y", "d/y/z"}; !slices.Equal(got, want) {
		t.Fatalf("Walk(d) = %v, want %v", got, want)
	}
}

// recordReads is a store that records the sha of every metadata read.
type recordReads struct {
	BlockStore
	mu   sync.Mutex
	shas []string
}

func (s *recordReads) GetMeta(ctx context.Context, kind Kind, org, sha string) ([]byte, error) {
	s.mu.Lock()
	s.shas = append(s.shas, sha)
	s.mu.Unlock()
	return s.BlockStore.GetMeta(ctx, kind, org, sha)
}

// reads is how many pages were read since the last call, and how many of
// them are in sib.
func (s *recordReads) reads(sib map[string]bool) (all, siblings int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sha := range s.shas {
		if sib[sha] {
			siblings++
		}
	}
	all = len(s.shas)
	s.shas = nil
	return all, siblings
}

// A walk of d reads d's page, then goes on at "d/": of the pages that hold
// only siblings sorting between the two, it reads none, however many there
// are (at most one sibling is read, on the page d's first descendant sorts
// into). A delete of d's subtree reads ahead the same pages. (Before: the
// walk read every sibling page, 403 of them here, and the delete's
// read-ahead too.)
func TestWalkSkipsPagesOfSiblings(t *testing.T) {
	const n = 200
	st := NewMemStore()
	root := spreadIndex(t, st, siblingIndex(t, st, n))
	rec := &recordReads{BlockStore: st}
	x := &Index{st: rec, org: "org", Root: root}
	sib := map[string]bool{}
	for _, pg := range root.Pages {
		if p := pg.FirstKey; p > "d" && p < "d/" {
			sib[pg.Sha.String()] = true
		}
	}
	if len(sib) != 2*n+3 {
		t.Fatalf("%d sibling pages, want %d", len(sib), 2*n+3)
	}

	resetPageCaches()
	if got, want := walkPaths(t, x, "d", 0), []string{"d", "d/x", "d/y", "d/y/z"}; !slices.Equal(got, want) {
		t.Fatalf("Walk(d) = %v, want %v", got, want)
	}
	all, siblings := rec.reads(sib)
	t.Logf("Walk(d): %d pages read, %d of them siblings, of %d pages", all, siblings, len(root.Pages))
	if siblings > 1 || all > 6 {
		t.Fatalf("Walk(d) read %d pages, %d of them siblings: want at most 6 and 1", all, siblings)
	}

	resetPageCaches()
	d := &deltaRun{ctx: context.Background(), base: x}
	if err := d.delBelow("d", true); err != nil {
		t.Fatal(err)
	}
	if got, want := describeEntryOps(d.ops), "del d\ndel d/x\ndel d/y\ndel d/y/z\n"; got != want {
		t.Fatalf("delBelow(d) ops = %q, want %q", got, want)
	}
	all, siblings = rec.reads(sib)
	t.Logf("delBelow(d): %d pages read, %d of them siblings", all, siblings)
	if siblings > 1 || all > 6 {
		t.Fatalf("delBelow(d) read %d pages, %d of them siblings: want at most 6 and 1", all, siblings)
	}
}
