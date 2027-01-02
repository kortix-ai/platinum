package volimg

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// tree spec: path -> "f:vid" | "f:vid:size" (1 byte by default) | "d:vid" |
// "d:vid:perm" (octal, 755 by default) |
// "l:vid" | "l:vid:target" (symlink, target "x" by default), the vid
// optionally followed by "@<mtime ns>" and then "#<inode>". An entry's
// inode is otherwise a function of its path, so the same path is the same
// object in every tree built (a folder made again needs its "#<inode>").
// The root "" is added as "d:root" when missing.
type spec map[string]string

func vidOf(s string) (v [16]byte) { copy(v[:], s); return }

func buildIndex(t *testing.T, st BlockStore, s spec) *Index {
	t.Helper()
	if _, ok := s[""]; !ok {
		s[""] = "d:root"
	}
	var ops []EntryOp
	for p, tv := range s {
		typ, vid, _ := strings.Cut(tv, ":")
		vid, target, hasTarget := strings.Cut(vid, ":")
		if !hasTarget {
			target = "x"
		}
		vid, n, hasIno := strings.Cut(vid, "#")
		h := fnv.New64a()
		h.Write([]byte(p))
		ino := h.Sum64()>>1 | 1<<40
		if hasIno {
			ino, _ = strconv.ParseUint(n, 10, 64)
		}
		vid, at, _ := strings.Cut(vid, "@")
		mtime, _ := strconv.ParseInt(at, 10, 64)
		e := &Entry{Path: p, Vid: vidOf(vid), Ino: ino, MtimeNs: mtime}
		switch typ {
		case "f":
			e.Type, e.Mode, e.Size = TypeFile, 0o100644, 1
			if hasTarget {
				e.Size, _ = strconv.ParseUint(target, 10, 64)
			}
		case "d":
			e.Type, e.Mode = TypeDir, 0o40755
			if hasTarget { // "d:vid:700": the folder's permissions
				perm, _ := strconv.ParseUint(target, 8, 32)
				e.Mode = 0o40000 | uint32(perm)
			}
		case "l":
			e.Type, e.Mode, e.Target = TypeSymlink, 0o120777, target
		}
		ops = append(ops, EntryOp{Entry: e})
	}
	x, err := WriteIndex(context.Background(), st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	return x
}

func typeLetter(t uint8) string {
	switch t {
	case TypeDir:
		return "d"
	case TypeSymlink:
		return "l"
	}
	return "f"
}

func flatten(t *testing.T, h *HeadView) spec {
	t.Helper()
	out := spec{}
	ctx := context.Background()
	var walk func(string)
	walk = func(d string) {
		kids, err := h.Children(ctx, d, "", 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, k := range kids {
			out[k.Path] = typeLetter(k.Type) + ":" + strings.TrimRight(string(k.Vid[:]), "\x00")
			if k.Type == TypeDir {
				walk(k.Path)
			}
		}
	}
	walk("")
	return out
}

func reports(rs []Report) []string {
	var out []string
	for _, r := range rs {
		out = append(out, r.Path+" "+r.Reason)
	}
	sort.Strings(out)
	return out
}

type job struct {
	B, M    spec
	SubPath string
}

func TestMergeRules(t *testing.T) {
	cases := []struct {
		name      string
		H         spec
		jobs      []job
		want      spec // final head, root excluded
		overwrote []string
		skipped   []string
	}{
		{
			name:      "LWW allen over george",
			H:         spec{"": "d:G", "shared.txt": "f:G", "george.txt": "f:G"},
			jobs:      []job{{B: spec{"": "d:0", "shared.txt": "f:0"}, M: spec{"": "d:A", "shared.txt": "f:A", "allen.txt": "f:A"}}},
			want:      spec{"shared.txt": "f:A", "george.txt": "f:G", "allen.txt": "f:A"},
			overwrote: []string{"/shared.txt newer_remote_replaced"},
		},
		{
			name:      "R1 stale edit resurrects a remote delete",
			H:         spec{},
			jobs:      []job{{B: spec{"a": "f:0"}, M: spec{"a": "f:1"}}},
			want:      spec{"a": "f:1"},
			overwrote: []string{"/a resurrected"},
		},
		{
			name: "R3 unchanged remote takes my write silently",
			H:    spec{"a": "f:0", "b": "f:H"},
			jobs: []job{{B: spec{"a": "f:0"}, M: spec{"a": "f:1"}}},
			want: spec{"a": "f:1", "b": "f:H"},
		},
		{
			name:      "R4 missing ancestor chain is recreated",
			H:         spec{},
			jobs:      []job{{B: spec{"d": "d:0", "d/x": "f:0"}, M: spec{"d": "d:0", "d/x": "f:0", "d/y": "f:1"}}},
			want:      spec{"d": "d:0", "d/y": "f:1"},
			overwrote: []string{"/d resurrected"},
		},
		{
			name:      "R5 non-dir ancestor becomes a dir",
			H:         spec{"a": "f:H"},
			jobs:      []job{{B: spec{"a": "d:0"}, M: spec{"a": "d:0", "a/n": "f:1"}}},
			want:      spec{"a": "d:0", "a/n": "f:1"},
			overwrote: []string{"/a type_change"},
		},
		{
			name:      "R6 file replaces a remote dir and its subtree",
			H:         spec{"p": "d:0", "p/k": "f:0", "p/z": "f:H"},
			jobs:      []job{{B: spec{"p": "d:0", "p/k": "f:0"}, M: spec{"p": "f:M"}}},
			want:      spec{"p": "f:M"},
			overwrote: []string{"/p type_change", "/p/z type_change"},
		},
		{
			name: "R7 delete of an unchanged file",
			H:    spec{"a": "f:0", "keep": "f:0"},
			jobs: []job{{B: spec{"a": "f:0", "keep": "f:0"}, M: spec{"keep": "f:0"}}},
			want: spec{"keep": "f:0"},
		},
		{
			name:    "R8 stale delete loses to a remote edit",
			H:       spec{"a": "f:H"},
			jobs:    []job{{B: spec{"a": "f:0"}, M: spec{}}},
			want:    spec{"a": "f:H"},
			skipped: []string{"/a delete_lost_to_newer_remote"},
		},
		{
			name:    "R8 delete of a path whose type changed",
			H:       spec{"a": "d:H"},
			jobs:    []job{{B: spec{"a": "f:0"}, M: spec{}}},
			want:    spec{"a": "d:H"},
			skipped: []string{"/a delete_lost_to_newer_remote"},
		},
		{
			name: "R9 delete of something already gone",
			H:    spec{},
			jobs: []job{{B: spec{"a": "f:0"}, M: spec{}}},
			want: spec{},
		},
		{
			name:    "R10 rm -rf keeps unseen children",
			H:       spec{"d": "d:H", "d/x": "f:0", "d/new": "f:H"},
			jobs:    []job{{B: spec{"d": "d:0", "d/x": "f:0"}, M: spec{}}},
			want:    spec{"d": "d:H", "d/new": "f:H"},
			skipped: []string{"/d dir_kept_unseen_children"},
		},
		{
			name: "R10 rm -rf of an untouched tree removes it",
			H:    spec{"d": "d:0", "d/x": "f:0", "d/e": "d:0", "d/e/y": "f:0"},
			jobs: []job{{B: spec{"d": "d:0", "d/x": "f:0", "d/e": "d:0", "d/e/y": "f:0"}, M: spec{}}},
			want: spec{},
		},
		{
			name:      "R11 remote rename vs my stale write keeps both names",
			H:         spec{"c": "f:H"},
			jobs:      []job{{B: spec{"a": "f:0"}, M: spec{"a": "f:1"}}},
			want:      spec{"a": "f:1", "c": "f:H"},
			overwrote: []string{"/a resurrected"},
		},
		{
			name:    "R11 my rename vs a remote edit keeps both",
			H:       spec{"a": "f:H"},
			jobs:    []job{{B: spec{"a": "f:0"}, M: spec{"b": "f:M"}}},
			want:    spec{"a": "f:H", "b": "f:M"},
			skipped: []string{"/a delete_lost_to_newer_remote"},
		},
		{
			name:      "R12 metadata-only change replaces the entry",
			H:         spec{"a": "f:H"},
			jobs:      []job{{B: spec{"a": "f:0"}, M: spec{"a": "f:M"}}},
			want:      spec{"a": "f:M"},
			overwrote: []string{"/a newer_remote_replaced"},
		},
		{
			name: "R12 dir metadata never touches its children",
			H:    spec{"d": "d:H", "d/x": "f:H"},
			jobs: []job{{B: spec{"d": "d:0"}, M: spec{"d": "d:M:700"}}}, // a chmod
			want: spec{"d": "d:M", "d/x": "f:H"},
		},
		{
			name: "R13 empty dir is created",
			H:    spec{"a": "f:0"},
			jobs: []job{{B: spec{"a": "f:0"}, M: spec{"a": "f:0", "e": "d:M"}}},
			want: spec{"a": "f:0", "e": "d:M"},
		},
		{
			name:      "file to dir type change, later commit wins",
			H:         spec{"x": "f:H"},
			jobs:      []job{{B: spec{"x": "f:0"}, M: spec{"x": "d:M", "x/in": "f:M"}}},
			want:      spec{"x": "d:M", "x/in": "f:M"},
			overwrote: []string{"/x type_change"},
		},
		{
			name: "batch: the later job wins over the earlier one",
			H:    spec{"x": "f:0"},
			jobs: []job{
				{B: spec{"x": "f:0"}, M: spec{"x": "f:1"}},
				{B: spec{"x": "f:0"}, M: spec{"x": "f:2"}},
			},
			want:      spec{"x": "f:2"},
			overwrote: []string{"/x newer_remote_replaced"},
		},
		{
			name: "batch: same mount's next commit compares against its own vids",
			H:    spec{"x": "f:0"},
			jobs: []job{
				{B: spec{"x": "f:0"}, M: spec{"x": "f:1"}},
				{B: spec{"x": "f:1"}, M: spec{"x": "f:1", "y": "f:2"}},
			},
			want: spec{"x": "f:1", "y": "f:2"},
		},
		{
			name: "sub_path commit stays inside its prefix",
			H:    spec{"u": "d:0", "u/f": "f:0", "other": "f:0"},
			jobs: []job{{SubPath: "u", B: spec{"f": "f:0"}, M: spec{"f": "f:1", "g": "f:1"}}},
			want: spec{"u": "d:0", "u/f": "f:1", "u/g": "f:1", "other": "f:0"},
		},
		{
			name:      "sub_path chain missing in head is created",
			H:         spec{"other": "f:0"},
			jobs:      []job{{SubPath: "a/b", B: spec{}, M: spec{"f": "f:1"}}},
			want:      spec{"a": "d:root", "a/b": "d:root", "a/b/f": "f:1", "other": "f:0"},
			overwrote: []string{"/a/b resurrected"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, tc.H))
			var over, skip []Report
			for _, j := range tc.jobs {
				b := buildIndex(t, st, j.B)
				m := buildIndex(t, st, j.M)
				changes, err := Diff(ctx, b, m)
				if err != nil {
					t.Fatal(err)
				}
				plan, err := PlanJob(ctx, h, b, m, changes, j.SubPath)
				if err != nil {
					t.Fatal(err)
				}
				over = append(over, plan.Overwritten...)
				skip = append(skip, plan.Skipped...)
			}
			got := flatten(t, h)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("final tree\n got %v\nwant %v", got, tc.want)
			}
			if g, w := reports(over), tc.overwrote; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("overwritten got %v want %v", g, w)
			}
			if g, w := reports(skip), tc.skipped; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("skipped got %v want %v", g, w)
			}
		})
	}
}

