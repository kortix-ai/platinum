package volimg

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// sameTime stands for the bytes: files of one size and time have the same here.
func sameTime(_ context.Context, a, b FileRef) (bool, error) { return a.E.MtimeNs == b.E.MtimeNs, nil }

// A program goes on writing to a file whose name is a folder at head, and each
// of its commits is merged: beside the folder is one copy, the newest version,
// not one for each commit.
func TestMergeFileWrittenOnBesideAFolderHasOneCopy(t *testing.T) {
	ctx := context.Background()
	for _, name := range []string{"X", "X.log", "s/X"} {
		for _, oneBatch := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/one_batch=%v", name, oneBatch), func(t *testing.T) {
				st, v1, v2 := NewMemStore(), at(1, "base"), at(2, "head")
				version := func(vid string, i int) string {
					return fmt.Sprintf("f:%s@%d:%d", vid, i, i)
				}
				head := NewHeadView(buildIndex(t, st, spec{"s": "d:" + v1, name: "d:" + v2, name + "/f": "f:" + v2}))
				was, wasVid := spec{"s": "d:" + v1}, v1
				for i := 3; i < 20; i++ {
					vid := string([]byte{0, 1, 0, byte(i), 0, 0}) + "own" // a minute each
					now := spec{"s": "d:" + v1, name: version(vid, i)}
					b, m := buildIndex(t, st, copySpec(was)), buildIndex(t, st, copySpec(now))
					changes, err := Diff(ctx, b, m)
					if err != nil {
						t.Fatal(err)
					}
					plan, err := PlanJobOpts(ctx, head, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(vid), BaseVid: vidOf(wasVid), BaseOwn: i > 3})
					if err != nil {
						t.Fatal(err)
					}
					if r := reports(plan.Overwritten); len(r) != 1 || !strings.HasSuffix(r[0], " conflict_copy") {
						t.Errorf("commit %d: reported %q", i, r)
					}
					var copies []Entry
					kids, err := head.Children(ctx, ParentOf(name), "", 0)
					if err != nil {
						t.Fatal(err)
					}
					var ops []EntryOp
					for i, k := range kids {
						if ops = append(ops, EntryOp{Entry: &kids[i]}); strings.Contains(k.Path, " (conflict ") {
							copies = append(copies, k)
						}
					}
					if len(copies) != 1 || copies[0].Vid != vidOf(vid) || copies[0].MtimeNs != int64(i) {
						t.Fatalf("commit %d: %d copies: %+v", i, len(copies), copies)
					}
					if f := flatten(t, head); f[name] != "d:"+v2 || f[name+"/f"] != "f:"+v2 {
						t.Fatalf("commit %d: head's folder: %v", i, f)
					}
					if !oneBatch { // the next one runs over the head this one made
						next := flatten(t, head)
						for p := range next {
							if strings.Contains(p, " (conflict ") {
								next[p] = version(vid, i)
							}
						}
						head = NewHeadView(buildIndex(t, st, next))
					}
					was, wasVid = now, vid
				}
			})
		}
	}
}

