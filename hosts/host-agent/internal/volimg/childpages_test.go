package volimg

import (
	"context"
	"fmt"
	"sort"
	"testing"
)

// childPagesIndex lays out a directory "d" of kids children, each with sub
// descendants (and one plain file among them), in pages of per entries.
func childPagesIndex(t *testing.T, kids, sub, per int) *Index {
	t.Helper()
	st := NewMemStore()
	ents := []Entry{{Path: "d", Type: TypeDir}, {Path: "e", Type: TypeDir}, {Path: "e/x", Type: TypeFile}}
	for k := 0; k < kids; k++ {
		c := fmt.Sprintf("d/c%03d", k)
		if k%7 == 0 {
			ents = append(ents, Entry{Path: c, Type: TypeFile})
			continue
		}
		ents = append(ents, Entry{Path: c, Type: TypeDir})
		for s := 0; s < sub; s++ {
			ents = append(ents, Entry{Path: fmt.Sprintf("%s/f%03d", c, s), Type: TypeFile})
		}
	}
	sort.Slice(ents, func(i, j int) bool { return ents[i].Path < ents[j].Path })
	root := &Root{EntryCount: uint64(len(ents))}
	for i := 0; i < len(ents); i += per {
		page := ents[i:min(i+per, len(ents))]
		sha, _, err := st.PutMeta(context.Background(), KindIdx, "org", EncodePage(page))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: page[0].Path, Sha: h, Entries: uint32(len(page))})
	}
	return &Index{st: st, org: "org", Root: root}
}

// The pages a listing of a directory reads are all in the plan childPages
// makes of it, and a directory of big subtrees is planned a fraction of its
// pages.
func TestChildPagesCoversTheListing(t *testing.T) {
	for _, tc := range []struct{ kids, sub, per int }{
		{60, 100, 7},  // subtrees span several pages each
		{60, 3, 7},    // subtrees inside a page
		{300, 0, 5},   // no subtrees: a flat directory
		{20, 1000, 9}, // few children, huge subtrees
		{60, 100, 1},  // a page per entry
	} {
		t.Run(fmt.Sprintf("%d_%d_%d", tc.kids, tc.sub, tc.per), func(t *testing.T) {
			x := childPagesIndex(t, tc.kids, tc.sub, tc.per)
			var read []int
			kids, err := x.children(context.Background(), "d", "", 0, func(pi int) { read = append(read, pi) })
			if err != nil {
				t.Fatal(err)
			}
			if len(kids) != tc.kids {
				t.Fatalf("listed %d children, want %d", len(kids), tc.kids)
			}
			plan := map[int]bool{}
			for _, pi := range x.childPages("d") {
				plan[pi] = true
			}
			for _, pi := range read {
				if !plan[pi] {
					t.Fatalf("the listing read page %d, which the plan %v does not name", pi, x.childPages("d"))
				}
			}
			if tc.sub >= 100 && tc.per > 1 && len(plan) > len(x.Root.Pages)/2 {
				t.Fatalf("planned %d of %d pages for a directory of large subtrees", len(plan), len(x.Root.Pages))
			}
			if p := x.childPages("d"); !sort.IntsAreSorted(p) {
				t.Fatalf("plan not ascending: %v", p)
			}
		})
	}
	x := childPagesIndex(t, 5, 5, 4)
	if got := x.childPages("nope"); len(got) > 1 {
		t.Fatalf("a directory the index does not hold is planned %v", got)
	}
	if got := (&Index{Root: &Root{}}).childPages("d"); got != nil {
		t.Fatalf("an empty index is planned %v", got)
	}
}

func TestItableBlocksInUse(t *testing.T) {
	g := Geometry{BlockSize: 4096, InodeSize: 256}
	for _, tc := range []struct {
		used uint64
		want int
	}{{0, 0}, {1, 1}, {16, 1}, {17, 2}, {3_000_000, 187500}} {
		s := StatFS{Inodes: 4_000_000, FreeInodes: 4_000_000 - tc.used - 10, FirstIno: 11}
		if got := itableBlocksInUse(g, s); got != tc.want {
			t.Fatalf("%d files: %d blocks, want %d", tc.used, got, tc.want)
		}
	}
	if itableBlocksInUse(Geometry{}, StatFS{Inodes: 10}) != 0 {
		t.Fatal("no geometry must read no blocks")
	}
}
