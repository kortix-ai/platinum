package volimg

import (
	"context"
	"maps"
	"math/rand"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func TestForeignRemovedSplit(t *testing.T) {
	lookalikes := []Change{{Path: "n\xff", Del: true}, {Path: "n\uFFFD/x", Del: true}, {Path: "n", Del: true}}
	if own, foreign := (ForeignRemoved{"n\uFFFD/": true}).Split(lookalikes); len(own) != 1 || own[0].Path != "n" || !foreign["n\xff"] || !foreign["n\uFFFD/x"] {
		t.Errorf("a name that is not UTF-8: the mount's own are %v and the others %v", own, foreign)
	}
	changes := []Change{{Path: "a", Del: true}, {Path: "b"}, {Path: "d", Del: true}, {Path: "d/x", Del: true}, {Path: "d/y"}, {Path: "dd", Del: true}}
	for _, c := range []struct {
		names        ForeignRemoved
		own, foreign []string
	}{
		{nil, []string{"a", "b", "d", "d/x", "d/y", "dd"}, nil},
		{ForeignRemoved{"a": true, "b": true}, []string{"b", "d", "d/x", "d/y", "dd"}, []string{"a"}},
		{ForeignRemoved{"d": true}, []string{"a", "b", "d/x", "d/y", "dd"}, []string{"d"}},
		{ForeignRemoved{"d/": true}, []string{"a", "b", "d/y", "dd"}, []string{"d", "d/x"}},
		{ForeignRemoved{"/": true}, []string{"b", "d/y"}, []string{"a", "d", "d/x", "dd"}},
	} {
		own, foreign := c.names.Split(changes)
		var got []string
		for _, o := range own {
			got = append(got, o.Path)
		}
		if theirs := slices.Sorted(maps.Keys(foreign)); !slices.Equal(got, c.own) || !slices.Equal(theirs, c.foreign) {
			t.Errorf("%v: the mount's own are %q and the others %q, want %q and %q", c.names, got, theirs, c.own, c.foreign)
		}
	}
}

// A save with removals that are not the mount's own is merged as if a save of
// those alone had gone before it: on random trees, with folders and databases.
func TestForeignRemovalsMergeAsIfSavedBefore(t *testing.T) {
	paths := []string{"d", "d/e", "d/e/y", "d/x", "x.db", "x.db-journal", "x.db-wal", "z"}
	ctx, rnd := context.Background(), rand.New(rand.NewSource(1))
	drop := func(s spec, p string) {
		maps.DeleteFunc(s, func(q, _ string) bool { return q == p || strings.HasPrefix(q, p+"/") })
	}
	// changed is s with changes that carry vid, at none of the paths in not.
	changed := func(s spec, vid string, not map[string]bool) spec {
		s = maps.Clone(s)
		for _, p := range paths {
			up := s[ParentOf(p)]
			if not[p] || ParentOf(p) != "" && !strings.HasPrefix(up, "d:") {
				continue
			}
			switch rnd.Intn(5) {
			case 0:
				drop(s, p)
			case 1:
				drop(s, p)
				if s[p] = "f:" + vid; strings.HasPrefix(p, "d") && p != "d/x" && p != "d/e/y" && rnd.Intn(4) > 0 {
					s[p] = "d:" + vid
				}
			}
		}
		return s
	}
	merged, kept := 0, 0
	for n := 0; n < 4000; n++ {
		st := NewMemStore()
		base := changed(spec{"d": "d:1", "d/e": "d:1", "d/e/y": "f:1", "d/x": "f:1", "x.db": "f:1", "x.db-wal": "f:1", "z": "f:1"}, "2", nil)
		before, gone, names := maps.Clone(base), map[string]bool{}, ForeignRemoved{}
		for _, p := range paths {
			if _, ok := base[p]; ok && (gone[ParentOf(p)] || rnd.Intn(3) == 0) {
				drop(before, p)
				gone[p], names[p] = true, true
			}
		}
		head, side := changed(base, "H", nil), changed(before, "S", gone)
		if len(gone) == 0 {
			continue
		}
		merge := func(b Tree, m *Index, cs []Change) (spec, *Plan) {
			h := NewHeadView(buildIndex(t, st, maps.Clone(head)))
			plan, err := PlanJobOpts(ctx, h, b, m, cs, "", PlanOpts{SideVid: vidOf("S"), KeepBoth: true})
			if err != nil {
				t.Fatal(err)
			}
			return flatten(t, h), plan
		}
		m := buildIndex(t, st, maps.Clone(side))
		b, b2 := buildIndex(t, st, maps.Clone(base)), buildIndex(t, st, maps.Clone(before))
		cs, err := Diff(ctx, b, m)
		if err != nil {
			t.Fatal(err)
		}
		cs2, err := Diff(ctx, b2, m)
		if err != nil {
			t.Fatal(err)
		}
		own, foreign := names.Split(cs)
		got, plan := merge(Without(b, foreign), m, own)
		want, wantPlan := merge(b2, m, cs2)
		if !reflect.DeepEqual(got, want) || !reflect.DeepEqual(plan.Actions, wantPlan.Actions) {
			t.Fatalf("base %v, removed by a sync %v, save %v, volume %v:\nmerged  %v\nwant    %v", base, gone, side, head, got, want)
		}
		merged++
		for p := range gone {
			if _, ok := got[p]; ok {
				kept++
			}
		}
	}
	if merged < 3000 || kept < 1000 {
		t.Fatalf("%d merged, %d removed paths kept: not much of a test", merged, kept)
	}
}
