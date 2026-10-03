package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A directory the guest removed since its commit stays removed when head
// changed only the directory's own entry (a merge moves a directory's times),
// unless the sync writes something inside it.
func TestVolGoneDirs(t *testing.T) {
	dir := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeDir}
		copy(e.Vid[:], vid)
		return e
	}
	file := func(vid string) *volimg.Entry {
		e := &volimg.Entry{Type: volimg.TypeFile}
		copy(e.Vid[:], vid)
		return e
	}
	writes := []volimg.Change{
		{Path: "a", B: dir("1"), M: dir("2")},        // removed here, head moved its times: stays gone
		{Path: "a/b", B: dir("1"), M: dir("2")},      // the same, one level down
		{Path: "k", B: dir("1"), M: dir("2")},        // removed here, but head has a new file in it
		{Path: "k/new.txt", M: file("3")},            // another mount's new file
		{Path: "here", B: dir("1"), M: dir("2")},     // still here: its entry is applied
		{Path: "fresh", M: dir("2")},                 // new in head: made
		{Path: "x", B: file("1"), M: dir("2")},       // a file that became a directory: made
		{Path: "w/rw2/d0", B: dir("1"), M: dir("2")}, // a writer's own rm -rf of a tree
		{Path: "w/rw2/d0/d1", B: dir("1"), M: dir("2")},
	}
	locals := map[string]volLocal{"here": {exists: true, isDir: true}, "w": {exists: true, isDir: true}, "w/rw2": {exists: true, isDir: true}}
	got := volGoneDirs(writes, locals)
	want := map[string]bool{"a": true, "a/b": true, "w/rw2/d0": true, "w/rw2/d0/d1": true}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("gone = %v, want %v", got, want)
	}
}