// Only a copy of the version that this mount itself has written over since is
// used again. In every other case the merge does what it does for a mount's
// first commit: a copy of its own.
func TestMergeWritesOverNoOtherConflictCopy(t *testing.T) {
	const cp, old = "X (conflict 1970-02-19 1702)", "X (conflict 1970-02-19 1702 3)"
	v1, other, before, own, side := at(1, "base"), at(2, "other"), at(3, "own"), at(5, "own"), at(6, "own")
	head := func(more spec) spec {
		more["X"], more["X/f"] = "d:"+v1, "f:"+v1
		return more
	}
	many := func(name string, s spec) spec {
		for i := 0; i < 1000; i++ {
			s[fmt.Sprintf("%s%04d", name, i)] = "f:" + v1
		}
		return s
	}
	for _, c := range []struct {
		name    string
		H, B, M spec // B and M besides X
		x       string
		base    string
		want    spec // nil: as with no commit before it
	}{
		{name: "the copy", H: spec{old: "f:" + own + "@5"}, want: spec{cp: "f:" + side}},
		{name: "the copy, which the mount has too", H: spec{old: "f:" + own + "@5"}, M: spec{old: "f:" + own + "@5"}, want: spec{cp: "f:" + side}},
		{name: "the mount's sync is a commit behind", H: spec{old: "f:" + own + "@5"}, B: spec{old: "f:" + before + "@3"}, M: spec{old: "f:" + before + "@3"}, want: spec{cp: "f:" + side}},
		{name: "a rerun", H: spec{cp: "f:" + side + "@6"}, want: spec{cp: "f:" + side}},
		{name: "more than one page of older copies", H: func() spec {
			s := spec{old: "f:" + own + "@5"}
			for i := 0; i < 200; i++ {
				s[fmt.Sprintf("X (conflict 1970-02-19 1702 1%03d)", i)] = "f:" + before
			}
			return s
		}(), want: func() spec {
			s := spec{cp: "f:" + side}
			for i := 0; i < 200; i++ {
				s[fmt.Sprintf("X (conflict 1970-02-19 1702 1%03d)", i)] = "f:" + before
			}
			return s
		}()},
		{name: "in a folder of many files", H: many("Y", spec{old: "f:" + own + "@5"}), B: many("Y", spec{}), M: many("Y", spec{}), want: many("Y", spec{cp: "f:" + side})},
		{name: "too many files whose names start with this one's", H: spec{old: "f:" + own + "@5"}, B: many("X", spec{}), M: many("X", spec{})},
		{name: "changed by another mount", H: spec{old: "f:" + other + "@5"}},
		{name: "changed by this commit", H: spec{old: "f:" + own + "@5"}, M: spec{old: "f:" + side + "@6"}},
		{name: "another file of the commit before", H: spec{old: "f:" + own + "@4"}},
		{name: "another size", H: spec{old: "f:" + own + "@5:7"}},
		{name: "the file was replaced since: a sync does that, and so do programs", H: spec{old: "f:" + own + "@5"}, x: "f:" + own + "@5#77"},
		{name: "a folder", H: spec{old: "d:" + own + "@5"}, x: "f:" + own + "@5:0"},
		{name: "a folder, as this was", H: spec{old: "d:" + own + "@5"}, x: "d:" + own + "@5"},
		{name: "a link to somewhere else", H: spec{old: "l:" + own + "@5:there"}, x: "l:" + own + "@5:here"},
		{name: "a file that the mount's programs gave that name", H: spec{old: "f:" + own + "@5"}, B: spec{old: "f:" + own + "@5"}, M: spec{old: "f:" + own + "@5"}},
		{name: "opened as a database by another mount", H: spec{old: "f:" + own + "@5", old + "-wal": "f:" + other}},
		{name: "opened as a database by this mount", H: spec{old: "f:" + own + "@5"}, B: spec{old: "f:" + before + "@3"}, M: spec{old: "f:" + own + "@5", old + "-wal": "f:" + side}},
		{name: "the base is another mount's", H: spec{old: "f:" + own + "@5"}, base: "head"},
		{name: "written with an earlier commit", H: spec{old: "f:" + before + "@3"}, x: "f:" + before + "@3"},
		{name: "of another file", H: spec{"XX (conflict 1970-02-19 1702)": "f:" + own + "@5", "X (conflict 1970-02-19 1702).log": "f:" + own + "@5"}},
		{name: "a copy that a user gave another name", H: spec{"X (conflict keep)": "f:" + own + "@5"}},
		{name: "a copy that a user gave a longer name", H: spec{old + " keep": "f:" + own + "@5"}},
		{name: "no copy", H: spec{}},
		{name: "removed by this commit", H: spec{old: "f:" + own + "@5"}, B: spec{old: "f:" + own + "@5"}, want: spec{cp: "f:" + side}},
	} {
		t.Run(c.name, func(t *testing.T) {
			run := func(baseOwn bool) spec {
				ctx, st := context.Background(), NewMemStore()
				x := "f:" + own + "@5"
				if c.x != "" {
					x = c.x
				}
				B, M := copySpec(c.B), copySpec(c.M)
				B["X"], M["X"] = x, "f:"+side+"@6"
				h, b, m := NewHeadView(buildIndex(t, st, head(copySpec(c.H)))), buildIndex(t, st, B), buildIndex(t, st, M)
				changes, err := Diff(ctx, b, m)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(side), BaseVid: vidOf(own), BaseOwn: baseOwn}); err != nil {
					t.Fatal(err)
				}
				return flatten(t, h)
			}
			want := run(false)
			if c.want != nil {
				want = head(copySpec(c.want))
			} else if len(want) <= len(c.H)+2 {
				t.Fatalf("no copy of its own: %v", want)
			}
			if got := run(c.base == ""); !reflect.DeepEqual(got, want) {
				t.Errorf("head %v, want %v", got, want)
			}
		})
	}
}

