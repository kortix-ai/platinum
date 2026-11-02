package volimg

import (
	"context"
	"reflect"
	"testing"
)

// at is a spec vid of a commit taken at tick n (ULID time order), tag
// telling commits of the same tick apart.
func at(n byte, tag string) string { return string([]byte{0, 1, 0, 0, 0, n}) + tag }

type folderCase struct {
	name    string
	sub     string
	opts    PlanOpts
	given   spec
	H, B, M spec
	want    spec // head after the job, root excluded
	skipped []string
}

func runFolderCase(t *testing.T, c folderCase) {
	t.Helper()
	ctx := context.Background()
	st := NewMemStore()
	h := NewHeadView(buildIndex(t, st, copySpec(c.H)))
	b := buildIndex(t, st, copySpec(c.B))
	m := buildIndex(t, st, copySpec(c.M))
	changes, err := Diff(ctx, b, m)
	if err != nil {
		t.Fatal(err)
	}
	o := c.opts
	if c.given != nil {
		o.Given = buildIndex(t, st, copySpec(c.given))
	}
	plan, err := PlanJobOpts(ctx, h, b, m, changes, c.sub, o)
	if err != nil {
		t.Fatal(err)
	}
	if got := flatten(t, h); !reflect.DeepEqual(got, c.want) {
		t.Errorf("head %v, want %v", got, c.want)
	}
	if got := reports(plan.Skipped); !reflect.DeepEqual(got, c.skipped) {
		t.Errorf("skipped %v, want %v", got, c.skipped)
	}
}

