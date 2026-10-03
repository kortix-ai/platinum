package main

import (
	"os"
	"testing"
)

// A sync that yielded to a change-log batch must not record copies for the
// paths the batch wrote meanwhile: its record replaced the batch's (one per
// path), its rename was then refused, and the batch's copy, still in place,
// was committed as the mount's own write. Under a folder the writer had
// since moved away, the merge brought the whole folder back.
func TestVolFreshItemsDropsWhatTheLogWroteMeanwhile(t *testing.T) {
	g := newNSGuest(t)
	g.write("d/moved.bin", "old")
	g.write("d/same.txt", "same")
	saw := g.stat("d/moved.bin", "d/same.txt", "d/new.md", "d/born.md")
	items := []volStageItem{
		{path: "d/moved.bin", expect: saw["d/moved.bin"].raw},
		{path: "d/same.txt", expect: saw["d/same.txt"].raw},
		{path: "d/new.md", expect: "MISSING"},
		{path: "d/born.md", expect: "MISSING"},
	}
	// The log batch on the yield: an atomic replace and a new file.
	g.write("d/.tmp", "the writer's newer version")
	if err := os.Rename(g.abs("d/.tmp"), g.abs("d/moved.bin")); err != nil {
		t.Fatal(err)
	}
	g.write("d/born.md", "made by the log")

	fresh, stale := volFreshItems(items, g.stat("d/moved.bin", "d/same.txt", "d/new.md", "d/born.md"))
	if stale != 2 || len(fresh) != 2 || fresh[0].path != "d/same.txt" || fresh[1].path != "d/new.md" {
		t.Fatalf("fresh %+v stale %d, want d/same.txt and d/new.md kept, 2 dropped", fresh, stale)
	}
}