// Drive mode (and the SQLite unit in both modes). Conflict copies are
// compared by the name they are copies of: "x (conflict …).txt" reads as
// "x (conflict).txt". A job's vid is its Side; Same is what SameSQLite says.
func TestDriveMergeRules(t *testing.T) {
	type djob struct {
		B, M  spec
		Side  string
		Same  bool
		Given spec // the head the job's mount last synced to
		// HeadSame is what SameSQLiteHead says: head's database holds the
		// base's committed content.
		HeadSame bool
		Commit   bool // what SQLiteCommit says
	}
	cases := []struct {
		name      string
		git       bool
		H         spec
		jobs      []djob
		want      spec
		overwrote []string
		skipped   []string
	}{
		{
			name:      "a newer write keeps the path; head's older one goes aside",
			H:         spec{"x.txt": "f:H@10"},
			jobs:      []djob{{B: spec{"x.txt": "f:0"}, M: spec{"x.txt": "f:S@20"}, Side: "S"}},
			want:      spec{"x.txt": "f:S", "x (conflict).txt": "f:H"},
			overwrote: []string{"/x (conflict).txt conflict_copy"},
		},
		{
			name:      "an older write merged later is the conflict copy",
			H:         spec{"x.txt": "f:H@30"},
			jobs:      []djob{{B: spec{"x.txt": "f:0"}, M: spec{"x.txt": "f:S@20"}, Side: "S"}},
			want:      spec{"x.txt": "f:H", "x (conflict).txt": "f:S"},
			overwrote: []string{"/x (conflict).txt conflict_copy"},
		},
		{
			name: "four writers: the newest keeps the path whatever the merge order",
			H:    spec{"x": "f:0"},
			jobs: []djob{
				{B: spec{"x": "f:0"}, M: spec{"x": "f:A@20"}, Side: "A"},
				{B: spec{"x": "f:0"}, M: spec{"x": "f:B@40"}, Side: "B"},
				{B: spec{"x": "f:0"}, M: spec{"x": "f:C@30"}, Side: "C"},
				{B: spec{"x": "f:0"}, M: spec{"x": "f:D@10"}, Side: "D"},
			},
			want:      spec{"x": "f:B", "x (conflict)": "f:A|f:C|f:D"},
			overwrote: []string{"/x (conflict) conflict_copy", "/x (conflict) conflict_copy", "/x (conflict) conflict_copy"},
		},
		{
			name: "a path with copies already keeps an older version as one more",
			H: spec{"x.log": "f:H@30", "x (conflict 2026-09-30 0800).log": "f:1", "x (conflict 2026-09-30 0801).log": "f:2",
				"x (conflict 2026-09-30 0802 2).log": "f:3", "x (conflict 2026-09-30 0802).log-other": "f:4"},
			jobs:      []djob{{B: spec{"x.log": "f:0"}, M: spec{"x.log": "f:S@20"}, Side: "S"}},
			want:      spec{"x.log": "f:H", "x (conflict).log": "f:1|f:2|f:3|f:S", "x (conflict).log-other": "f:4"},
			overwrote: []string{"/x (conflict).log conflict_copy"},
		},
		{
			name: "a path with copies already keeps head's older version as one more",
			H: spec{"x.log": "f:H@10", "x (conflict 2026-09-30 0800).log": "f:1", "x (conflict 2026-09-30 0801).log": "f:2",
				"x (conflict 2026-09-30 0802).log": "f:3"},
			jobs:      []djob{{B: spec{"x.log": "f:0"}, M: spec{"x.log": "f:S@20"}, Side: "S"}},
			want:      spec{"x.log": "f:S", "x (conflict).log": "f:1|f:2|f:3|f:H"},
			overwrote: []string{"/x (conflict).log conflict_copy"},
		},
		{
			name:      "a conflict on a conflict copy is named after the original",
			H:         spec{"x (conflict 2026-09-30 0817).txt": "f:H@10"},
			jobs:      []djob{{B: spec{"x (conflict 2026-09-30 0817).txt": "f:0"}, M: spec{"x (conflict 2026-09-30 0817).txt": "f:S@20"}, Side: "S"}},
			want:      spec{"x (conflict).txt": "f:H|f:S"},
			overwrote: []string{"/x (conflict).txt conflict_copy"},
		},
		{
			name: "sqlite: the newer writer's database moves whole; head's goes aside whole",
			H:    spec{"exp.db": "f:H@10", "exp.db-wal": "f:H@10", "exp.db-shm": "f:H@10"},
			jobs: []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:0", "exp.db-wal": "f:S@20", "exp.db-shm": "f:S@20"}, Side: "S"}},
			want: spec{"exp.db": "f:0", "exp.db-wal": "f:S", "exp.db-shm": "f:S",
				"exp (conflict).db": "f:H", "exp (conflict).db-wal": "f:H"},
			overwrote: []string{"/exp (conflict).db conflict_copy"},
		},
		{
			name: "sqlite: an older writer's database is the conflict copy, whole and without -shm",
			H:    spec{"exp.db": "f:H@30", "exp.db-wal": "f:H@30", "exp.db-shm": "f:H@30"},
			jobs: []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:0", "exp.db-wal": "f:S@20", "exp.db-shm": "f:S@20"}, Side: "S"}},
			want: spec{"exp.db": "f:H", "exp.db-wal": "f:H", "exp.db-shm": "f:H",
				"exp (conflict).db": "f:0", "exp (conflict).db-wal": "f:S"},
			overwrote: []string{"/exp (conflict).db conflict_copy"},
		},
		{
			name: "sqlite: a reader that only opened the database changes nothing (-shm)",
			H:    spec{"exp.db": "f:H", "exp.db-wal": "f:H", "exp.db-shm": "f:H"},
			jobs: []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:0", "exp.db-wal": "f:0", "exp.db-shm": "f:S@99"}, Side: "S"}},
			want: spec{"exp.db": "f:H", "exp.db-wal": "f:H", "exp.db-shm": "f:H"},
		},
		{
			name: "sqlite: the empty -wal a reader's connection creates is no write",
			H:    spec{"exp.db": "f:H@10", "exp.db-wal": "f:H@10"},
			jobs: []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:0", "exp.db-wal": "f:S@99:0", "exp.db-shm": "f:S@99"}, Side: "S"}},
			want: spec{"exp.db": "f:H", "exp.db-wal": "f:H"},
		},
		{
			name: "sqlite: a reader's checkpoint on close is no write, however new",
			H:    spec{"exp.db": "f:H@10", "exp.db-wal": "f:H@10"},
			jobs: []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:S@99"}, Side: "S", Same: true}},
			want: spec{"exp.db": "f:H", "exp.db-wal": "f:H"},
		},
		{
			name:      "sqlite: a writer's checkpoint on close is its newer version",
			H:         spec{"exp.db": "f:H@10", "exp.db-wal": "f:H@10"},
			jobs:      []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:S@99"}, Side: "S"}},
			want:      spec{"exp.db": "f:S", "exp (conflict).db": "f:H", "exp (conflict).db-wal": "f:H"},
			overwrote: []string{"/exp (conflict).db conflict_copy"},
		},
		{
			name: "sqlite: copies of head's versions and a dropped -wal are no write",
			H:    spec{"exp.db": "f:H2", "exp.db-wal": "f:H2"},
			jobs: []djob{{B: spec{"exp.db": "f:H1", "exp.db-wal": "f:H1"}, M: spec{"exp.db": "f:H1"}, Side: "S"}},
			want: spec{"exp.db": "f:H2", "exp.db-wal": "f:H2"},
		},
		{
			name: "sqlite: with head unchanged the job's version lands whole",
			H:    spec{"d": "d:0", "d/exp.db": "f:0", "d/exp.db-wal": "f:0", "d/exp.db-shm": "f:0"},
			jobs: []djob{{B: spec{"d": "d:0", "d/exp.db": "f:0", "d/exp.db-wal": "f:0", "d/exp.db-shm": "f:0"}, M: spec{"d": "d:0", "d/exp.db": "f:S"}, Side: "S"}},
			want: spec{"d": "d:0", "d/exp.db": "f:S"},
		},
		{
			name:      "sqlite: a job's db write never pairs with head's newer wal",
			H:         spec{"exp.db": "f:0", "exp.db-wal": "f:H@30"},
			jobs:      []djob{{B: spec{"exp.db": "f:0"}, M: spec{"exp.db": "f:S@20"}, Side: "S"}},
			want:      spec{"exp.db": "f:0", "exp.db-wal": "f:H", "exp (conflict).db": "f:S"},
			overwrote: []string{"/exp (conflict).db conflict_copy"},
		},
		{
			// The writer's previous commit caught a transaction in flight
			// (the database with its hot journal); that job made no
			// transaction, so head never took the journal.
			name: "sqlite: head lacking only the base's hot journal is no remote change",
			H:    spec{"rb.db": "f:P@10"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:J@15"}, M: spec{"rb.db": "f:S@20"}, Side: "S", HeadSame: true}},
			want: spec{"rb.db": "f:S"},
		},
		{
			name:      "sqlite: head lacking the base's journal with another writer's rows is a remote change",
			H:         spec{"rb.db": "f:H@30"},
			jobs:      []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:J@15"}, M: spec{"rb.db": "f:S@20"}, Side: "S"}},
			want:      spec{"rb.db": "f:H", "rb (conflict).db": "f:S"},
			overwrote: []string{"/rb (conflict).db conflict_copy"},
		},
		{
			// What is shown is not asked a second time (Same).
			name: "sqlite: a commit that only removed the journal is a write",
			H:    spec{"rb.db": "f:P@10"},
			jobs: []djob{{B: spec{"rb.db": "f:T@15", "rb.db-journal": "f:T@15"}, M: spec{"rb.db": "f:T@15"}, Side: "S", Commit: true, Same: true, HeadSame: true}},
			want: spec{"rb.db": "f:T"},
		},
		{
			name: "sqlite: a commit that only emptied the journal is a write",
			H:    spec{"rb.db": "f:P@10"},
			jobs: []djob{{B: spec{"rb.db": "f:T@15", "rb.db-journal": "f:T@15"}, M: spec{"rb.db": "f:T@15", "rb.db-journal": "f:S@16:0"}, Side: "S", Commit: true, HeadSame: true}},
			want: spec{"rb.db": "f:T", "rb.db-journal": "f:S"},
		},
		{
			name: "sqlite: a journal's removal that is not shown to be a commit is no write",
			H:    spec{"rb.db": "f:H@20"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15"}, M: spec{"rb.db": "f:P"}, Side: "S"}},
			want: spec{"rb.db": "f:H"},
		},
		{
			name: "sqlite: a journal that goes together with the rows in a -wal is no commit",
			H:    spec{"exp.db": "f:P", "exp.db-wal": "f:P", "exp.db-journal": "f:P"},
			jobs: []djob{{B: spec{"exp.db": "f:P", "exp.db-wal": "f:P", "exp.db-journal": "f:P"}, M: spec{"exp.db": "f:P"}, Side: "S", Commit: true}},
			want: spec{"exp.db": "f:P", "exp.db-wal": "f:P", "exp.db-journal": "f:P"},
		},
		{
			name: "sqlite: a journal that goes from beside the rows in a -wal is no commit",
			H:    spec{"exp.db": "f:H@20"},
			jobs: []djob{{B: spec{"exp.db": "f:P", "exp.db-journal": "f:P"}, M: spec{"exp.db": "f:P", "exp.db-wal": "f:G@16"}, Side: "S", Commit: true}},
			want: spec{"exp.db": "f:H"},
		},
		{
			name: "sqlite: a sync's copy without the journal is no write",
			H:    spec{"rb.db": "f:H@20"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15"}, M: spec{"rb.db": "f:G@16"}, Side: "S", Commit: true}},
			want: spec{"rb.db": "f:H"},
		},
		{
			name: "sqlite: the removal of an empty journal is no write",
			H:    spec{"rb.db": "f:H@10"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15:0"}, M: spec{"rb.db": "f:P"}, Side: "S", Commit: true}},
			want: spec{"rb.db": "f:H"},
		},
		{
			name: "sqlite: a database deleted during a transaction is gone",
			H:    spec{"rb.db": "f:P"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15"}, M: spec{}, Side: "S", Commit: true, HeadSame: true}},
			want: spec{},
		},
		{
			name: "sqlite: a transaction that goes on is no commit",
			H:    spec{"rb.db": "f:H@10"},
			jobs: []djob{{B: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15"}, M: spec{"rb.db": "f:P", "rb.db-journal": "f:P@15", "rb.db-wal": "f:S@20:0"}, Side: "S", Commit: true}},
			want: spec{"rb.db": "f:H"},
		},
		{
			name: "sqlite: a journal that is left without its database is no commit",
			H:    spec{"rb.db": "f:H@10"},
			jobs: []djob{{B: spec{"rb.db-journal": "f:P@15"}, M: spec{"rb.db-wal": "f:S@20:0"}, Side: "S", Commit: true}},
			want: spec{"rb.db": "f:H"},
		},
		{
			name:    "sqlite: deleting a database head changed loses",
			H:       spec{"exp.db": "f:H", "exp.db-wal": "f:H"},
			jobs:    []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{}, Side: "S"}},
			want:    spec{"exp.db": "f:H", "exp.db-wal": "f:H"},
			skipped: []string{"/exp.db delete_lost_to_newer_remote"},
		},
		{
			name: "sqlite: rm -rf of its directory removes it all",
			H:    spec{"d": "d:0", "d/exp.db": "f:0", "d/exp.db-wal": "f:0", "d/exp.db-shm": "f:H"},
			jobs: []djob{{B: spec{"d": "d:0", "d/exp.db": "f:0", "d/exp.db-wal": "f:0", "d/exp.db-shm": "f:0"}, M: spec{}, Side: "S"}},
			want: spec{},
		},
		{
			name:      "sqlite, git mode: the later commit's database replaces head's whole",
			git:       true,
			H:         spec{"exp.db": "f:H@30", "exp.db-wal": "f:H@30"},
			jobs:      []djob{{B: spec{"exp.db": "f:0", "exp.db-wal": "f:0"}, M: spec{"exp.db": "f:S@20"}}},
			want:      spec{"exp.db": "f:S"},
			overwrote: []string{"/exp.db newer_remote_replaced"},
		},
		{
			name:      "a lone sidecar-like name is a plain file",
			H:         spec{"notes-journal": "f:H@30"},
			jobs:      []djob{{B: spec{"notes-journal": "f:0"}, M: spec{"notes-journal": "f:S@20"}, Side: "S"}},
			want:      spec{"notes-journal": "f:H", "notes-journal (conflict)": "f:S"},
			overwrote: []string{"/notes-journal (conflict) conflict_copy"},
		},
		{
			name: "a directory whose times alone moved does not bring back one head removed",
			H:    spec{},
			jobs: []djob{{B: spec{"d": "d:0", "d/x": "f:0", "d/y": "f:0"}, M: spec{"d": "d:S@50", "d/y": "f:0"}, Side: "S"}},
			want: spec{},
		},
		{
			name: "the sync's copy of a directory does not bring back one head removed",
			H:    spec{},
			jobs: []djob{{B: spec{}, M: spec{"d": "d:G", "d/e": "d:G"}, Side: "S", Given: spec{"d": "d:G", "d/e": "d:G"}}},
			want: spec{},
		},
		{
			name: "a write inside the sync's copy of a removed directory brings the directory back",
			H:    spec{},
			jobs: []djob{{B: spec{}, M: spec{"d": "d:G", "d/new": "f:S"}, Side: "S", Given: spec{"d": "d:G"}}},
			want: spec{"d": "d:G", "d/new": "f:S"},
		},
		{
			name: "a directory the sync made (adopted: head's vid) does not bring back one head removed",
			H:    spec{},
			jobs: []djob{{B: spec{}, M: spec{"d": "d:H", "d/e": "d:H"}, Side: "S", Given: spec{}}},
			want: spec{},
		},
		{
			name: "a directory the mount made itself lands, empty",
			H:    spec{},
			jobs: []djob{{B: spec{}, M: spec{"mine": "d:S"}, Side: "S"}},
			want: spec{"mine": "d:S"},
		},
		{
			name: "the sync's copy of a link does not undo head's newer link",
			H:    spec{"ln": "l:H@90:new"},
			jobs: []djob{{B: spec{}, M: spec{"ln": "l:S@80:old"}, Side: "S", Given: spec{"ln": "l:G:old"}}},
			want: spec{"ln": "l:H"},
		},
		{
			name: "the sync's copy of a link does not bring back one head removed",
			H:    spec{},
			jobs: []djob{{B: spec{}, M: spec{"ln": "l:S:old"}, Side: "S", Given: spec{"ln": "l:G:old"}}},
			want: spec{},
		},
		{
			name:      "a link the mount repointed itself is its change",
			H:         spec{"ln": "l:H@10:new"},
			jobs:      []djob{{B: spec{}, M: spec{"ln": "l:S@80:mine"}, Side: "S", Given: spec{"ln": "l:G:old"}}},
			want:      spec{"ln": "l:S", "ln (conflict)": "l:H"},
			overwrote: []string{"/ln (conflict) conflict_copy"},
		},
	}
	label := regexp.MustCompile(` \(conflict [^()]*\)`)
	norm := func(s spec) spec {
		out := spec{}
		for p, v := range s {
			if strings.Count(p, "(conflict") > 1 {
				t.Fatalf("nested conflict name %q", p)
			}
			n := label.ReplaceAllString(p, " (conflict)")
			if o, ok := out[n]; ok {
				vs := append(strings.Split(o, "|"), v)
				sort.Strings(vs)
				v = strings.Join(vs, "|")
			}
			out[n] = v
		}
		return out
	}
	normReports := func(rs []Report) []string {
		out := reports(rs)
		for i := range out {
			out[i] = label.ReplaceAllString(out[i], " (conflict)")
		}
		sort.Strings(out)
		return out
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, tc.H))
			var over, skip []Report
			for _, j := range tc.jobs {
				b := buildIndex(t, st, j.B)
				m := buildIndex(t, st, j.M)
				changes, err := Diff(ctx, b, m)
				if err != nil {
					t.Fatal(err)
				}
				o := PlanOpts{KeepBoth: !tc.git, SameSQLite: func(context.Context, SQLiteEntries, SQLiteEntries) (bool, error) { return j.Same, nil },
					SameSQLiteHead: func(context.Context, SQLiteEntries, SQLiteEntries) (bool, error) { return j.HeadSame, nil },
					SQLiteCommit:   func(context.Context, SQLiteEntries, SQLiteEntries) (bool, error) { return j.Commit, nil }}
				if j.Side != "" {
					o.SideVid = vidOf(j.Side)
				}
				if j.Given != nil {
					o.Given = buildIndex(t, st, j.Given)
				}
				plan, err := PlanJobOpts(ctx, h, b, m, changes, "", o)
				if err != nil {
					t.Fatal(err)
				}
				over = append(over, plan.Overwritten...)
				skip = append(skip, plan.Skipped...)
			}
			delete(tc.want, "")
			if got, want := norm(flatten(t, h)), norm(tc.want); !reflect.DeepEqual(got, want) {
				t.Fatalf("final tree\n got %v\nwant %v", got, want)
			}
			if g, w := normReports(over), tc.overwrote; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("overwritten got %v want %v", g, w)
			}
			if g, w := normReports(skip), tc.skipped; fmt.Sprint(g) != fmt.Sprint(w) {
				t.Fatalf("skipped got %v want %v", g, w)
			}
		})
	}
}

