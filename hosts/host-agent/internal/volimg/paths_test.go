package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"strings"
	"testing"
)

// Dirent names come from guest-written images: whatever bytes a name holds,
// it is one path component or it is dropped.
func TestValidName(t *testing.T) {
	cases := map[string]bool{
		"a":                       true,
		".bashrc":                 true,
		"...":                     true,
		"a b\tc":                  true,
		"\\":                      true,
		"":                        false,
		".":                       false,
		"..":                      false,
		"../43":                   false,
		"a/b":                     false,
		"/":                       false,
		"x\x00y":                  false,
		string(make([]byte, 256)): false,
	}
	for name, want := range cases {
		if got := ValidName(name); got != want {
			t.Errorf("ValidName(%q) = %v, want %v", name, got, want)
		}
	}
	for p, want := range map[string]bool{
		"":             true,
		"a/b":          true,
		"a//b":         false,
		"/a":           false,
		"a/":           false,
		"a/./b":        false,
		"u/42/../43/x": false,
		"..":           false,
	} {
		if got := ValidIndexPath(p); got != want {
			t.Errorf("ValidIndexPath(%q) = %v, want %v", p, got, want)
		}
	}
}

// A sub_path mount is an isolation boundary: a change whose path is not clean,
// or that leaves the job's subtree once prefixed, never becomes an action.
func TestPlanJobStaysInsideSubPath(t *testing.T) {
	st := NewMemStore()
	ctx := context.Background()
	h := buildIndex(t, st, spec{"u": "d:h", "u/42": "d:h", "u/43": "d:h", "u/43/.bashrc": "f:h", "top": "f:h"})
	empty := buildIndex(t, st, spec{})
	file := func(p, vid string) *Entry { return &Entry{Path: p, Type: TypeFile, Mode: 0o100644, Vid: vidOf(vid)} }
	changes := []Change{
		{Path: "../43/.bashrc", M: file("../43/.bashrc", "evil")},
		{Path: "../43", Del: true, B: file("../43", "h")},
		{Path: "..", Del: true, B: file("..", "h")},
		{Path: "a//b", M: file("a//b", "evil")},
		{Path: "./x", M: file("./x", "evil")},
		{Path: "ok", M: file("ok", "good")},
	}
	for _, sub := range []string{"u/42", ""} {
		plan, err := PlanJob(ctx, NewHeadView(h), empty, empty, changes, sub)
		if err != nil {
			t.Fatal(err)
		}
		var paths []string
		for _, a := range plan.Actions {
			paths = append(paths, a.Path)
			if !IsUnder(a.Path, sub) || !ValidIndexPath(a.Path) {
				t.Errorf("sub %q: action on %q", sub, a.Path)
			}
		}
		if want := Join(sub, "ok"); len(paths) == 0 || paths[len(paths)-1] != want {
			t.Errorf("sub %q: actions %v, want the last one on %q", sub, paths, want)
		}
	}
}

// An index never holds an entry at a path that is not clean.
func TestBuildIndexDropsUncleanPaths(t *testing.T) {
	st := NewMemStore()
	ops := []EntryOp{
		{Entry: &Entry{Path: "", Type: TypeDir}},
		{Entry: &Entry{Path: "a", Type: TypeFile}},
		{Entry: &Entry{Path: "a/../b", Type: TypeFile}},
		{Entry: &Entry{Path: "c//d", Type: TypeFile}},
	}
	x, err := WriteIndex(context.Background(), st, "org", nil, ops)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	if err := x.Walk(context.Background(), "", func(e *Entry) bool { got = append(got, e.Path); return true }); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "" || got[1] != "a" {
		t.Fatalf("index holds %q", got)
	}
}

