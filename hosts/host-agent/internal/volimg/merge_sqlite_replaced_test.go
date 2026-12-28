package volimg

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// One mount goes on writing to a SQLite database, and another has put a folder
// or a link at its name. The database then has a conflict copy with all its
// parts, whoever is merged first: its newest rows are in the -wal, and without
// it the copy is an older database, or none.
func TestDriveDatabaseWhoseNameIsAFolderNowIsKeptWhole(t *testing.T) {
	const cp = "x (conflict 1970-02-19 1702).db"
	base, other, side := at(1, "base"), at(6, "other"), at(9, "side")
	f := func(vid string, mtime, size int) string { return fmt.Sprintf("f:%s@%d:%d", vid, mtime, size) }
	db := func(vid string, mtime int, sizes ...int) spec {
		s := spec{"x.db": f(base, 1, 10)}
		for i, n := range sizes {
			s[SQLiteMembers("x.db")[i]] = f(vid, mtime, n)
		}
		return s
	}
	wal := func(vid string, mtime, size int) spec {
		return spec{"x.db": f(base, 1, 10), "x.db-wal": f(vid, mtime, size)}
	}
	folder := func(vid string) spec { return spec{"x.db": "d:" + vid, "x.db/f": f(vid, 1, 1)} }
	link := func(vid string, mtime int) spec { return spec{"x.db": fmt.Sprintf("l:%s@%d:there", vid, mtime)} }
	newer := 1 << 62 // than every write of the job's
	for _, c := range []struct {
		name    string
		H, B, M spec
		want    []string
	}{
		{"the job makes a folder, head's -wal has grown", wal(other, 6, 60), wal(base, 1, 11), folder(side),
			[]string{"x.db/f=1", cp + "=10", cp + "-wal=60"}},
		{"the job makes a folder, head's is as the job had it", wal(base, 1, 11), wal(base, 1, 11), folder(side),
			[]string{"x.db/f=1"}},
		{"the job makes a folder, head's database is new and has no -wal", db(other, 6, 61), db(base, 1, 10), folder(side),
			[]string{"x.db/f=1", cp + "=61"}},
		{"the job makes a folder, head has a link and a file named like its -wal", spec{"x.db": link(other, 6)["x.db"], "x.db-wal": f(other, 6, 60)}, wal(base, 1, 11), folder(side),
			[]string{"x.db/f=1", cp + "->there", "x.db-wal=60"}},
		{"the job makes a folder, head's database and -wal are new", db(other, 6, 61, 60), wal(base, 1, 11), folder(side),
			[]string{"x.db/f=1", cp + "=61", cp + "-wal=60"}},
		{"the job makes a folder, head has a -journal", spec{"x.db": f(other, 6, 61), "x.db-journal": f(other, 6, 62)}, db(base, 1, 10), folder(side),
			[]string{"x.db/f=1", cp + "=61", cp + "-journal=62"}},
		{"the job writes into its folder, head has made a database of it", db(other, 6, 61, 60), spec{"x.db": "d:" + base}, spec{"x.db": "d:" + base, "x.db/f": f(side, 7, 1)},
			[]string{"x.db/f=1", cp + "=61", cp + "-wal=60"}},
		{"the job makes a link, head's -wal has grown", wal(other, 6, 60), wal(base, 1, 11), link(side, 7),
			[]string{"x.db->there", cp + "=10", cp + "-wal=60"}},
		{"head has a folder, the job's -wal has grown", folder(other), wal(base, 1, 11), wal(side, 7, 70),
			[]string{"x.db/f=1", cp + "=10", cp + "-wal=70"}},
		{"head has a folder, the job's database and -wal are new", folder(other), wal(base, 1, 11), db(side, 7, 71, 70),
			[]string{"x.db/f=1", cp + "=71", cp + "-wal=70"}},
		{"head has a newer link, the job's -wal has grown", link(other, newer), wal(base, 1, 11), wal(side, 7, 70),
			[]string{"x.db->there", cp + "=10", cp + "-wal=70"}},
		{"head has a newer link, the job's database and -wal are new", link(other, newer), wal(base, 1, 11), db(side, 7, 71, 70),
			[]string{"x.db->there", cp + "=71", cp + "-wal=70"}},
		{"head has an older link, the job's -wal has grown", link(other, 6), wal(base, 1, 11), wal(side, 7, 70),
			[]string{cp + "->there", "x.db=10", "x.db-wal=70"}},
		{"head has a folder named like the -wal, the job's -wal has grown", spec{"x.db": f(base, 1, 10), "x.db-wal": "d:" + other, "x.db-wal/f": f(other, 1, 1)}, wal(base, 1, 11), wal(side, 7, 70),
			[]string{"x.db-wal/f=1", "x.db=10", cp + "-wal=70"}},
		{"git: head has a folder, the job's database and -wal are new", folder(other), wal(base, 1, 11), db(side, 7, 71, 70),
			[]string{"x.db=71", "x.db-wal=70"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			h, b, m := NewHeadView(buildIndex(t, st, c.H)), buildIndex(t, st, c.B), buildIndex(t, st, c.M)
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			git := strings.HasPrefix(c.name, "git:")
			plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: !git, SideVid: vidOf(side), BaseVid: vidOf(base),
				SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.MtimeNs == b.E.MtimeNs, nil }})
			if err != nil {
				t.Fatal(err)
			}
			if git && !slices.ContainsFunc(plan.Actions, func(a Action) bool { return a.Kind == ActRemove && a.Path == "x.db" }) {
				t.Error("the plan writes a file where a folder is")
			}
			var got []string
			for p := range flatten(t, h) {
				switch e, _, _ := h.Lookup(ctx, p); e.Type {
				case TypeFile:
					got = append(got, fmt.Sprintf("%s=%d", p, e.Size))
				case TypeSymlink:
					got = append(got, p+"->"+e.Target)
				}
			}
			if slices.Sort(got); !slices.Equal(got, slices.Sorted(slices.Values(c.want))) {
				t.Errorf("head has\n\t%s\nwant\n\t%s", strings.Join(got, "\n\t"), strings.Join(c.want, "\n\t"))
			}
		})
	}
}