// A journal's removal that cannot be judged is taken where the volume still has
// what the job started from, and left out where it has not, or where that is not
// to be read. A read that fails fails the job.
func TestMergeOfAJournalsRemovalThatCannotBeJudged(t *testing.T) {
	outage := errors.New("connection reset")
	for _, c := range []struct {
		name string
		same bool
		err  error
		want spec
	}{
		{"the same content", true, nil, spec{"x.db": "f:S"}},
		{"another writer's", false, nil, spec{"x.db": "f:H"}},
		{"a file that is not read", false, ErrUnsupportedExt4, spec{"x.db": "f:H"}},
		{"an outage", false, outage, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			h := NewHeadView(buildIndex(t, st, spec{"x.db": "f:H"}))
			b, m := buildIndex(t, st, spec{"x.db": "f:S", "x.db-journal": "f:S"}), buildIndex(t, st, spec{"x.db": "f:S"})
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			_, err = PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{KeepBoth: true, SideVid: vidOf("S"),
				SameSQLiteHead: func(context.Context, SQLiteEntries, SQLiteEntries) (bool, error) { return c.same, c.err },
				SQLiteCommit:   func(context.Context, SQLiteEntries, SQLiteEntries) (bool, error) { return false, ErrSQLiteUnknown }})
			if c.want == nil {
				if !errors.Is(err, outage) {
					t.Fatalf("PlanJobOpts = %v, want %v", err, outage)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got := flatten(t, h)
			if delete(got, ""); !reflect.DeepEqual(got, c.want) {
				t.Errorf("head has %v, want %v", got, c.want)
			}
		})
	}
}

