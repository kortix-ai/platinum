package main

import (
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
