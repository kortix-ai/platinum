package volimg

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"testing"
)

// tree spec: path -> "f:vid" | "d:vid" | "l:vid" | "l:vid:target" (symlink,
// target "x" by default). The root "" is added as "d:root" when missing.
type spec map[string]string

func vidOf(s string) (v [16]byte) { copy(v[:], s); return }

func buildIndex(t *testing.T, st BlockStore, s spec) *Index {
	t.Helper()
	if _, ok := s[""]; !ok {
		s[""] = "d:root"
	}
	var ops []EntryOp
	ino := uint64(100)
	for p, tv := range s {
		typ, vid, _ := strings.Cut(tv, ":")
		vid, target, hasTarget := strings.Cut(vid, ":")
		if !hasTarget {
			target = "x"
		}
		e := &Entry{Path: p, Vid: vidOf(vid), Ino: ino}
		ino++
		switch typ {
		case "f":
			e.Type, e.Mode = TypeFile, 0o100644
		case "d":
			e.Type, e.Mode = TypeDir, 0o40755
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
			jobs: []job{{B: spec{"d": "d:0"}, M: spec{"d": "d:M"}}},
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