// A write's time is its mtime, held inside the window its commits vouch
// for: never after the side commit was taken, never before its base.
func TestWriteTimeIsClampedToTheCommitWindow(t *testing.T) {
	vid := func(ms int64) (v [16]byte) {
		v[0], v[1], v[2], v[3], v[4], v[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
		return v
	}
	const sec = int64(1e9)
	side := vid(1_790_000_000_000) // taken at 1790000000 s
	for _, tc := range []struct {
		name      string
		mtime, lo int64
		want      int64
	}{
		{"inside the window", 1_789_999_990 * sec, 1_789_999_980 * sec, 1_789_999_990 * sec},
		{"a guest clock ahead is held at the commit", 1_790_000_500 * sec, 0, 1_790_000_000*sec + 999_999},
		{"touch -d into the past is held at the base", 1_000_000_000 * sec, 1_789_999_980 * sec, 1_789_999_980 * sec},
	} {
		if got := writeTime(&Entry{MtimeNs: tc.mtime, Vid: side}, tc.lo); got != tc.want {
			t.Errorf("%s: writeTime = %d, want %d", tc.name, got, tc.want)
		}
	}
}

// Drive mode: a mount's copy of head's symlink (the sync writes links without
// adopting them) is the same link, not a conflict. Kept as a conflict copy,
// each copy synced back and conflicted again: one link became thousands.
func TestDriveMergeSymlinkCopyIsNotAConflict(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name string
		mine string
		want int // entries in the final tree, root excluded
	}{
		{"same target", "l:S:/etc/hostname", 1},
		{"other target", "l:S:/etc/passwd", 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, spec{"link": "l:H:/etc/hostname"}))
			b := buildIndex(t, st, spec{})
			m := buildIndex(t, st, spec{"link": tc.mine})
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf("S"), KeepBoth: true}); err != nil {
				t.Fatal(err)
			}
			if got := flatten(t, h); len(got) != tc.want {
				t.Fatalf("final tree %v, want %d entries", got, tc.want)
			}
		})
	}
}

