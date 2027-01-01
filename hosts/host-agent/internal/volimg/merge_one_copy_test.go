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

// Several mounts go on writing to one database, each to its own version: a
// program keeps it open, so no sync can bring the others' in. Each commit is
// merged. The newest version is at the name, and beside it is one copy for each
// other mount, with the newest that it has written.
func TestMergeMountsWritingInTurnHaveOneCopyEach(t *testing.T) {
	ctx := context.Background()
	for _, kind := range []string{"the -wal", "both files"} {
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
							if kind == "both files" {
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
								if kind == "both files" {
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

// Two mounts wrote the same bytes, each on its own, and a third one's version
// is newer. Then the first mount writes on in the same file. What it had before
// may go with that, but the second mount never wrote over its version: that one
// stays, also when the merge took the two for one.
func TestMergeWritesOverNoCopyThatStandsForTwoMounts(t *testing.T) {
	ctx := context.Background()
	base, first, second, newest, next := at(1, "base"), at(3, "first"), at(4, "second"), at(5, "newest"), at(6, "next")
	f := func(vid string, mtime int) string { return fmt.Sprintf("f:%s@%d:%d", vid, mtime, mtime) }
	for _, c := range []struct {
		name    string
		version func(vid string, mtime int) spec
		then    func(spec) // what the first mount writes on to its version
	}{
		{"a file", func(vid string, mtime int) spec { return spec{"x.log": f(vid, mtime)} },
			func(s spec) { s["x.log"] = f(next, 80) }},
		{"a database", func(vid string, mtime int) spec { return spec{"x.db": f(base, 1), "x.db-wal": f(vid, mtime)} },
			func(s spec) { s["x.db-wal"] = f(next, 80) }},
		{"a database that is closed, and then opened again", func(vid string, mtime int) spec { return spec{"x.db": f(vid, mtime)} },
			func(s spec) { s["x.db-wal"] = f(next, 80) }},
	} {
		for name, order := range map[string][]string{
			"the copy is there already":            {newest, first, second},
			"the version is at the name":           {second, first, newest},
			"the other one's is the copy":          {newest, second, first},
			"the other one's version was replaced": {second, newest, first},
		} {
			t.Run(c.name+"/"+name, func(t *testing.T) {
				st := NewMemStore()
				head := NewHeadView(buildIndex(t, st, c.version(base, 2)))
				merge := func(vid, before string, B, M spec) {
					t.Helper()
					b, m := buildIndex(t, st, copySpec(B)), buildIndex(t, st, copySpec(M))
					changes, err := Diff(ctx, b, m)
					if err != nil {
						t.Fatal(err)
					}
					if _, err := PlanJobOpts(ctx, head, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(vid), BaseVid: vidOf(before), BaseOwn: before != base}); err != nil {
						t.Fatal(err)
					}
				}
				for _, vid := range order {
					mtime := 70
					if vid == newest {
						mtime = 1 << 62
					}
					merge(vid, base, c.version(base, 2), c.version(vid, mtime))
				}
				now := c.version(first, 70)
				c.then(now)
				merge(next, first, c.version(first, 70), now)
				for p := range flatten(t, head) {
					e, _, _ := head.Lookup(ctx, p)
					if _, wal, _ := head.Lookup(ctx, p+"-wal"); e.Size == 70 && !wal {
						return
					}
				}
				t.Errorf("the second mount's version is nowhere: %q", flatten(t, head))
			})
		}
	}
}

// Only the copy of the version that this mount itself has written over since
// goes. In every other case the version it had before stays.
func TestMergeWritesOverNoOtherConflictCopy(t *testing.T) {
	const tag = " (conflict 1970-02-19 1702"
	v0, other, before, own, side := at(1, "base"), at(2, "other"), at(3, "own"), at(5, "own"), at(6, "own")
	db, wal := "f:"+v0+"@1:1", "f:"+own+"@5:50"
	long := strings.Repeat("n", 181)
	cp := func(n int) spec {
		return spec{fmt.Sprintf("x%s %d).db", tag, n): db, fmt.Sprintf("x%s %d).db-wal", tag, n): wal}
	}
	with := func(s spec, more ...string) spec {
		for i := 0; i < len(more); i += 2 {
			if s[more[i]] = more[i+1]; more[i+1] == "" {
				delete(s, more[i])
			}
		}
		return s
	}
	const cp3 = "x" + tag + " 3).db"
	for _, c := range []struct {
		name    string
		p       string // the database, else x.db
		H, B, M spec   // what else is there
		b, m    spec   // of the database in the job's base and in the job
		notOwn  bool   // the job's base is not the mount's own commit
		stays   bool
		broken  bool // the job's version does not open
	}{
		{name: "the copy", H: cp(3)},
		{name: "the mount's version does not open", H: cp(3), stays: true, broken: true},
		{name: "the copy of a version with a -journal", H: spec{cp3: db, cp3 + "-journal": wal},
			b: spec{"": db, "-journal": wal}, m: spec{"": db, "-journal": "f:" + side + "@6:60"}},
		{name: "the mount has the copy too", H: cp(3), M: cp(3)},
		{name: "the mount's sync is a commit behind", H: cp(3), B: spec{cp3: db, cp3 + "-wal": "f:" + before + "@3:30"}, M: spec{cp3: db, cp3 + "-wal": "f:" + before + "@3:30"}},
		{name: "the commit before wrote the database file too, and now it has no -wal", H: spec{cp3: "f:" + own + "@5:11", cp3 + "-wal": wal},
			b: spec{"": "f:" + own + "@5:11", "-wal": wal}, m: spec{"": "f:" + side + "@6:60"}},
		{name: "older copies before it", H: func() spec {
			s := cp(100)
			for i := 1; i < 100; i++ {
				s[fmt.Sprintf("x%s %d).db", tag, i)] = "f:" + before
			}
			return s
		}()},
		{name: "copies before it have gone", H: with(cp(12), fmt.Sprintf("x%s 6).db", tag), "f:"+before)},
		{name: "the commit before wrote to other files too", H: cp(3), B: spec{"x.log": "f:" + own, "y (conflict old).db": "f:" + own}},
		{name: "an earlier commit wrote to another database of that name", H: cp(3), B: spec{"x (conflict old).db-wal": "f:" + before}, M: spec{"x (conflict old).db-wal": "f:" + before}},

		{name: "changed by another mount", H: with(cp(3), cp3+"-wal", "f:"+other+"@5:50"), stays: true},
		{name: "another mount wrote to its database file", H: with(cp(3), cp3, "f:"+other+"@1:1"), stays: true},
		{name: "opened by another mount in another mode", H: with(cp(3), cp3+"-journal", "f:"+other), stays: true},
		{name: "a user gave it another name", H: spec{"x (conflict keep).db": db, "x (conflict keep).db-wal": wal}, stays: true},
		{name: "the -wal was replaced since: a sync does that", H: cp(3), m: spec{"": db, "-wal": "f:" + side + "@6#7:60"}, stays: true},
		{name: "the -wal was removed and made again", H: cp(3), m: spec{"": db, "-wal": "f:" + side + "@6!7:60"}, stays: true},
		{name: "the database file was replaced since", H: cp(3), m: spec{"": "f:" + v0 + "@1#7:1", "-wal": "f:" + side + "@6:60"}, stays: true},
		{name: "the -wal is gone", H: cp(3), m: spec{"": "f:" + side + "@6:60"}, stays: true},
		{name: "the base is another mount's", H: cp(3), notOwn: true, stays: true},
		{name: "of an earlier commit", H: spec{cp3: db, cp3 + "-wal": "f:" + before + "@5:50"},
			b: spec{"": db, "-wal": "f:" + before + "@5:50"}, stays: true},
		{name: "the commit before wrote to another database of that name", H: cp(3), B: spec{"x (conflict old).db-wal": "f:" + own}, M: spec{"x (conflict old).db-wal": "f:" + own}, stays: true},
		{name: "the same, the other way round", p: "x (conflict old).db", H: cp(3), B: spec{"x.db": db, "x.db-wal": "f:" + own}, M: spec{"x.db": db, "x.db-wal": "f:" + own}, stays: true},
		{name: "too many names to tell", H: cp(3), B: func() spec {
			s := spec{}
			for i := 0; i < 1000; i++ {
				s[fmt.Sprintf("x (conflict %04d).db", i)] = "f:" + before
			}
			return s
		}(), stays: true},
		{name: "a name so long that those of copies are cut", p: long + ".db", H: spec{long + tag + " 3).db": db, long + tag + " 3).db-wal": wal}, stays: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			p := "x.db"
			if c.p != "" {
				p = c.p
			}
			tree := func(s, version, byDefault spec) spec {
				if s = copySpec(s); version == nil {
					version = byDefault
				}
				for suffix, f := range version {
					s[p+suffix] = f
				}
				return s
			}
			if c.M == nil {
				c.M = c.B
			}
			h := NewHeadView(buildIndex(t, st, tree(c.H, nil, spec{"": db, "-wal": fmt.Sprintf("f:%s@%d:40", other, 1<<62)})))
			b := buildIndex(t, st, tree(c.B, c.b, spec{"": db, "-wal": wal}))
			m := buildIndex(t, st, tree(c.M, c.m, spec{"": db, "-wal": "f:" + side + "@6:60"}))
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SameBytes: sameTime, SideVid: vidOf(side), BaseVid: vidOf(own), BaseOwn: !c.notOwn,
				SQLiteOpens: func(_ context.Context, m SQLiteEntries) (bool, error) {
					if m.DB == nil || m.DB.Path != p {
						t.Errorf("asked about %+v", m)
					}
					return !c.broken, nil
				}}); err != nil {
				t.Fatal(err)
			}
			sizes := map[uint64]int{}
			for p := range flatten(t, h) {
				e, _, _ := h.Lookup(ctx, p)
				sizes[e.Size]++
			}
			if sizes[50] == 1 != c.stays || sizes[40] != 1 || sizes[60] != 1 {
				t.Errorf("the versions of 50 (stays: %v), 40 and 60 bytes are there %d, %d and %d times: %q", c.stays, sizes[50], sizes[40], sizes[60], flatten(t, h))
			}
		})
	}
}
