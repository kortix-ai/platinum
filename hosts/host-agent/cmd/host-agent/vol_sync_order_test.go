package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A writer keeps an index of its data files: it writes a generation's files,
// then the index naming them (renamed into place), then removes the files
// of an older generation. Every tree it ever had has each file its index
// names. A sync bringing a mount from one of those trees to a later one
// passes through a tree at every step it takes; each must be one where the
// index's files are all there. Removing first showed the old index beside
// the new head's removals: files it named were gone.
func TestVolSyncOrderKeepsTheWritersInvariant(t *testing.T) {
	file := func(p, body string, mtime int64) *volimg.Entry {
		return &volimg.Entry{Path: p, Type: volimg.TypeFile, Size: uint64(len(body)), MtimeNs: mtime, Target: body}
	}
	dir := func(p string, mtime int64) *volimg.Entry {
		return &volimg.Entry{Path: p, Type: volimg.TypeDir, MtimeNs: mtime}
	}
	gen := func(g int, mtime int64) []*volimg.Entry {
		var out []*volimg.Entry
		for i := range 3 {
			out = append(out, file(fmt.Sprintf("a/p-%d-%d", g, i), "data", mtime+int64(i)))
		}
		return out
	}
	index := func(g int, mtime int64) *volimg.Entry {
		var names []string
		for i := range 3 {
			names = append(names, fmt.Sprintf("a/p-%d-%d", g, i))
		}
		return file("a/INDEX", strings.Join(names, ","), mtime)
	}
	// M: generation 13 complete with its index; 14's files part way.
	m := map[string]*volimg.Entry{"a": dir("a", 100), "a/INDEX": index(13, 100), "a/p-14-0": gen(14, 110)[0]}
	for _, e := range gen(13, 90) {
		m[e.Path] = e
	}
	// H: generation 15 and its index; 13's files removed after it, 14's kept.
	// Folder b turned into a file, so what was under it goes first.
	m["b"], m["b/x"] = dir("b", 50), file("b/x", "x", 50)
	h := map[string]*volimg.Entry{"a": dir("a", 140), "a/INDEX": index(15, 130), "b": file("b", "now a file", 135)}
	for _, e := range append(gen(14, 110), gen(15, 120)...) {
		h[e.Path] = e
	}

	// The diff, in path order as volimg.Diff gives it.
	var dels, writes []volimg.Change
	for _, p := range volSortedKeys(m, h) {
		switch b, mh := m[p], h[p]; {
		case mh == nil:
			dels = append(dels, volimg.Change{Path: p, Del: true, B: b})
		case b == nil || b.MtimeNs != mh.MtimeNs || b.Type != mh.Type:
			writes = append(writes, volimg.Change{Path: p, B: b, M: mh})
		}
	}

	first, later := volSyncLateDels(dels, writes)
	if got := volChangePaths(first); len(got) != 1 || got[0] != "b/x" {
		t.Fatalf("removed before the writes = %v, want [b/x] (clears the way for the file b)", got)
	}
	var staged []volStageItem
	for _, ch := range writes {
		if ch.M.Type == volimg.TypeFile {
			staged = append(staged, volStageItem{path: ch.Path, e: ch.M})
		}
	}
	volSyncStageOrder(staged)

	// The guest's tree, step by step, in volSync's order.
	tree := map[string]*volimg.Entry{}
	for p, e := range m {
		tree[p] = e
	}
	check := func(step string) {
		t.Helper()
		idx := tree["a/INDEX"]
		for _, p := range strings.Split(idx.Target, ",") {
			if tree[p] == nil {
				t.Fatalf("after %s: a/INDEX names %s, which is not there: no tree the writer had", step, p)
			}
		}
	}
	for _, ch := range first {
		delete(tree, ch.Path)
		check("removing " + ch.Path)
	}
	delete(tree, "b") // the write of b clears the folder itself
	for _, it := range staged {
		tree[it.path] = it.e
		check("writing " + it.path)
	}
	for _, ch := range later {
		delete(tree, ch.Path)
		check("removing " + ch.Path)
	}
	for p := range h {
		if e := tree[p]; h[p].Type == volimg.TypeFile && (e == nil || e.MtimeNs != h[p].MtimeNs || e.Target != h[p].Target) {
			t.Fatalf("%s is not head's at the end", p)
		}
	}
	for p := range tree {
		if h[p] == nil {
			t.Fatalf("%s is still there at the end", p)
		}
	}
}

func volSortedKeys(ms ...map[string]*volimg.Entry) []string {
	seen := map[string]bool{}
	var out []string
	for _, m := range ms {
		for p := range m {
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
	}
	slices.Sort(out)
	return out
}