// Drive mode: deleting a link this mount only ever had as a copy of head's
// (so its base carries this mount's vid, head carries the writer's) removes
// head's link; compared by vid it was kept as a newer remote change.
func TestMergeDeletesACopiedSymlink(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	h := NewHeadView(buildIndex(t, st, spec{"link": "l:H:/etc/hostname", "f": "f:H"}))
	b := buildIndex(t, st, spec{"link": "l:S:/etc/hostname", "f": "f:H"})
	m := buildIndex(t, st, spec{"f": "f:H"})
	changes, err := Diff(ctx, b, m)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf("S"), KeepBoth: true}); err != nil {
		t.Fatal(err)
	}
	if got := flatten(t, h); len(got) != 1 {
		t.Fatalf("final tree %v, want only f", got)
	}
}

// Drive mode: a link deleted and made again with the same target is a new
// version. A mount whose sync applied head's removal of the old one (its
// base still had it, at the old vid) must not remove the new one: compared
// by target alone, that delete took the writer's newer link off every mount.
// A copy indexed with the mount's own (later) vid is still removed.
func TestDriveMergeKeepsALinkMadeAgainAfterTheDelete(t *testing.T) {
	ctx := context.Background()
	ulid := func(ms int64) string {
		var v [16]byte
		v[0], v[1], v[2], v[3], v[4], v[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
		return string(v[:6])
	}
	const t0 = int64(1_791_058_577_000)
	old, made, mine := ulid(t0), ulid(t0+25_000), ulid(t0+40_000)
	for _, tc := range []struct {
		name, head, base string
		kept             bool
	}{
		{"made again after the version deleted", "l:" + made + ":d/f.md", "l:" + old + ":d/f.md", true},
		{"a copy of head's link at this mount's vid", "l:" + old + ":d/f.md", "l:" + mine + ":d/f.md", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, spec{"ln": tc.head, "f": "f:H"}))
			b := buildIndex(t, st, spec{"ln": tc.base, "f": "f:H"})
			m := buildIndex(t, st, spec{"f": "f:H"})
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf(mine), KeepBoth: true}); err != nil {
				t.Fatal(err)
			}
			if _, ok := flatten(t, h)["ln"]; ok != tc.kept {
				t.Fatalf("final tree %v: link kept=%v, want %v", flatten(t, h), ok, tc.kept)
			}
		})
	}
}