// A symlink the sync copied in takes head's vid at the next commit, like a
// file, while it is still the link the sync made.
func TestVolAdoptOpsTakesSymlinks(t *testing.T) {
	link := func() *volimg.Entry {
		return &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/b", Size: 3, MtimeNs: 5_000_000, Ino: 12}
	}
	head := "01J0000000000000000000000A"
	for _, c := range []struct {
		name  string
		entry *volimg.Entry
		adopt bool
	}{
		{"as the sync left it", link(), true},
		{"replaced since (another inode)", func() *volimg.Entry { e := link(); e.Ino = 13; return e }(), false},
		{"repointed since (another size)", func() *volimg.Entry { e := link(); e.Size = 4; e.Target = "a/bc"; return e }(), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ops := []volimg.EntryOp{{Path: "ln", Entry: c.entry}}
			settled := volAdoptOps(ops, []vold.AdoptEntry{{Path: "ln", Vid: head, Size: 3, MtimeMs: 5, Ino: 12}})
			if !reflect.DeepEqual(settled, []string{"ln"}) {
				t.Fatalf("settled = %v", settled)
			}
			if got := volimg.VidString(c.entry.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A directory the sync made takes head's vid at the next commit while it is
// the same inode, whatever the files written into it did to its times.
func TestVolAdoptOpsTakesDirectoriesByInode(t *testing.T) {
	head := "01J0000000000000000000000A"
	for _, c := range []struct {
		name  string
		ino   uint64
		adopt bool
	}{{"the directory the sync made", 7, true}, {"removed and made again since", 8, false}} {
		t.Run(c.name, func(t *testing.T) {
			e := &volimg.Entry{Path: "d", Type: volimg.TypeDir, MtimeNs: 99_000_000, Ino: c.ino}
			volAdoptOps([]volimg.EntryOp{{Path: "d", Entry: e}}, []vold.AdoptEntry{{Path: "d", Vid: head, Ino: 7, Dir: true}})
			if got := volimg.VidString(e.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A directory or link recorded before the sync made it (the host agent may
// die before the record with its inode) takes head's vid by type alone, so
// the mount's next commit never carries it as the mount's own.
func TestVolAdoptOpsTakesCopiesRecordedAhead(t *testing.T) {
	head := "01J0000000000000000000000A"
	pending := []vold.AdoptEntry{
		{Path: "d", Vid: head, Dir: true, Pending: true},
		{Path: "ln", Vid: head, Size: 3, Pending: true},
		{Path: "f", Vid: head, Dir: true, Pending: true},
	}
	for _, c := range []struct {
		name  string
		entry *volimg.Entry
		adopt bool
	}{
		{"a directory", &volimg.Entry{Path: "d", Type: volimg.TypeDir, Ino: 7}, true},
		{"the link it recorded", &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/b", Size: 3, Ino: 9}, true},
		{"a link repointed since", &volimg.Entry{Path: "ln", Type: volimg.TypeSymlink, Target: "a/bc", Size: 4, Ino: 9}, false},
		{"a file where it recorded a directory", &volimg.Entry{Path: "f", Type: volimg.TypeFile, Size: 1, Ino: 5}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			volAdoptOps([]volimg.EntryOp{{Path: c.entry.Path, Entry: c.entry}}, pending)
			if got := volimg.VidString(c.entry.Vid) == head; got != c.adopt {
				t.Fatalf("adopted = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A directory's metadata step never makes the directory: one the guest
// removed under the sync stays removed.
func TestVolDirMetaLeavesAMissingDirectoryAlone(t *testing.T) {
	root := t.TempDir()
	run := func(p string) {
		script := `[ -d "$3" ] && [ ! -L "$3" ] || exit 0; ` + volMetaScript(false, 0o775)
		if out, err := exec.Command("sh", "-c", script, "sh", "0:0", "775", p).CombinedOutput(); err != nil {
			t.Fatalf("%s: %v %s", p, err, out)
		}
	}
	gone := filepath.Join(root, "gone")
	run(gone)
	if _, err := os.Lstat(gone); !os.IsNotExist(err) {
		t.Fatalf("a removed directory was made again: %v", err)
	}
	here := filepath.Join(root, "here")
	if err := os.Mkdir(here, 0o755); err != nil {
		t.Fatal(err)
	}
	run(here)
	if st, _ := os.Stat(here); st.Mode().Perm() != 0o775 {
		t.Fatalf("mode = %o, want 775", st.Mode().Perm())
	}
}

// A sync's staged temp files and unreported adoptions outlive the host agent.
func TestVolSyncStateSurvivesARestart(t *testing.T) {
	defer func(d string) { dataRoot = d }(dataRoot)
	dataRoot = t.TempDir()
	const id = "vm_test_restart"
	volNoteStaged(id, []string{"/d/a/.pt-repl.sync1.tmp", "/d/b/.pt-repl.sync2.tmp"}, true)
	volNoteAdopting(id, []vold.AdoptEntry{{Path: "a/x", Vid: "01J0000000000000000000000A", Size: 1}}, true)
	// What a new process has.
	volStagedMu.Lock()
	delete(volStagedTmps, id)
	volStagedMu.Unlock()
	volAdoptingMu.Lock()
	delete(volAdopting, id)
	volAdoptingMu.Unlock()
	volLoadSyncState(id)
	volStagedMu.Lock()
	n := len(volStagedTmps[id])
	volStagedMu.Unlock()
	volAdoptingMu.Lock()
	a := len(volAdopting[id])
	volAdoptingMu.Unlock()
	if n != 2 || a != 1 {
		t.Fatalf("after a restart: %d staged, %d adopting; want 2 and 1", n, a)
	}
	volNoteStaged(id, []string{"/d/a/.pt-repl.sync1.tmp", "/d/b/.pt-repl.sync2.tmp"}, false)
	volNoteAdopting(id, nil, false)
	for _, k := range []string{"staged", "adopting"} {
		if _, err := os.Stat(volSyncStatePath(id, k)); !os.IsNotExist(err) {
			t.Fatalf("%s state left on disk once settled: %v", k, err)
		}
	}
}

// A sync holds commits only around each step, so a commit can run while a
// chunk stages and (were the hold to lapse) between a chunk's records and its
// renames. The commit that sees only the staged temp indexes none of it and
// leaves the record for the copy alone; the next commit, which sees the
// renamed copy, gives it head's vid (no echo, no guest edit). A guest edit
// in the window (which the rename's guard then leaves in place) is settled
// as the guest's own, never adopted.
func TestVolAdoptRecordOutlivesACommitBeforeTheRename(t *testing.T) {
	head := "01J0000000000000000000000A"
	rec := []vold.AdoptEntry{{Path: "d/f", Vid: head, Size: 5, MtimeMs: 1000, Ino: 42}}
	// The commit in the window: the staged temp beside the path, and another
	// path the guest changed.
	tmp := &volimg.Entry{Path: "d/.pt-repl.sync18c0001.tmp", Type: volimg.TypeFile, Size: 5, MtimeNs: 1000 * 1_000_000, Ino: 42}
	other := &volimg.Entry{Path: "g", Type: volimg.TypeFile, Size: 1, MtimeNs: 7, Ino: 3}
	ops := volDropTransient([]volimg.EntryOp{{Path: tmp.Path, Entry: tmp}, {Path: "g", Entry: other}})
	if len(ops) != 1 || ops[0].Path != "g" {
		t.Fatalf("the staged temp reached the commit's ops: %+v", ops)
	}
	if settled := volAdoptOps(ops, rec); len(settled) != 0 {
		t.Fatalf("a commit that never saw the copy settled %v", settled)
	}
	// The next commit: the renamed copy.
	copied := &volimg.Entry{Path: "d/f", Type: volimg.TypeFile, Size: 5, MtimeNs: 1000 * 1_000_000, Ino: 42}
	if settled := volAdoptOps([]volimg.EntryOp{{Path: "d/f", Entry: copied}}, rec); len(settled) != 1 || volimg.VidString(copied.Vid) != head {
		t.Fatalf("the renamed copy was not adopted: settled=%v vid=%s", settled, volimg.VidString(copied.Vid))
	}
	// A guest edit at the path in the window: settled (dropped), not adopted.
	edit := &volimg.Entry{Path: "d/f", Type: volimg.TypeFile, Size: 9, MtimeNs: 2000 * 1_000_000, Ino: 42}
	if settled := volAdoptOps([]volimg.EntryOp{{Path: "d/f", Entry: edit}}, rec); len(settled) != 1 || volimg.VidString(edit.Vid) == head {
		t.Fatalf("the guest's own edit: settled=%v vid=%s", settled, volimg.VidString(edit.Vid))
	}
}
