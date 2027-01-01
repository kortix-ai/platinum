package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// refineClone is the restore hook as snapshot.go runs it: the list (or a recording), then refinement.
func (f *templateHotFixture) refineClone(sandboxID string, refine int) (templateHotStep, string) {
	f.t.Helper()
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	snap := filepath.Join(jail, "snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		f.t.Fatal(err)
	}
	step := templateHotPrepare(sandboxID, f.snapDir, snap, jail)
	return templateHotRefine(sandboxID, f.snapDir, snap, jail, step, refine), jail
}

func (f *templateHotFixture) list() []uint64 {
	f.t.Helper()
	b, err := os.ReadFile(templateHotListPath(f.snapDir, f.id()))
	if err != nil {
		f.t.Fatal(err)
	}
	p, err := parseHotPages(b)
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

// With refinement on, the next restores of an image with a list replay it AND record their misses, which are
// appended to the list (head untouched, nothing twice), at most N times per image; later restores replay the
// refined list. Without it (0) nothing records once the list exists, as before.
func TestTemplateHotRefineAppendsMissesToTheList(t *testing.T) {
	f := newTemplateHotFixture(t)
	first := []uint64{0x1000, 0x2000, 0x3000}
	_, jail := f.clone("sbx_first")
	chRecords(t, jail, first, true)
	f.started[0].collect()

	// Off: a replaying restore asks for no record.
	step, jail := f.refineClone("sbx_off", 0)
	if step.Mode != "replay" || step.Refine {
		t.Fatalf("refine 0: %v, want a plain replay", step)
	}
	if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
		t.Fatal("refine 0 must not ask CH to record")
	}

	// On: the restore replays the list and records; its misses join the list's tail in touch order.
	step, jail = f.refineClone("sbx_r1", 2)
	if step.Mode != "replay" || !step.Refine || step.Pages != len(first) || !strings.Contains(step.String(), "refine") {
		t.Fatalf("refine 2: %v, want replay pages=3 refine", step)
	}
	if _, err := os.Stat(filepath.Join(jail, "snap", templateHotReplayFile)); err != nil {
		t.Fatal("a refining restore still replays the list")
	}
	if fi, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err != nil || fi.Size() != 0 {
		t.Fatalf("a refining restore asks CH to record: %v", err)
	}
	// While it records, another restore neither refines nor records.
	if step2, _ := f.refineClone("sbx_busy", 2); step2.Refine {
		t.Fatal("one recording per image at a time")
	}
	chRecords(t, jail, []uint64{0x9000, 0x2000, 0x8000}, true)
	f.started[len(f.started)-1].collect()
	want := []uint64{0x1000, 0x2000, 0x3000, 0x9000, 0x8000}
	if got := f.list(); len(got) != len(want) || got[3] != 0x9000 || got[4] != 0x8000 || got[0] != 0x1000 {
		t.Fatalf("refined list %#x, want %#x", got, want)
	}

	// A refining session that missed nothing writes an empty record: the list stays, the refinement counts.
	_, jail = f.refineClone("sbx_r2", 2)
	chRecords(t, jail, nil, false) // CH 0012 writes the header with a count of 0, then its "prefault done" line
	r2 := f.started[len(f.started)-1]
	if _, _, done := r2.poll(); done {
		t.Fatal("an empty record before the prefault is done must keep the recording waiting")
	}
	chRecords(t, jail, nil, true)
	r2.collect()
	if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
		t.Fatal("an empty refinement's record is removed once taken")
	}
	if n, _ := readAttempts(templateHotRefinesPath(f.snapDir, f.id())); n != 2 {
		t.Fatalf("refinements counted: %d, want 2", n)
	}
	if got := f.list(); len(got) != len(want) {
		t.Fatalf("an empty refinement changed the list: %#x", got)
	}

	// Spent: the third refining restore only replays, and gets the refined list.
	step, jail = f.refineClone("sbx_r3", 2)
	if step.Refine || step.Mode != "replay" || step.Pages != len(want) {
		t.Fatalf("after 2 refinements: %v, want replay pages=5 without refine", step)
	}
	if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
		t.Fatal("refinements spent: no record")
	}
}

// A refining clone torn down before its prefault is done gives its refinement back; the list is unchanged.
func TestTemplateHotRefineTornDownEarlyGivesTheRefinementBack(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_first")
	chRecords(t, jail, []uint64{0x1000}, true)
	f.started[0].collect()
	_, jail = f.refineClone("sbx_r1", 1)
	templateHotBeforeKill(jail)
	if n, _ := readAttempts(templateHotRefinesPath(f.snapDir, f.id())); n != 0 {
		t.Fatalf("refinements counted after an early teardown: %d, want 0", n)
	}
	if got := f.list(); len(got) != 1 {
		t.Fatalf("the list changed: %#x", got)
	}
	if step, _ := f.refineClone("sbx_r2", 1); !step.Refine {
		t.Fatal("the refinement given back is used by the next restore")
	}
}

func TestMergeHotMissesKeepsTheHeadAndTheCap(t *testing.T) {
	got, added := mergeHotMisses([]uint64{1 << 12, 2 << 12}, []uint64{2 << 12, 3 << 12, 4 << 12, 3 << 12}, 3)
	if added != 1 || len(got) != 3 || got[0] != 1<<12 || got[1] != 2<<12 || got[2] != 3<<12 {
		t.Fatalf("merge %#x added %d", got, added)
	}
}

// The restore hook refines right after templateHotPrepare, and a refining restore serves no holes natively.
func TestTemplateHotRefineRunsInTheRestoreHook(t *testing.T) {
	src, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	prep := strings.Index(body, "hot := templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir)")
	ref := strings.Index(body, "hot = templateHotRefine(sandboxID, snapDir, cloneSnapDir, jailDir, hot, img.hotRefine)")
	holes := strings.Index(body, `holesNativePrepare(sandboxID, jailDir, img.holesNative, hot.Mode == "record" || hot.Refine)`)
	if prep < 0 || ref < prep || holes < ref {
		t.Fatalf("restore hook order: prepare %d, refine %d, holes %d", prep, ref, holes)
	}
}

// A refining clone whose jail goes before its record is complete (a failed CH start tears the jail down without the
// kill gate) gives its refinement back; the list is unchanged.
func TestTemplateHotRefineJailGoneGivesTheRefinementBack(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_first")
	chRecords(t, jail, []uint64{0x1000}, true)
	f.started[0].collect()
	_, jail = f.refineClone("sbx_r1", 1)
	if err := os.RemoveAll(jail); err != nil {
		t.Fatal(err)
	}
	f.started[len(f.started)-1].collect()
	if n, _ := readAttempts(templateHotRefinesPath(f.snapDir, f.id())); n != 0 {
		t.Fatalf("refinements counted after the jail went: %d, want 0", n)
	}
	if got := f.list(); len(got) != 1 {
		t.Fatalf("the list changed: %#x", got)
	}
}