// The index must survive many small rewrites without losing or duplicating
// rows, and Diff must see exactly the changed paths.
func TestIndexRewriteAndDiff(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	var ops []EntryOp
	for i := 0; i < 20000; i++ {
		p := fmt.Sprintf("d%02d/f%05d", i%37, i)
		ops = append(ops, EntryOp{Entry: &Entry{Path: p, Type: TypeFile, Ino: uint64(i + 12), Vid: vidOf("a")}})
	}
	for i := 0; i < 37; i++ {
		ops = append(ops, EntryOp{Entry: &Entry{Path: fmt.Sprintf("d%02d", i), Type: TypeDir, Ino: uint64(30000 + i)}})
	}
	ops = append(ops, EntryOp{Entry: &Entry{Path: "", Type: TypeDir, Ino: 2}})
	base, err := WriteIndex(ctx, st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	if base.Root.EntryCount != 20038 || len(base.Root.Pages) < 2 {
		t.Fatalf("count=%d pages=%d", base.Root.EntryCount, len(base.Root.Pages))
	}
	next, err := WriteIndex(ctx, st, "org", base, []EntryOp{
		{Del: true, Path: "d03/f00003"},
		{Entry: &Entry{Path: "d05/f00005", Type: TypeFile, Ino: 17, Vid: vidOf("b")}},
		{Entry: &Entry{Path: "d05/new", Type: TypeFile, Ino: 99999, Vid: vidOf("b")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if next.Root.EntryCount != 20038 {
		t.Fatalf("count after rewrite = %d", next.Root.EntryCount)
	}
	changes, err := Diff(ctx, base, next)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, c := range changes {
		got = append(got, fmt.Sprintf("%s del=%v", c.Path, c.Del))
	}
	want := []string{"d03/f00003 del=true", "d05/f00005 del=false", "d05/new del=false"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("diff %v", got)
	}
	kids, err := next.Children(ctx, "", "", 0)
	if err != nil || len(kids) != 37 {
		t.Fatalf("root children %d %v", len(kids), err)
	}
	kids, err = next.Children(ctx, "d05", "", 0)
	if err != nil || len(kids) != 20000/37+1+1 {
		t.Fatalf("d05 children %d %v", len(kids), err)
	}
	rows, err := next.ByIno(ctx, 99999)
	if err != nil || len(rows) != 1 || rows[0].Path != "d05/new" {
		t.Fatalf("byino %v %v", rows, err)
	}
	if rows, _ := next.ByIno(ctx, 15); len(rows) != 0 {
		t.Fatalf("deleted row still indexed: %v", rows)
	}
}

// Drive mode: head's version moves aside to a free name, never onto itself
// or onto a copy that already exists. A conflict on a copy whose own name is
// the first free one ("x (conflict T 2)") planned a rename onto itself, and a
// version already kept as a copy planned a rename onto that copy: both failed
// in pt-volfs (the name exists) and wedged every later merge of the volume.
func TestDriveKeepAsideNeverMovesOntoAnExistingName(t *testing.T) {
	tag := conflictTag(vidOf("H"))
	copy1, copy2 := "x (conflict "+tag+").md", "x (conflict "+tag+" 2).md"
	for _, tc := range []struct {
		name  string
		H     spec
		write string // the path the job writes
		want  map[string]int
	}{
		{"a copy taking the name its own copy would get",
			spec{copy1: "f:Q@5", copy2: "f:H@10"}, copy2, map[string]int{"S": 1, "H": 1, "Q": 1}},
		{"head's version is already kept as a copy",
			spec{"x.md": "f:H@10", copy1: "f:H@10"}, "x.md", map[string]int{"S": 1, "H": 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, tc.H))
			b := buildIndex(t, st, spec{tc.write: "f:0"})
			m := buildIndex(t, st, spec{tc.write: "f:S@20"})
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf("S"), KeepBoth: true,
				SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.Vid == b.E.Vid, nil }})
			if err != nil {
				t.Fatal(err)
			}
			for _, a := range plan.Actions {
				if a.Kind != ActMove {
					continue
				}
				if _, taken := tc.H[a.Dst]; taken || a.Dst == a.Path {
					t.Fatalf("plan moves %q onto existing %q", a.Path, a.Dst)
				}
			}
			got := map[string]int{}
			for p, v := range flatten(t, h) {
				got[strings.TrimPrefix(v, "f:")]++
				if v == "f:S" && p != tc.write {
					t.Fatalf("the newer write is at %q, want %q", p, tc.write)
				}
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("versions kept %v, want %v (tree %v)", got, tc.want, flatten(t, h))
			}
		})
	}
}

