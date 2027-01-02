package volimg

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
)

// One commit gives everything it writes one vid, and a commit that only adds
// to a database's -wal leaves the database's own vid as it was. So a file with
// the vid of a version is not that version: a conflict copy that took it for
// one was not written, or wrote over another. Here files of one size and mtime
// have the same bytes. Each version is at head once after the merge, and still
// once when the job is merged again.
func TestConflictCopyNeverTakesTheNameOfAnotherVersion(t *testing.T) {
	const (
		tag             = " (conflict 1970-02-19 1702)" // the minute of every vid here
		tag2            = " (conflict 1970-02-19 1702 2)"
		cp, cp2, cp3    = "X" + tag, "X" + tag2, "X (conflict 1970-02-19 1702 3)"
		dbc, dbc2, dbc3 = "x" + tag, "x" + tag2, "x (conflict 1970-02-19 1702 3)"
	)
	base, other, side := at(1, "base"), at(6, "other"), at(9, "side")
	f := func(vid string, mtime, size int) string { return fmt.Sprintf("f:%s@%d:%d", vid, mtime, size) }
	newer := 1 << 62 // than every write of the job's
	long, wide := strings.Repeat("n", 240), strings.Repeat("é", 120)
	for _, c := range []struct {
		name    string
		sub     string
		H, B, M spec
		removed string // the copy of other's that the mount removed before a commit had it
		want    []string
	}{
		{
			name: "a commit writes a file that is a folder at head, and the file its copy would be named as",
			H:    spec{"X.txt": "d:" + other, "X.txt/f": f(other, 1, 1)},
			B:    spec{},
			M:    spec{"X.txt": f(side, 7, 70), cp + ".txt": f(side, 7, 71)},
			want: []string{"X.txt/f=1", cp2 + ".txt=70", cp + ".txt=71"},
		},
		{
			name: "the same in the folder a mount is of",
			sub:  "s",
			H:    spec{"s": "d:" + base, "s/X": "d:" + other, "s/X/f": f(other, 1, 1)},
			B:    spec{},
			M:    spec{"X": f(side, 7, 70), cp: f(side, 7, 71)},
			want: []string{"s/X/f=1", "s/" + cp + "=71", "s/" + cp2 + "=70"},
		},
		{
			name: "a commit changes a file and a copy of it, and head's file is newer",
			H:    spec{"X.txt": f(other, newer, 60), cp + ".txt": f(base, 1, 11)},
			B:    spec{"X.txt": f(base, 1, 10), cp + ".txt": f(base, 1, 11)},
			M:    spec{"X.txt": f(side, 7, 70), cp + ".txt": f(side, 7, 71)},
			want: []string{"X.txt=60", cp2 + ".txt=70", cp + ".txt=71"},
		},
		{
			name: "two commits each change a file and a copy of it",
			H:    spec{"X.txt": f(other, newer, 60), cp + ".txt": f(other, newer, 61)},
			B:    spec{"X.txt": f(base, 1, 10), cp + ".txt": f(base, 1, 11)},
			M:    spec{"X.txt": f(side, 7, 70), cp + ".txt": f(side, 7, 71)},
			want: []string{"X.txt=60", cp2 + ".txt=71", cp3 + ".txt=70", cp + ".txt=61"},
		},
		{
			name: "the same, the later one newer",
			H:    spec{"X.txt": f(other, 6, 60), cp + ".txt": f(other, 6, 61)},
			B:    spec{"X.txt": f(base, 1, 10), cp + ".txt": f(base, 1, 11)},
			M:    spec{"X.txt": f(side, 7, 70), cp + ".txt": f(side, 7, 71)},
			want: []string{"X.txt=70", cp2 + ".txt=61", cp3 + ".txt=60", cp + ".txt=71"},
		},
		{
			name: "two files whose names are one when cut to the length of a copy's",
			H:    spec{long + "1": f(other, newer, 60), long + "2": f(other, newer, 61)},
			B:    spec{long + "1": f(base, 1, 10), long + "2": f(base, 1, 11)},
			M:    spec{long + "1": f(side, 7, 70), long + "2": f(side, 7, 71)},
			want: []string{long + "1=60", long + "2=61", long[:255-len(tag)] + tag + "=70", long[:255-len(tag2)] + tag2 + "=71"},
		},
		{
			name: "a commit wrote two files of one size, and a later one changes the first",
			H:    spec{"X": f(other, 6, 60), cp: f(other, 5, 60)},
			B:    spec{"X": f(base, 1, 10)},
			M:    spec{"X": f(side, 7, 70)},
			want: []string{"X=70", cp + "=60", cp2 + "=60"},
		},
		{
			name: "head's version is in a copy already, which the commit changes too",
			H:    spec{"X": f(other, 6, 60), cp: f(other, 6, 60)},
			B:    spec{"X": f(base, 1, 10), cp: f(other, 6, 60)},
			M:    spec{"X": f(side, 7, 70), cp: f(side, 7, 71)},
			want: []string{"X=70", cp + "=71", cp2 + "=60"},
		},
		{
			name: "a commit made two links at once, and a later one changes the first",
			H:    spec{"X": "l:" + other + "@6:ab", cp: "l:" + other + "@6:cd"},
			B:    spec{"X": "l:" + base + "@1:zz"},
			M:    spec{"X": "l:" + side + "@7:ef"},
			want: []string{"X->ef", cp + "->cd", cp2 + "->ab"},
		},
		{
			name: "three commits only add to a database's -wal",
			H: spec{"x.db": f(base, 1, 10), "x.db-wal": f(at(7, "w2"), newer, 60),
				dbc + ".db": f(base, 1, 10), dbc + ".db-wal": f(other, 6, 61)},
			B: spec{"x.db": f(base, 1, 10), "x.db-wal": f(base, 1, 11)},
			M: spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 70)},
			want: []string{"x.db=10", "x.db-wal=60", dbc + ".db=10", dbc + ".db-wal=61",
				dbc2 + ".db=10", dbc2 + ".db-wal=70"},
		},
		{
			name: "the same, the third the newest",
			H: spec{"x.db": f(base, 1, 10), "x.db-wal": f(at(7, "w2"), 6, 60),
				dbc + ".db": f(base, 1, 10), dbc + ".db-wal": f(other, 6, 61)},
			B: spec{"x.db": f(base, 1, 10), "x.db-wal": f(base, 1, 11)},
			M: spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 70)},
			want: []string{"x.db=10", "x.db-wal=70", dbc + ".db=10", dbc + ".db-wal=61",
				dbc2 + ".db=10", dbc2 + ".db-wal=60"},
		},
		{
			name: "a commit adds to the -wal of a database and of its copy, and head's are newer",
			H: spec{"x.db": f(base, 1, 10), "x.db-wal": f(other, newer, 60),
				dbc + ".db": f(base, 1, 10), dbc + ".db-wal": f(other, newer, 61)},
			B: spec{"x.db": f(base, 1, 10), "x.db-wal": f(base, 1, 11), dbc + ".db": f(base, 1, 10), dbc + ".db-wal": f(base, 1, 12)},
			M: spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 70), dbc + ".db": f(base, 1, 10), dbc + ".db-wal": f(side, 7, 71)},
			want: []string{"x.db=10", "x.db-wal=60", dbc + ".db=10", dbc + ".db-wal=61",
				dbc2 + ".db=10", dbc2 + ".db-wal=71", dbc3 + ".db=10", dbc3 + ".db-wal=70"},
		},
		{
			name: "the -wal and the -journal of two versions do not get into one copy",
			H: spec{"x.db": f(base, 1, 10), "x.db-wal": f(at(7, "w2"), newer, 60),
				dbc + ".db": f(base, 1, 10), dbc + ".db-journal": f(other, 6, 61)},
			B: spec{"x.db": f(base, 1, 10)},
			M: spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 70)},
			want: []string{"x.db=10", "x.db-wal=60", dbc + ".db=10", dbc + ".db-journal=61",
				dbc2 + ".db=10", dbc2 + ".db-wal=70"},
		},
		{
			name: "a database is not put beside a -wal that is not its own",
			H:    spec{"x.db": f(other, newer, 60), dbc + ".db-wal": f(base, 1, 12)},
			B:    spec{"x.db": f(base, 1, 10), dbc + ".db-wal": f(base, 1, 12)},
			M:    spec{"x.db": f(side, 7, 70), dbc + ".db-wal": f(base, 1, 12)},
			want: []string{"x.db=60", dbc + ".db-wal=12", dbc2 + ".db=70"},
		},
		{
			name: "a -wal alone is not put beside a database that is not its own",
			H:    spec{"x.db-wal": f(other, 6, 60), dbc + ".db": f(base, 1, 12)},
			B:    spec{dbc + ".db": f(base, 1, 12)},
			M:    spec{"x.db-wal": f(side, 7, 70), dbc + ".db": f(base, 1, 12)},
			want: []string{"x.db-wal=70", dbc + ".db=12", dbc2 + ".db-wal=60"},
		},
		{
			name: "a database alone has the bytes of a copy that has a -wal",
			H:    spec{"x.db": f(other, 6, 60), dbc + ".db": f(other, 6, 60), dbc + ".db-wal": f(base, 1, 12)},
			B:    spec{"x.db": f(base, 1, 10)},
			M:    spec{"x.db": f(side, 7, 70)},
			want: []string{"x.db=70", dbc + ".db=60", dbc + ".db-wal=12", dbc2 + ".db=60"},
		},
		{
			name: "a commit writes a database and removes the copy that has head's version",
			H:    spec{"X": f(base, 1, 10), "X-wal": f(other, 6, 60), cp: f(base, 1, 10), cp + "-wal": f(other, 6, 60)},
			B:    spec{"X": f(base, 1, 10), "X-wal": f(base, 1, 11), cp: f(base, 1, 10), cp + "-wal": f(other, 6, 60)},
			M:    spec{"X": f(base, 1, 10), "X-wal": f(side, 7, 70)},
			want: []string{"X=10", "X-wal=70", cp2 + "=10", cp2 + "-wal=60"},
		},
		{
			name:    "the same for a file, and no commit has had the copy",
			H:       spec{"X": f(other, 6, 60), cp: f(other, 6, 60)},
			B:       spec{"X": f(base, 1, 10)},
			M:       spec{"X": f(side, 7, 70)},
			removed: cp,
			want:    []string{"X=70", cp2 + "=60"},
		},
		{
			name: "two databases whose names are one when cut to the length of a copy's",
			H:    spec{long + "1.db": f(other, newer, 60), long + "2.db": f(other, newer, 61)},
			B:    spec{long + "1.db": f(base, 1, 10), long + "2.db": f(base, 1, 11)},
			M:    spec{long + "1.db": f(side, 7, 70), long + "1.db-wal": f(side, 7, 80), long + "2.db": f(side, 7, 71), long + "2.db-wal": f(side, 7, 81)},
			want: []string{long + "1.db=60", long + "2.db=61",
				long[:244-len(tag)] + tag + ".db=70", long[:244-len(tag)] + tag + ".db-wal=80",
				long[:244-len(tag2)] + tag2 + ".db=71", long[:244-len(tag2)] + tag2 + ".db-wal=81"},
		},
		{
			name: "a name of two-byte characters that is cut to the length of a copy's",
			H:    spec{"x" + wide: f(other, newer, 60), wide + ".db": f(other, newer, 61)},
			B:    spec{"x" + wide: f(base, 1, 10), wide + ".db": f(base, 1, 11)},
			M:    spec{"x" + wide: f(side, 7, 70), wide + ".db": f(side, 7, 71), wide + ".db-wal": f(side, 7, 81)},
			want: []string{"x" + wide + "=60", wide + ".db=61", "x" + wide[:226] + tag + "=70",
				wide[:216] + tag + ".db=71", wide[:216] + tag + ".db-wal=81"},
		},
		{
			name: "a commit writes into a folder that is a file at head, with the name of a copy",
			H:    spec{cp: f(other, 6, 60)},
			B:    spec{cp: "d:" + base},
			M:    spec{cp: "d:" + base, cp + "/f": f(side, 7, 71)},
			want: []string{cp + "/f=71", cp2 + "=60"},
		},
		{
			name: "the mount has the copy of its version too",
			H:    spec{"X": f(other, newer, 60), cp: f(side, 7, 70)},
			B:    spec{"X": f(base, 1, 10)},
			M:    spec{"X": f(side, 7, 70), cp: f(side, 7, 70)},
			want: []string{"X=60", cp + "=70"},
		},
		{
			name: "the mount has an older version of the copy that has head's",
			H:    spec{"X": f(other, 6, 60), cp: f(other, 6, 60)},
			B:    spec{"X": f(base, 1, 10), cp: f(base, 1, 12)},
			M:    spec{"X": f(side, 7, 70), cp: f(base, 1, 12)},
			want: []string{"X=70", cp + "=60"},
		},
		{
			name: "the copy of another file has the same bytes",
			H:    spec{"X": f(other, 6, 60), cp + ".log": f(other, 6, 60)},
			B:    spec{"X": f(base, 1, 10)},
			M:    spec{"X": f(side, 7, 70)},
			want: []string{"X=70", cp + ".log=60", cp + "=60"},
		},
		{
			name: "the first copy is gone, and the second is of this version",
			H:    spec{"X": f(other, newer, 60), cp2: f(side, 7, 70)},
			B:    spec{"X": f(base, 1, 10)},
			M:    spec{"X": f(side, 7, 70)},
			want: []string{"X=60", cp2 + "=70"},
		},
		{
			name: "the same for a database",
			H:    spec{"x.db": f(base, 1, 10), "x.db-wal": f(other, newer, 60), dbc2 + ".db": f(base, 1, 10), dbc2 + ".db-wal": f(side, 7, 70)},
			B:    spec{"x.db": f(base, 1, 10), "x.db-wal": f(base, 1, 11)},
			M:    spec{"x.db": f(base, 1, 10), "x.db-wal": f(side, 7, 70)},
			want: []string{"x.db=10", "x.db-wal=60", dbc2 + ".db=10", dbc2 + ".db-wal=70"},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st, head := context.Background(), NewMemStore(), copySpec(c.H)
			for _, run := range []string{"merged", "merged again"} {
				h, b, m := NewHeadView(buildIndex(t, st, head)), buildIndex(t, st, copySpec(c.B)), buildIndex(t, st, copySpec(c.M))
				changes, err := Diff(ctx, b, m)
				if err != nil {
					t.Fatal(err)
				}
				o := PlanOpts{KeepBoth: true, SideVid: vidOf(side), BaseVid: vidOf(base),
					SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.MtimeNs == b.E.MtimeNs, nil }}
				if c.removed != "" {
					o.Removed = []RemovedCopy{{Path: c.removed, Vid: vidOf(other)}}
				}
				if _, err := PlanJobOpts(ctx, h, b, m, changes, c.sub, o); err != nil {
					t.Fatal(err)
				}
				var got []string
				next := spec{}
				for p, v := range flatten(t, h) {
					e, _, err := h.Lookup(ctx, p)
					if err != nil {
						t.Fatal(err)
					}
					switch next[p] = v; e.Type {
					case TypeFile:
						next[p] = fmt.Sprintf("%s@%d:%d", v, e.MtimeNs, e.Size)
						got = append(got, fmt.Sprintf("%s=%d", p, e.Size))
					case TypeSymlink:
						next[p] = fmt.Sprintf("%s@%d:%s", v, e.MtimeNs, e.Target)
						got = append(got, p+"->"+e.Target)
					}
				}
				if slices.Sort(got); !slices.Equal(got, slices.Sorted(slices.Values(c.want))) {
					t.Errorf("%s: head has\n\t%s\nwant\n\t%s", run, strings.Join(got, "\n\t"), strings.Join(slices.Sorted(slices.Values(c.want)), "\n\t"))
				}
				head = next
			}
		})
	}
}