// A mount sees an empty folder X and a file f and removes both, uncommitted;
// another writer removes and makes both again; the mount commits. Its
// removals are older than the new versions, so both stay: the folder by its
// version as the file is by its own (R8).
func TestMergeStaleFolderRemovalKeepsTheFolderMadeAgain(t *testing.T) {
	v1, v3, side := at(1, "base"), at(3, "remade"), at(4, "side")
	drive := PlanOpts{KeepBoth: true, SideVid: vidOf(side)}
	for _, c := range []folderCase{
		{
			name:    "git",
			H:       spec{"": "d:" + v3, "X": "d:" + v3, "f": "f:" + v3},
			B:       spec{"": "d:" + v1, "X": "d:" + v1, "f": "f:" + v1},
			M:       spec{"": "d:" + side},
			want:    spec{"X": "d:" + v3, "f": "f:" + v3},
			skipped: []string{"/X delete_lost_to_newer_remote", "/f delete_lost_to_newer_remote"},
		},
		{
			name:    "drive",
			opts:    drive,
			H:       spec{"": "d:" + v3, "X": "d:" + v3, "f": "f:" + v3},
			B:       spec{"": "d:" + v1, "X": "d:" + v1, "f": "f:" + v1},
			M:       spec{"": "d:" + side},
			want:    spec{"X": "d:" + v3, "f": "f:" + v3},
			skipped: []string{"/X delete_lost_to_newer_remote", "/f delete_lost_to_newer_remote"},
		},
		{
			name:    "sub_path",
			sub:     "s",
			H:       spec{"": "d:" + v3, "s": "d:" + v3, "s/X": "d:" + v3, "s/f": "f:" + v3},
			B:       spec{"": "d:" + v1, "X": "d:" + v1, "f": "f:" + v1},
			M:       spec{"": "d:" + side},
			want:    spec{"s": "d:" + v3, "s/X": "d:" + v3, "s/f": "f:" + v3},
			skipped: []string{"/s/X delete_lost_to_newer_remote", "/s/f delete_lost_to_newer_remote"},
		},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}

// The removals that are the writer's to make still apply.
func TestMergeFolderRemovalOfTheVersionSeen(t *testing.T) {
	v1, v2, own, side := at(1, "base"), at(2, "head"), at(3, "own"), at(5, "side")
	drive := PlanOpts{KeepBoth: true, SideVid: vidOf(side)}
	for _, c := range []folderCase{
		{
			name: "git: head still has the base's folder",
			H:    spec{"X": "d:" + v1, "Y": "d:" + v1, "Y/a": "f:" + v1},
			B:    spec{"X": "d:" + v1, "Y": "d:" + v1, "Y/a": "f:" + v1},
			M:    spec{},
			want: spec{},
		},
		{
			// Drive mode: the mount's previous commit holds the folder with
			// its own vid (its times moved; that merge kept head's version).
			name: "drive: the base's folder is the mount's own version",
			opts: drive,
			H:    spec{"X": "d:" + v1},
			B:    spec{"X": "d:" + own},
			M:    spec{},
			want: spec{},
		},
		{
			// Head's folder is newer than the mount's previous commit, but it
			// is the version the mount was given, and removed.
			name:  "drive: the version the mount was given",
			opts:  drive,
			given: spec{"X": "d:" + v2},
			H:     spec{"X": "d:" + v2},
			B:     spec{"X": "d:" + v1},
			M:     spec{},
			want:  spec{},
		},
		{
			name:    "drive: made again after the version the mount was given",
			opts:    drive,
			given:   spec{"X": "d:" + v1},
			H:       spec{"X": "d:" + at(4, "remade")},
			B:       spec{"X": "d:" + v1},
			M:       spec{},
			want:    spec{"X": "d:" + at(4, "remade")},
			skipped: []string{"/X delete_lost_to_newer_remote"},
		},
		{
			// Non-empty folders: as before, a child the writer never saw
			// keeps the folder.
			name:    "git: unseen child",
			H:       spec{"X": "d:" + v1, "X/new": "f:" + v2},
			B:       spec{"X": "d:" + v1},
			M:       spec{},
			want:    spec{"X": "d:" + v1, "X/new": "f:" + v2},
			skipped: []string{"/X dir_kept_unseen_children"},
		},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}

// Another writer removed X. A job whose base had X and that only removed a
// child of X (X, the same folder, moved only in its times) has not changed
// X: X stays removed. A folder the job changed itself, made again (a new
// inode), or wrote a child into, comes back as before.
func TestMergeFolderTimesAloneDoNotResurrect(t *testing.T) {
	v1, side := at(1, "base"), at(4, "side")
	for _, c := range []folderCase{
		{
			name: "git: times only",
			H:    spec{},
			B:    spec{"X": "d:" + v1, "X/a": "f:" + v1},
			M:    spec{"X": "d:" + side},
			want: spec{},
		},
		{
			name: "sub_path: times only",
			sub:  "s",
			H:    spec{"s": "d:" + v1},
			B:    spec{"X": "d:" + v1, "X/a": "f:" + v1},
			M:    spec{"X": "d:" + side},
			want: spec{"s": "d:" + v1},
		},
		{
			name: "git: permissions changed",
			H:    spec{},
			B:    spec{"X": "d:" + v1},
			M:    spec{"X": "d:" + side + ":700"},
			want: spec{"X": "d:" + side},
		},
		{
			// rm -rf X && mkdir X: a new folder at the path.
			name: "git: made again",
			H:    spec{},
			B:    spec{"X": "d:" + v1, "X/a": "f:" + v1},
			M:    spec{"X": "d:" + side + "#77"},
			want: spec{"X": "d:" + side},
		},
		{
			name: "git: a child written",
			H:    spec{},
			B:    spec{"X": "d:" + v1},
			M:    spec{"X": "d:" + side, "X/b": "f:" + side},
			want: spec{"X": "d:" + side, "X/b": "f:" + side},
		},
		{
			name: "drive: times only",
			opts: PlanOpts{KeepBoth: true, SideVid: vidOf(side)},
			H:    spec{},
			B:    spec{"X": "d:" + v1},
			M:    spec{"X": "d:" + side},
			want: spec{},
		},
	} {
		t.Run(c.name, func(t *testing.T) { runFolderCase(t, c) })
	}
}