// Drive mode: a version with the bytes of the one kept at the path, or of a
// copy already kept, gets no conflict copy (a race of writers saving the
// same content made copies identical to the file beside them).
func TestDriveSameBytesMakeNoConflictCopy(t *testing.T) {
	content := map[string]string{"H": "one", "S": "one", "Q": "two", "T": "two", "U": "three"}
	same := func(_ context.Context, a, b FileRef) (bool, error) {
		return content[strings.TrimRight(string(a.E.Vid[:]), "\x00")] == content[strings.TrimRight(string(b.E.Vid[:]), "\x00")], nil
	}
	cp := "x (conflict " + conflictTag(vidOf("Q")) + ").md"
	for _, tc := range []struct {
		name string
		H    spec
		M    string
		want map[string]int // versions in the final tree
		at   string         // the version at x.md
	}{
		{"newer, same bytes as head's", spec{"x.md": "f:H@10"}, "f:S@20", map[string]int{"S": 1}, "S"},
		{"older, same bytes as head's", spec{"x.md": "f:H@30"}, "f:S@20", map[string]int{"H": 1}, "H"},
		{"older, same bytes as a copy", spec{"x.md": "f:U@30", cp: "f:Q@1"}, "f:T@20", map[string]int{"U": 1, "Q": 1}, "U"},
		{"newer, head's already a copy", spec{"x.md": "f:T@10", cp: "f:Q@1"}, "f:U@20", map[string]int{"U": 1, "Q": 1}, "U"},
		{"different bytes still conflict", spec{"x.md": "f:Q@10"}, "f:U@20", map[string]int{"U": 1, "Q": 1}, "U"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, tc.H))
			b := buildIndex(t, st, spec{"x.md": "f:0"})
			m := buildIndex(t, st, spec{"x.md": tc.M})
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf(tc.M[2:3]), KeepBoth: true, SameBytes: same}); err != nil {
				t.Fatal(err)
			}
			tree := flatten(t, h)
			got := map[string]int{}
			for _, v := range tree {
				got[strings.TrimPrefix(v, "f:")]++
			}
			if !reflect.DeepEqual(got, tc.want) || tree["x.md"] != "f:"+tc.at {
				t.Fatalf("tree %v, want versions %v with %s at x.md", tree, tc.want, tc.at)
			}
		})
	}
}