// Several mounts go on writing to one file, or to one database, each to its
// own version: a program keeps it open, so no sync can bring the others' in.
// Each commit is merged. The newest version is at the name, and beside it is one
// copy for each other mount, with the newest that it has written.
func TestMergeMountsWritingInTurnHaveOneCopyEach(t *testing.T) {
	ctx := context.Background()
	for _, kind := range []string{"a file", "a database", "a database's -wal", "both"} {
		for _, writers := range []int{2, 3, 5} {
			for _, oneBatch := range []bool{true, false} {
				for _, newest := range []string{"last", "one mount's"} {
					t.Run(fmt.Sprintf("%s/writers=%d/one_batch=%v/newest=%s", kind, writers, oneBatch, newest), func(t *testing.T) {
						st, v0 := NewMemStore(), at(1, "base")
						// Commit i is taken in minute i. Its file is written just before
						// that, or just after this mount's commit before.
						version := func(vid string, i int) spec {
							at := int64(1<<32+i<<16) * 1e6
							if newest == "one mount's" && i%writers > 0 {
								at = int64(1<<32+(i-writers)<<16)*1e6 + 1e6
							}
							f := fmt.Sprintf("f:%s@%d:%d", vid, at, 100+i)
							switch kind {
							case "a file":
								return spec{"x.log": f}
							case "a database":
								return spec{"x.db": f}
							case "both":
								return spec{"x.db": f, "x.db-wal": f}
							}
							return spec{"x.db": "f:" + v0 + "@1:1", "x.db-wal": f}
						}
						head := NewHeadView(buildIndex(t, st, version(v0, 0)))
						was, wasVid, last := map[int]spec{}, map[int]string{}, map[int]int{}
						for i := 1; i <= 24; i++ {
							w := i % writers
							if was[w] == nil {
								was[w], wasVid[w] = version(v0, 0), v0
							}
							vid := string([]byte{0, 1, 0, byte(i), 0, 0}) + "own" // a minute each
							now := version(vid, i)
							b, m := buildIndex(t, st, copySpec(was[w])), buildIndex(t, st, copySpec(now))
							changes, err := Diff(ctx, b, m)
							if err != nil {
								t.Fatal(err)
							}
							if _, err := PlanJobOpts(ctx, head, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(vid), BaseVid: vidOf(wasVid[w]), BaseOwn: last[w] > 0}); err != nil {
								t.Fatal(err)
							}
							was[w], wasVid[w], last[w] = now, vid, i
							var got, want []string
							next := spec{}
							for p, v := range flatten(t, head) {
								e, _, err := head.Lookup(ctx, p)
								if err != nil {
									t.Fatal(err)
								}
								next[p] = fmt.Sprintf("%s@%d:%d", v, e.MtimeNs, e.Size)
								if e.Size > 1 {
									got = append(got, fmt.Sprint(e.Size))
								}
							}
							for _, n := range last {
								want = append(want, fmt.Sprint(100+n))
								if kind == "both" {
									want = append(want, fmt.Sprint(100+n))
								}
							}
							sort.Strings(got)
							if sort.Strings(want); !reflect.DeepEqual(got, want) {
								t.Fatalf("commit %d: versions %v, want %v: %q", i, got, want, next)
							}
							if !oneBatch {
								head = NewHeadView(buildIndex(t, st, next))
							}
						}
					})
				}
			}
		}
	}
}

