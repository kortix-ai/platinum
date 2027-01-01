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

func indexOfPaths(t *testing.T, paths []string, per int) *Index {
	t.Helper()
	sort.Strings(paths)
	st := NewMemStore()
	root := &Root{EntryCount: uint64(len(paths))}
	for i := 0; i < len(paths); i += per {
		var page []Entry
		for _, p := range paths[i:min(i+per, len(paths))] {
			page = append(page, Entry{Path: p, Type: TypeFile})
		}
		sha, _, err := st.PutMeta(context.Background(), KindIdx, "org", EncodePage(page))
		if err != nil {
			t.Fatal(err)
		}
		h, _ := ParseSHA(sha)
		root.Pages = append(root.Pages, PageRef{FirstKey: page[0].Path, Sha: h, Entries: uint32(len(page))})
	}
	return &Index{st: st, org: "org", Root: root}
}

// The root's listing and a directory with prefix-sharing siblings (d, d-x,
// d.y) read only pages their plans name, and a plan that is wrong changes
// no listing: a read-ahead of other pages leaves it as it was.
func TestChildPagesRootPrefixSiblingsAndAWrongPlan(t *testing.T) {
	var paths []string
	for _, top := range []string{"a", "d", "d-x", "d.y", "e", "z"} {
		paths = append(paths, top)
		for i := 0; i < 12; i++ {
			paths = append(paths, fmt.Sprintf("%s/c%02d", top, i), fmt.Sprintf("%s/c%02d/f", top, i))
		}
	}
	x := indexOfPaths(t, paths, 5)
	for _, dir := range []string{"", "d", "d-x", "d.y", "a", "z"} {
		var read []int
		kids, err := x.children(context.Background(), dir, "", 0, func(pi int) { read = append(read, pi) })
		if err != nil {
			t.Fatal(err)
		}
		plan := map[int]bool{}
		for _, pi := range x.childPages(dir) {
			plan[pi] = true
		}
		for _, pi := range read {
			if !plan[pi] {
				t.Fatalf("dir %q: the listing read page %d, outside the plan %v", dir, pi, x.childPages(dir))
			}
		}
		d := &deltaRun{ctx: context.Background(), base: x}
		var wrong []int
		for pi := range x.Root.Pages {
			if !plan[pi] {
				wrong = append(wrong, pi)
			}
		}
		pageCache = newCountLRU[[]Entry](384)
		before, stop := d.warmPages(wrong)
		got, err := x.children(context.Background(), dir, "", 0, before)
		stop()
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(got) != fmt.Sprint(kids) {
			t.Fatalf("dir %q: a wrong read-ahead changed the listing", dir)
		}
	}
}