// Drive mode: a copy the mount placed and removed before any of its commits
// indexed it never shows in the job's diff (base and side both lack it).
// The job names it, and the merge removes it only where head still holds
// exactly that version: a path head has since moved on keeps head's.
func TestDriveMergeRemovesNamedCopies(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	h := NewHeadView(buildIndex(t, st, spec{"d": "d:H", "d/copied": "f:V", "moved-on": "f:W", "kept": "f:V", "dir": "d:V"}))
	b := buildIndex(t, st, spec{})
	m := buildIndex(t, st, spec{})
	changes, err := Diff(ctx, b, m)
	if err != nil || len(changes) != 0 {
		t.Fatalf("diff %v %v, want none", changes, err)
	}
	plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf("S"), KeepBoth: true, Removed: []RemovedCopy{
		{Path: "d/copied", Vid: vidOf("V")}, // head holds exactly V: removed
		{Path: "moved-on", Vid: vidOf("V")}, // head holds W now: kept
		{Path: "absent", Vid: vidOf("V")},   // already gone
		{Path: "dir", Vid: vidOf("V")},      // a directory is never removed this way
		{Path: "../escape", Vid: vidOf("V")},
	}})
	if err != nil {
		t.Fatal(err)
	}
	want := spec{"d": "d:H", "moved-on": "f:W", "kept": "f:V", "dir": "d:V"}
	if got := flatten(t, h); !reflect.DeepEqual(got, want) {
		t.Fatalf("final tree %v, want %v", got, want)
	}
	if len(plan.Actions) != 1 || plan.Actions[0].Kind != ActRemove || plan.Actions[0].Path != "d/copied" {
		t.Fatalf("actions %+v, want one remove of d/copied", plan.Actions)
	}
}