// The copy of a database is the mount's own to replace only when it wrote on in
// the same files: head's version, brought by a sync, comes as another file, and
// where the database file is the same in both, in the -wal alone.
func TestMergeKeepsTheCopyOfADatabaseThatASyncReplaced(t *testing.T) {
	const cp = "x (conflict 1970-02-19 1702 3).db"
	v0, other, own, side := at(1, "base"), at(4, "other"), at(5, "own"), at(6, "own")
	for _, c := range []struct {
		name          string
		db, wal       string // what the commit before had
		nowDB, nowWAL string
		stays         bool
	}{
		{"wrote on to the -wal", "f:" + v0 + "@1:10", "f:" + own + "@5:50", "f:" + v0 + "@1:10", "f:" + side + "@6:60", false},
		{"the -wal is another file", "f:" + v0 + "@1:10", "f:" + own + "@5:50", "f:" + v0 + "@1:10", "f:" + side + "@6#7:60", true},
		{"the database is another file", "f:" + v0 + "@1:10", "f:" + own + "@5:50", "f:" + v0 + "@1#7:10", "f:" + side + "@6:60", true},
		{"the -wal is gone", "f:" + v0 + "@1:10", "f:" + own + "@5:50", "f:" + side + "@6:60", "", true},
		{"wrote the database before too", "f:" + own + "@5:11", "f:" + own + "@5:50", "f:" + side + "@6:60", "", false},
		{"wrote neither with the commit before", "f:" + v0 + "@1:10", "f:" + v0 + "@1:50", "f:" + v0 + "@1:10", "f:" + side + "@6:60", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			h := NewHeadView(buildIndex(t, st, spec{"x.db": "f:" + other + "@4:40", cp: c.db, cp + "-wal": c.wal}))
			B, M := spec{"x.db": c.db, "x.db-wal": c.wal}, spec{"x.db": c.nowDB, "x.db-wal": c.nowWAL}
			if c.nowWAL == "" {
				delete(M, "x.db-wal")
			}
			b, m := buildIndex(t, st, B), buildIndex(t, st, M)
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(side), BaseVid: vidOf(own), BaseOwn: true}); err != nil {
				t.Fatal(err)
			}
			for _, p := range []string{cp, cp + "-wal"} {
				if _, ok, err := h.Lookup(ctx, p); err != nil || ok != c.stays {
					t.Errorf("%s is there: %v, want %v (%v)", p, ok, c.stays, err)
				}
			}
			sizes := map[uint64]int{}
			for p := range flatten(t, h) {
				e, _, _ := h.Lookup(ctx, p)
				sizes[e.Size]++
			}
			if sizes[40] != 1 || sizes[60] != 1 {
				t.Errorf("both mounts' versions are not there once: %v", sizes)
			}
		})
	}
}

// The mount's commit before gave two files one size and time, and the copies of
// both are named alike: the one that is there can be the other's, so it stays.
func TestMergeKeepsACopyThatCanBeAnotherFiles(t *testing.T) {
	const cp = "X (conflict 1970-02-19 1702).txt"
	base, other, own, side := at(1, "base"), at(4, "other"), at(5, "own"), at(6, "own")
	long := strings.Repeat("n", 220)
	for _, c := range []struct{ p, twin, cp string }{
		{"X.txt", "X (conflict old).txt", cp},
		{"X (conflict old).txt", "X.txt", cp},
		{"X (conflict old)", "X", strings.TrimSuffix(cp, ".txt")},
		{long, long + "nnnnnnnnnnnnnnn", long + " (conflict 1970-02-19 1702)"},
	} {
		for _, wrote := range []bool{true, false} {
			t.Run(fmt.Sprintf("%.20s/%.20s/wrote_both=%v", c.p, c.twin, wrote), func(t *testing.T) {
				ctx, st := context.Background(), NewMemStore()
				h := NewHeadView(buildIndex(t, st, spec{c.p: "f:" + other + "@4:40", c.cp: "f:" + own + "@5:50"}))
				B, M := spec{c.p: "f:" + own + "@5:50", c.twin: "f:" + own + "@5:50"}, spec{c.p: "f:" + side + "@6:60", c.twin: "f:" + own + "@5:50"}
				if !wrote {
					B[c.twin], M[c.twin] = "f:"+base+"@5:50", "f:"+base+"@5:50"
				}
				b, m := buildIndex(t, st, B), buildIndex(t, st, M)
				changes, err := Diff(ctx, b, m)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(side), BaseVid: vidOf(own), BaseOwn: true}); err != nil {
					t.Fatal(err)
				}
				there := false
				for p := range flatten(t, h) {
					e, _, _ := h.Lookup(ctx, p)
					there = there || e.Size == 50
				}
				if there != wrote {
					t.Errorf("the copy is there: %v, want %v: %v", there, wrote, flatten(t, h))
				}
			})
		}
	}
}
