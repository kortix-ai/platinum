package volimg

import (
	"context"
	"maps"
	"slices"
	"testing"
)

// A mount removed a database that a sync had put there, before a commit of its
// own had it: the job names what was placed. Another mount has written to the
// database since. Its rows can be in the -wal alone, so a part of it goes only
// when the mount saw all of it.
func TestDriveRemovedCopyOfADatabaseTakesNoNewerPartApart(t *testing.T) {
	cp := func(p, vid string) RemovedCopy { return RemovedCopy{Path: p, Vid: vidOf(vid)} }
	type copies = []RemovedCopy
	both := copies{cp("x.db", "D"), cp("x.db-wal", "W")}
	// The versions W, W2 and J are logs, and N is any other file.
	isLog := func(_ context.Context, f FileRef) (bool, error) {
		return f.E.Vid == vidOf("W") || f.E.Vid == vidOf("W2") || f.E.Vid == vidOf("J"), nil
	}
	for _, c := range []struct {
		name    string
		sub     string
		H, M    spec
		removed copies
		left    []string
	}{
		{"it had no -wal, and has one now", "", spec{"x.db": "f:D", "x.db-wal": "f:W"}, spec{}, copies{cp("x.db", "D")}, []string{"x.db", "x.db-wal"}},
		{"it had no -journal, and has one now", "", spec{"x.db": "f:D", "x.db-journal": "f:J"}, spec{}, copies{cp("x.db", "D")}, []string{"x.db", "x.db-journal"}},
		{"the same in the folder a mount is of", "s", spec{"s": "d:D", "s/x.db": "f:D", "s/x.db-wal": "f:W"}, spec{}, copies{cp("x.db", "D")}, []string{"s", "s/x.db", "s/x.db-wal"}},
		{"the -wal is newer", "", spec{"x.db": "f:D", "x.db-wal": "f:W2"}, spec{}, both, []string{"x.db", "x.db-wal"}},
		{"the -wal is newer, and the mount has the older one still", "", spec{"x.db": "f:D", "x.db-wal": "f:W2"}, spec{"x.db-wal": "f:W"}, copies{cp("x.db", "D")}, []string{"x.db", "x.db-wal"}},
		{"the database file is newer", "", spec{"x.db": "f:D2", "x.db-wal": "f:W"}, spec{}, both, []string{"x.db", "x.db-wal"}},

		{"a file, and a newer folder with the name of a -wal", "", spec{"x": "f:D", "x-wal": "d:W", "x-wal/k": "f:W"}, spec{}, copies{cp("x", "D")}, []string{"x-wal", "x-wal/k"}},
		{"a file, and a newer link with the name of a -journal", "", spec{"x": "f:D", "x-journal": "l:W"}, spec{}, copies{cp("x", "D")}, []string{"x-journal"}},
		{"a database with the name of a newer file's -wal", "", spec{"x": "f:N", "x-wal": "f:D", "x-wal-wal": "f:W"}, spec{}, copies{cp("x-wal", "D"), cp("x-wal-wal", "W")}, []string{"x"}},
		{"the same, its -wal first", "", spec{"x": "f:N", "x-wal": "f:D", "x-wal-wal": "f:W"}, spec{}, copies{cp("x-wal-wal", "W"), cp("x-wal", "D")}, []string{"x"}},
		{"the same, and its -wal is newer", "", spec{"x": "f:N", "x-wal": "f:D", "x-wal-wal": "f:W2"}, spec{}, copies{cp("x-wal", "D"), cp("x-wal-wal", "W")}, []string{"x", "x-wal", "x-wal-wal"}},
		{"a file, beside a newer database with the name of its -wal", "", spec{"x": "f:D", "x-wal": "f:N", "x-wal-wal": "f:N"}, spec{}, copies{cp("x", "D")}, []string{"x-wal", "x-wal-wal"}},

		{"the -wal is newer, and a folder has the name of the -wal's own", "", spec{"x": "f:D", "x-wal": "f:W2", "x-wal-wal": "d:N"}, spec{}, copies{cp("x", "D")}, []string{"x", "x-wal", "x-wal-wal"}},
		{"the -wal is newer, and other files have the names of the -wal's own", "", spec{"x": "f:D", "x-wal": "f:W2", "x-wal-journal": "f:N", "x-wal-wal": "f:N"}, spec{}, copies{cp("x", "D"), cp("x-wal", "W")}, []string{"x", "x-wal", "x-wal-journal", "x-wal-wal"}},
		{"the same, and one of those was removed", "", spec{"x": "f:D", "x-wal": "f:W2", "x-wal-journal": "f:N"}, spec{"x": "f:D", "x-wal": "f:W"}, copies{cp("x-wal-journal", "N")}, []string{"x", "x-wal"}},
		{"the database file is newer, and another file has the name of the -wal's own", "", spec{"x": "f:D2", "x-wal": "f:W", "x-wal-journal": "f:N"}, spec{}, copies{cp("x", "D"), cp("x-wal", "W")}, []string{"x", "x-wal", "x-wal-journal"}},
		{"a file, and another newer one with the name of its -wal", "", spec{"x": "f:D", "x-wal": "f:N"}, spec{}, copies{cp("x", "D")}, []string{"x-wal"}},
		{"a file with the name of a newer one's -wal", "", spec{"x": "f:D2", "x-wal": "f:N"}, spec{}, copies{cp("x-wal", "N")}, []string{"x"}},
		{"a database, beside a newer -shm", "", spec{"x": "f:D", "x-shm": "f:W"}, spec{}, copies{cp("x", "D")}, []string{"x-shm"}},
		{"a -wal, beside a folder with the name of its database and a newer -journal", "", spec{"x": "d:N", "x-wal": "f:W", "x-journal": "f:J"}, spec{}, copies{cp("x-wal", "W")}, []string{"x", "x-journal"}},
		{"a link, beside a newer -wal", "", spec{"x": "l:D", "x-wal": "f:W"}, spec{}, copies{cp("x", "D")}, []string{"x-wal"}},
		{"it is as it was placed", "", spec{"x.db": "f:D"}, spec{}, copies{cp("x.db", "D")}, nil},
		{"it is as it was placed, with its -wal", "", spec{"x.db": "f:D", "x.db-wal": "f:W"}, spec{}, both, nil},
		{"the same in the folder that a mount is of", "s", spec{"s": "d:D", "s/x.db": "f:D", "s/x.db-wal": "f:W"}, spec{}, both, []string{"s"}},
		{"only the -wal was removed", "", spec{"x.db": "f:D", "x.db-wal": "f:W"}, spec{"x.db": "f:D"}, copies{cp("x.db-wal", "W")}, []string{"x.db"}},
		{"a file with the name of a -wal", "", spec{"x.db-wal": "f:W"}, spec{}, copies{cp("x.db-wal", "W")}, nil},
		{"the same beside a folder", "", spec{"x.db": "d:D", "x.db-wal": "f:W"}, spec{}, copies{cp("x.db-wal", "W")}, []string{"x.db"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, st := context.Background(), NewMemStore()
			h, m := NewHeadView(buildIndex(t, st, c.H)), buildIndex(t, st, c.M)
			if _, err := PlanJobOpts(ctx, h, m, m, nil, c.sub, PlanOpts{SideVid: vidOf("S"), KeepBoth: true, Removed: c.removed, IsLog: isLog}); err != nil {
				t.Fatal(err)
			}
			if left := slices.Sorted(maps.Keys(flatten(t, h))); !slices.Equal(left, c.left) {
				t.Errorf("head has %v, want %v", left, c.left)
			}
		})
	}
}