// A malformed helper reply (the helper parses guest bytes) is an error, never
// a huge allocation or a panic.
func TestReadEntryBounds(t *testing.T) {
	e := appendEntry(nil, &Entry{Path: "a", Type: TypeFile})
	n := len(e) - 4 // the extent count is the last field
	cases := map[string][]byte{
		"empty":       nil,
		"truncated":   e[:len(e)/2],
		"huge count":  binary.LittleEndian.AppendUint32(append([]byte(nil), e[:n]...), 1<<24),
		"lying count": binary.LittleEndian.AppendUint32(append([]byte(nil), e[:n]...), 1000),
	}
	for name, b := range cases {
		r := &reader{b: b}
		readEntry(r)
		if !r.err {
			t.Errorf("%s: no error", name)
		}
	}
}

// A guest picks the shape of the tree a walk builds paths for: a deep chain
// costs the square of its depth. A path the index cannot hold is refused
// before it is built, and a walk fails once its paths outgrow the budget.
func TestPathBudget(t *testing.T) {
	b := NewPathBudget()
	dir := ""
	for i := 0; i < 100000; i++ {
		p, ok, err := b.Join(dir, "d")
		if err != nil {
			t.Fatal(err)
		}
		if !ok {
			break
		}
		dir = p
	}
	if len(dir) > MaxPathLen || len(dir) < MaxPathLen-1 || b.Skipped != 1 {
		t.Fatalf("deepest path %d bytes, skipped %d", len(dir), b.Skipped)
	}
	b = &PathBudget{limit: 1 << 20}
	var err error
	for i := 0; err == nil && i < 1<<20; i++ {
		_, _, err = b.Join(dir[:4000], "f")
	}
	if !errors.Is(err, ErrWalkTooLarge) {
		t.Fatalf("budget: %v", err)
	}
}

// The budget is what a walk holds, not its path bytes: every kept path pays
// for its entry too, so a tree of many short paths stops as early as its
// memory says. Fits only checks the length; nothing is charged until a path
// is kept.
func TestPathBudgetChargesKeptPaths(t *testing.T) {
	b := &PathBudget{limit: 3 * walkCost(len("d/f"))}
	for i := 0; i < 100; i++ {
		if !b.Fits("d", "f") {
			t.Fatal("a short path does not fit")
		}
	}
	for i := 0; i < 3; i++ {
		if p, ok, err := b.Join("d", "f"); err != nil || !ok || p != "d/f" {
			t.Fatalf("join %d: %q %v %v", i, p, ok, err)
		}
	}
	if _, _, err := b.Join("d", "f"); !errors.Is(err, ErrWalkTooLarge) {
		t.Fatalf("fourth path: %v", err)
	}
	if b.Fits(strings.Repeat("d", MaxPathLen), "f") || b.Skipped != 1 {
		t.Fatalf("an over-long path fits (skipped %d)", b.Skipped)
	}
}

// A host's budget follows its memory: an eighth of it, never under the
// floor. Five million paths of 200 bytes fit the floor; a 377 GiB host
// holds over 25 million.
func TestWalkBudgetFollowsMemory(t *testing.T) {
	t.Cleanup(func() { SetMaxWalkBytes(0) })
	if n := SetWalkMemory(0); n != MinWalkBytes || MaxWalkBytes() != MinWalkBytes {
		t.Fatalf("unknown memory: %d", n)
	}
	if n := SetWalkMemory(16 << 30); n != MinWalkBytes {
		t.Fatalf("16 GiB host: %d", n)
	}
	if n := SetWalkMemory(377 << 30); n != (377<<30)/8 || NewPathBudget().limit != n {
		t.Fatalf("377 GiB host: %d", n)
	}
	if got := MinWalkBytes / walkCost(200); got < 5_000_000 {
		t.Fatalf("the floor holds %d paths of 200 bytes", got)
	}
	if got := MaxWalkBytes() / walkCost(200); got < 25_000_000 {
		t.Fatalf("a 377 GiB host holds %d paths of 200 bytes", got)
	}
	SetMaxWalkBytes(0)
	if MaxWalkBytes() != MinWalkBytes {
		t.Fatal("reset")
	}
}
