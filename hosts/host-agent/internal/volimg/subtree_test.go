package volimg

import (
	"context"
	"fmt"
	"sort"
	"testing"
)

// treeEntries is a small volume: a folder "a" with siblings that sort on
// both sides of "a/" ("a-1", "a.b" before it, "a0" after), and "b".
func treeEntries(files int) map[string]*Entry {
	es := map[string]*Entry{}
	add := func(p string, typ uint8, size uint64) {
		es[p] = &Entry{Path: p, Type: typ, Mode: 0o644, Size: size, MtimeNs: 1, CtimeNs: 1, Ino: uint64(len(es) + 2), Vid: VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F001")}
	}
	add("", TypeDir, 4096)
	add("a", TypeDir, 4096)
	add("a-1", TypeFile, 10)
	add("a.b", TypeFile, 10)
	add("a/d", TypeDir, 4096)
	for i := 0; i < files; i++ {
		add(fmt.Sprintf("a/f%05d", i), TypeFile, uint64(100+i))
	}
	add("a0", TypeFile, 10)
	add("b", TypeDir, 4096)
	add("b/x", TypeFile, 10)
	return es
}

// subtreeIndex stores es as pages of per entries each, so the tests choose
// where pages start.
func subtreeIndex(t *testing.T, st *MemStore, es map[string]*Entry, per int) *Index {
	t.Helper()
	var all []Entry
	for _, e := range es {
		all = append(all, *e)
	}
	sort.Slice(all, func(i, j int) bool { return all[i].Path < all[j].Path })
	root := &Root{EntryCount: uint64(len(all))}
	for i := 0; i < len(all); i += per {
		p := all[i:min(i+per, len(all))]
		raw := EncodePage(p)
		if _, _, err := st.PutMeta(context.Background(), KindIdx, "org", raw); err != nil {
			t.Fatal(err)
		}
		root.Pages = append(root.Pages, PageRef{FirstKey: p[0].Path, Sha: Sum(raw), Entries: uint32(len(p))})
	}
	raw := root.Encode()
	return &Index{st: st, org: "org", Root: root, Raw: raw, Sha: Sum(raw).String()}
}

func TestSubtreeSame(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name string
		mod  func(es map[string]*Entry)
		same bool
	}{
		{"unchanged", func(map[string]*Entry) {}, true},
		{"outside the folder", func(es map[string]*Entry) {
			es["b/x"].Size = 11
			es["b/x"].Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002")
		}, true},
		{"sibling a-1", func(es map[string]*Entry) {
			es["a-1"].Size = 11
			es["a-1"].Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002")
		}, true},
		{"sibling a.b", func(es map[string]*Entry) { es["a.b"].MtimeNs = 9 }, true},
		{"sibling a0", func(es map[string]*Entry) { es["a0"].Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002") }, true},
		{"sibling added after", func(es map[string]*Entry) { es["a00"] = &Entry{Path: "a00", Type: TypeFile} }, true},
		{"sibling added before", func(es map[string]*Entry) { es["a!"] = &Entry{Path: "a!", Type: TypeFile} }, true},
		{"root entry", func(es map[string]*Entry) { es[""].MtimeNs = 9 }, true},
		{"last entry of the range", func(es map[string]*Entry) { es["a/f00199"].Size = 1 }, false},
		{"first file", func(es map[string]*Entry) { es["a/d"].Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002") }, false},
		{"the folder's own entry", func(es map[string]*Entry) { es["a"].MtimeNs = 9 }, false},
		{"same vid, dir size changed", func(es map[string]*Entry) { es["a/d"].Size = 8192 }, false},
		{"xattr only", func(es map[string]*Entry) { es["a/f00050"].Xattrs = []byte("user.x=1") }, false},
		{"chmod only", func(es map[string]*Entry) { es["a/f00050"].Mode = 0o600 }, false},
		{"mtime only", func(es map[string]*Entry) { es["a/f00050"].MtimeNs = 9 }, false},
		{"ctime only", func(es map[string]*Entry) { es["a/f00050"].CtimeNs = 9 }, false},
		{"extent moved", func(es map[string]*Entry) { es["a/f00050"].Extents = []Extent{{Len: 4096, ImageOff: 1 << 20}} }, false},
		{"path added", func(es map[string]*Entry) { es["a/f00050x"] = &Entry{Path: "a/f00050x", Type: TypeFile} }, false},
		{"path added at the end", func(es map[string]*Entry) { es["a/zz"] = &Entry{Path: "a/zz", Type: TypeFile} }, false},
		{"path removed", func(es map[string]*Entry) { delete(es, "a/f00050") }, false},
		{"last path removed", func(es map[string]*Entry) { delete(es, "a/f00199") }, false},
		{"folder missing", func(es map[string]*Entry) {
			for p := range es {
				if IsUnder(p, "a") {
					delete(es, p)
				}
			}
		}, false},
	}
	for _, per := range []int{1, 3, 7, 10, 64, 1000} {
		for _, c := range cases {
			t.Run(fmt.Sprintf("%s/per=%d", c.name, per), func(t *testing.T) {
				st := NewMemStore()
				p := subtreeIndex(t, st, treeEntries(200), per)
				h := treeEntries(200)
				c.mod(h)
				x := subtreeIndex(t, st, h, per)
				for _, ab := range [][2]*Index{{p, x}, {x, p}} {
					same, _, err := SubtreeSame(ctx, ab[0], ab[1], "a")
					if err != nil {
						t.Fatal(err)
					}
					if same != c.same {
						t.Fatalf("SubtreeSame = %v, want %v", same, c.same)
					}
				}
			})
		}
	}
}

// Pages the two share whole inside the folder are never read.
func TestSubtreeSameSkipsSharedPages(t *testing.T) {
	st := NewMemStore()
	p := subtreeIndex(t, st, treeEntries(2000), 10)
	h := treeEntries(2000)
	h["b/x"].Size = 99
	x := subtreeIndex(t, st, h, 10)
	same, pages, err := SubtreeSame(context.Background(), p, x, "a")
	if err != nil || !same {
		t.Fatalf("same=%v err=%v", same, err)
	}
	if pages > 4 {
		t.Fatalf("read %d pages of a %d-page index for an unchanged folder", pages, len(p.Root.Pages))
	}
}

// A folder rewritten whole is told apart at its first entries, not after
// reading every page of it.
func TestSubtreeSameStopsAtTheFirstDifference(t *testing.T) {
	st := NewMemStore()
	p := subtreeIndex(t, st, treeEntries(20000), 2)
	h := treeEntries(20000)
	for k, e := range h {
		if IsUnder(k, "a") && k != "a" {
			e.Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002")
		}
	}
	x := subtreeIndex(t, st, h, 2)
	same, pages, err := SubtreeSame(context.Background(), p, x, "a")
	if err != nil || same {
		t.Fatalf("same=%v err=%v", same, err)
	}
	if pages > 6 {
		t.Fatalf("read %d of %d pages before the first difference", pages, len(p.Root.Pages))
	}
}

// Diff still finds every change once SkipPage stops reading the page it
// skips.
func TestDiffAfterSkippedPages(t *testing.T) {
	st := NewMemStore()
	p := subtreeIndex(t, st, treeEntries(500), 7)
	h := treeEntries(500)
	h["a/f00250"].Vid = VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002")
	delete(h, "a/f00400")
	h["b/y"] = &Entry{Path: "b/y", Type: TypeFile, Vid: VidOf("vc_01M3WFYCJCNZN6Z7P83HT1F002")}
	x := subtreeIndex(t, st, h, 7)
	ch, err := Diff(context.Background(), p, x)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, c := range ch {
		got[c.Path] = c.Del
	}
	if len(ch) != 3 || got["a/f00250"] || !got["a/f00400"] || got["b/y"] {
		t.Fatalf("Diff = %+v", got)
	}
}