// Head's version has the same bytes as a conflict copy, so the merge makes no
// second one. But the commit that is merged removes that copy, or changes it,
// or one merged with it has: then the version would be nowhere.
func TestMergeKeepsAVersionWhoseCopyGoesWithTheSameCommit(t *testing.T) {
	ctx, st := context.Background(), NewMemStore()
	const cp = "X (conflict 2026-12-28 0901)"
	base, other, side := at(1, "base"), at(6, "other"), at(9, "side")
	kept := "f:" + base + "@1:60"
	for name, change := range map[string]string{"stays": kept, "is removed": "", "is changed": "f:" + side + "@7:71", "was changed": kept} {
		t.Run("the copy "+name, func(t *testing.T) {
			h := NewHeadView(buildIndex(t, st, spec{"X": "f:" + other + "@6:60", cp: kept}))
			if name == "was changed" {
				h.put(&Entry{Path: cp, Type: TypeFile, Vid: vidOf(other), Size: 72})
			}
			b := buildIndex(t, st, spec{"X": "f:" + base + "@1:10", cp: kept})
			M := spec{"X": "f:" + side + "@7:70", cp: change}
			if change == "" {
				delete(M, cp)
			}
			m := buildIndex(t, st, M)
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SideVid: vidOf(side), BaseVid: vidOf(base),
				SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.Size == b.E.Size, nil }})
			if err != nil {
				t.Fatal(err)
			}
			if made := len(plan.Overwritten) > 0; made != (name != "stays") {
				t.Errorf("reported %q", reports(plan.Overwritten))
			}
			kids, err := h.Children(ctx, "", "", 0)
			if err != nil {
				t.Fatal(err)
			}
			n := 0
			for _, k := range kids {
				if k.Size == 60 {
					n++
				}
			}
			if n != 1 {
				t.Errorf("head's version is there %d times: %q", n, flatten(t, h))
			}
		})
	}
}
