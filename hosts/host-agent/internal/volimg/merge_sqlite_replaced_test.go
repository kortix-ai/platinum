package volimg

import (
	"context"
	"fmt"
	"math/rand"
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
		// Left where it is, the file would be gone when SQLite next opens the database.
		{"head has an older link and a file named like a -journal, the job's database has a -wal", spec{"x.db": link(other, 6)["x.db"], "x.db-journal": f(other, 6, 52)}, wal(base, 1, 11), db(side, 7, 71, 70),
			[]string{cp + "->there", cp + "-journal=52", "x.db=71", "x.db-wal=70"}},
		{"head has a folder named like the -wal, the job's -wal has grown", spec{"x.db": f(base, 1, 10), "x.db-wal": "d:" + other, "x.db-wal/f": f(other, 1, 1)}, wal(base, 1, 11), wal(side, 7, 70),
			[]string{"x.db-wal/f=1", "x.db=10", cp + "-wal=70"}},
		{"the job makes a folder, head's file has a folder named like a -wal", spec{"x.db": f(other, 6, 0), "x.db-wal": "d:" + other, "x.db-wal/f": f(other, 6, 60)}, spec{}, folder(side),
			[]string{"x.db/f=1", cp + "=0", "x.db-wal/f=60"}},
		{"the job makes a folder, head's database has a -journal and a link named like a -wal", spec{"x.db": f(other, 6, 61), "x.db-wal": link(other, 6)["x.db"], "x.db-journal": f(other, 6, 62)}, spec{}, folder(side),
			[]string{"x.db/f=1", cp + "=61", cp + "-journal=62", "x.db-wal->there"}},
		{"the job makes a folder, head's file has a database named like a -wal", spec{"x.db": f(other, 6, 61), "x.db-wal": f(other, 6, 52), "x.db-wal-wal": f(other, 6, 63)}, spec{}, folder(side),
			[]string{"x.db/f=1", cp + "=61", "x.db-wal=52", "x.db-wal-wal=63"}},
		{"the job makes a folder, and a database named like a -wal of head's file", spec{"x.db": f(other, 6, 61), "x.db-wal": f(base, 1, 51)}, spec{"x.db-wal": f(base, 1, 51)},
			spec{"x.db": "d:" + side, "x.db/f": f(side, 7, 1), "x.db-wal": f(base, 1, 51), "x.db-wal-wal": f(side, 7, 70)},
			[]string{"x.db/f=1", cp + "=61", "x.db-wal=51", "x.db-wal-wal=70"}},
		{"the job makes a folder and a file named like a -wal, head has a newer file", spec{"x.db": f(other, newer, 51)}, spec{}, spec{"x.db": "d:" + side, "x.db/f": f(side, 7, 1), "x.db-wal": f(side, 7, 70)},
			[]string{"x.db/f=1", cp + "=51", "x.db-wal=70"}},
		{"head has a folder, the job has a file named like a -wal", folder(other), spec{}, spec{"x.db-wal": f(side, 7, 70)},
			[]string{"x.db/f=1", "x.db-wal=70"}},
		{"head has a folder, the job a file and a database named like a -wal", folder(other), db(base, 1, 10), spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 50), "x.db-wal-wal": f(side, 7, 71)},
			[]string{"x.db/f=1", "x.db-wal=50", "x.db-wal-wal=71"}},
		{"the job makes a folder, head's file has another file named like a -wal", spec{"x.db": f(other, 6, 61), "x.db-wal": f(other, 6, 52)}, spec{}, folder(side),
			[]string{"x.db/f=1", cp + "=61", "x.db-wal=52"}},
		{"the job makes a folder, head's -wal has files named like a log of its own", spec{"x.db": f(other, 6, 61), "x.db-wal": f(other, 6, 60), "x.db-wal-wal": f(other, 6, 52), "x.db-wal-journal": f(other, 6, 53)}, wal(base, 1, 11), folder(side),
			[]string{"x.db/f=1", cp + "=61", cp + "-wal=60", "x.db-wal-wal=52", "x.db-wal-journal=53"}},
		{"head has a folder, the job's -wal has files named like a log of its own", folder(other), wal(base, 1, 11), spec{"x.db": f(side, 7, 71), "x.db-wal": f(side, 7, 70), "x.db-wal-wal": f(side, 7, 52), "x.db-wal-journal": f(side, 7, 53)},
			[]string{"x.db/f=1", cp + "=71", cp + "-wal=70", "x.db-wal-wal=52", "x.db-wal-journal=53"}},
		{"head has a folder and the older -wal, the job a database of that name", spec{"x.db": "d:" + other, "x.db/f": f(other, 1, 1), "x.db-wal": f(base, 1, 11)}, wal(base, 1, 11), spec{"x.db": f(side, 7, 71), "x.db-wal": f(side, 7, 50), "x.db-wal-wal": f(side, 7, 72)},
			[]string{"x.db/f=1", cp + "=71", "x.db-wal=50", "x.db-wal-wal=72"}},
		{"head has an older link and a database named like a -wal, the job's database is new", spec{"x.db": link(other, 6)["x.db"], "x.db-wal": f(other, 6, 52), "x.db-wal-wal": f(other, 6, 63)}, spec{}, db(side, 7, 71),
			[]string{cp + "->there", "x.db=71", "x.db-wal=52", "x.db-wal-wal=63"}},
		{"head has a folder, the job's database has a -wal and a file named like a -journal", folder(other), wal(base, 1, 11), spec{"x.db": f(side, 7, 71), "x.db-wal": f(side, 7, 70), "x.db-journal": f(side, 7, 52)},
			[]string{"x.db/f=1", cp + "=71", cp + "-wal=70", cp + "-journal=52"}},
		{"head has a folder and the older -wal, the job's database has none now", spec{"x.db": "d:" + other, "x.db/f": f(other, 1, 1), "x.db-wal": f(base, 1, 11)}, wal(base, 1, 11), db(side, 7, 71),
			[]string{"x.db/f=1", cp + "=71"}},
		{"head has a folder and the older -wal, the job removed that alone", spec{"x.db": "d:" + other, "x.db/f": f(other, 1, 1), "x.db-wal": f(base, 1, 11)}, wal(base, 1, 11), db(base, 1, 10),
			[]string{"x.db/f=1"}},
		{"head has a folder named like the -shm, the job's database and -wal are new", spec{"x.db": f(base, 1, 10), "x.db-shm": "d:" + other, "x.db-shm/f": f(other, 1, 1)}, db(base, 1, 10), db(side, 7, 71, 70),
			[]string{"x.db-shm/f=1", "x.db=71", "x.db-wal=70"}},
		{"the job makes a database of its folder", folder(base), folder(base), db(side, 7, 71, 70),
			[]string{cp + "=71", cp + "-wal=70"}},
		{"the job makes a database of its folder, beside the -wal it had", spec{"x.db": "d:" + base, "x.db/f": f(base, 1, 1), "x.db-wal": f(base, 1, 11)}, spec{"x.db": "d:" + base, "x.db/f": f(base, 1, 1), "x.db-wal": f(base, 1, 11)}, spec{"x.db": f(side, 7, 71), "x.db-wal": f(base, 1, 11)},
			[]string{"x.db-wal=11", cp + "=71", cp + "-wal=11"}},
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
				SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.MtimeNs == b.E.MtimeNs, nil },
				IsLog:     func(_ context.Context, f FileRef) (bool, error) { return f.E.Size/10 != 5, nil }}) // a file of 50 to 59 bytes is none
			if err != nil {
				t.Fatal(err)
			}
			if git && !slices.ContainsFunc(plan.Actions, func(a Action) bool { return a.Kind == ActRemove && a.Path == "x.db" }) {
				t.Error("the plan writes a file where a folder is")
			}
			onDisk(t, c.H, plan, h)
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

// onDisk runs a plan on the paths of head, as the merge runs it on its files,
// and compares with the index the plan leaves. A move takes a folder's files
// with it on the disk, and not in the index.
func onDisk(t *testing.T, head spec, plan *Plan, h *HeadView) {
	t.Helper()
	disk := map[string]bool{}
	for p := range head {
		disk[p] = p != ""
	}
	for _, a := range plan.Actions {
		for p := range disk {
			if rest, ok := strings.CutPrefix(p, a.Path); ok && a.Kind != ActPut && (rest == "" || rest[0] == '/') {
				delete(disk, p)
				if a.Kind == ActMove {
					disk[a.Dst+rest] = true
				}
			}
		}
		if a.Kind == ActPut {
			disk[a.Path] = true
		}
	}
	delete(disk, "")
	index := flatten(t, h)
	for p := range disk {
		if _, ok := index[p]; !ok {
			t.Errorf("%s is on the disk, and not in the index", p)
		}
	}
	for p := range index {
		if !disk[p] {
			t.Errorf("%s is in the index, and not on the disk", p)
		}
	}
}

// Files, folders and links with names that read as parts of each other, changed
// at random by the volume and by the job: whatever they are, no version that
// only one of the two has is lost, and the index is that of the files.
func TestDriveNamesLikePartsOfADatabaseLoseNothing(t *testing.T) {
	ctx, base, other, side := context.Background(), at(1, "base"), at(6, "other"), at(9, "side")
	for seed := range 5000 {
		r, n := rand.New(rand.NewSource(int64(seed))), 10
		H, B, M := spec{}, spec{}, spec{}
		// put has a side hold something new at p, and gives the versions in it.
		put := func(s spec, p, vid string, mtime int) (made []string) {
			n++
			switch r.Intn(6) {
			case 0, 1, 2:
				s[p] = fmt.Sprintf("f:%s@%d:%d", vid, mtime, n)
				return []string{fmt.Sprint("=", n)}
			case 3:
				s[p], s[p+"/k"] = "d:"+vid, fmt.Sprintf("f:%s@%d:%d", vid, mtime, n)
				return []string{fmt.Sprint("=", n)}
			case 4:
				s[p] = fmt.Sprintf("l:%s@%d:%d", vid, mtime, n)
				return []string{fmt.Sprint("->", n)}
			}
			return nil
		}
		var want []string
		newer := []int{5, 1 << 62}[r.Intn(2)]
		for _, p := range []string{"x", "x-wal", "x-journal", "x-wal-wal"} {
			put(B, p, base, 1)
			for _, s := range []struct {
				spec
				vid   string
				mtime int
			}{{H, other, newer}, {M, side, 7}} {
				if r.Intn(2) == 0 {
					want = append(want, put(s.spec, p, s.vid, s.mtime)...)
					continue
				}
				for _, p := range []string{p, p + "/k"} {
					if v, ok := B[p]; ok {
						s.spec[p] = v
					}
				}
			}
		}
		st := NewMemStore()
		h, b, m := NewHeadView(buildIndex(t, st, copySpec(H))), buildIndex(t, st, copySpec(B)), buildIndex(t, st, copySpec(M))
		changes, err := Diff(ctx, b, m)
		if err != nil {
			t.Fatal(err)
		}
		plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SideVid: vidOf(side), BaseVid: vidOf(base),
			IsLog: func(_ context.Context, f FileRef) (bool, error) { return f.E.Size%3 > 0, nil }})
		if err != nil {
			t.Fatal(err)
		}
		onDisk(t, H, plan, h)
		have := map[string]bool{}
		for p := range flatten(t, h) {
			e, _, _ := h.Lookup(ctx, p)
			have[fmt.Sprint("=", e.Size)], have["->"+e.Target] = true, true
		}
		for _, v := range want {
			if !have[v] {
				t.Errorf("%s is lost", v)
			}
		}
		if t.Failed() {
			t.Fatalf("seed %d\nhead %v\nbase %v\njob %v\nafter %v", seed, H, B, M, flatten(t, h))
		}
	}
}
