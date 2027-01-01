package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// templateHotFixture is one template capture on a fake data root, with the
// collector run by hand (no goroutine) and a CH that can record.
type templateHotFixture struct {
	t       *testing.T
	snapDir string
	started []*templateHotRecording
}

func newTemplateHotFixture(t *testing.T) *templateHotFixture {
	t.Helper()
	prevRoot, prevStart, prevCH, prevPoll, prevRes := dataRoot, templateHotStartCollector, chHasTemplateHotRecord, templateHotPoll, templateHotResidency
	dataRoot = t.TempDir()
	f := &templateHotFixture{t: t, snapDir: filepath.Join(dataRoot, "snapshot-templates", "browser-headless-v7")}
	templateHotStartCollector = func(r *templateHotRecording) { f.started = append(f.started, r) }
	chHasTemplateHotRecord = func() bool { return true }
	templateHotPoll = time.Millisecond
	templateHotResidency = func(string) float64 { return 1 }
	t.Cleanup(func() {
		dataRoot, templateHotStartCollector, chHasTemplateHotRecord, templateHotPoll, templateHotResidency = prevRoot, prevStart, prevCH, prevPoll, prevRes
		resetTemplateHotInFlight()
	})
	f.bake("2026-12-03T10:00:00Z")
	return f
}

// resetTemplateHotInFlight forgets every running recording, as an agent restart does.
func resetTemplateHotInFlight() {
	templateHotInFlight.Lock()
	templateHotInFlight.m = map[string]bool{}
	templateHotInFlight.byJail = map[string]*templateHotRecording{}
	templateHotInFlight.Unlock()
}

// bake writes a template capture the way snapshotTemplate does: the dir is
// removed and made again, CH's files, meta.json last.
func (f *templateHotFixture) bake(builtAt string) {
	f.t.Helper()
	if err := os.RemoveAll(f.snapDir); err != nil {
		f.t.Fatal(err)
	}
	if err := os.MkdirAll(f.snapDir, 0o755); err != nil {
		f.t.Fatal(err)
	}
	for name, body := range map[string]string{
		"config.json":   "{}",
		"state.json":    `{"snapshots":{}}`,
		"memory-ranges": strings.Repeat("\x00", 64<<10),
		"meta.json":     `{"name":"browser-headless-v7","builtAt":"` + builtAt + `"}`,
	} {
		if err := os.WriteFile(filepath.Join(f.snapDir, name), []byte(body), 0o644); err != nil {
			f.t.Fatal(err)
		}
	}
}

// clone makes a clone's jail and snap dir and runs the restore's hook.
func (f *templateHotFixture) clone(sandboxID string) (templateHotStep, string) {
	f.t.Helper()
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	snap := filepath.Join(jail, "snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		f.t.Fatal(err)
	}
	return templateHotPrepare(sandboxID, f.snapDir, snap, jail), jail
}

// chRecords plays CH patch 0012 for a clone: the record filled with pages,
// then the "prefault done" line when the session got that far.
func chRecords(t *testing.T, jail string, pages []uint64, prefaultDone bool) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(jail, "snap", templateHotRecordFile), encodeHotPages(pages), 0o644); err != nil {
		t.Fatal(err)
	}
	log := "UFFD restore: demand-paged restore enabled\n"
	if prefaultDone {
		log += "UFFD handler: recorded 3 wake-up pages for the host\nUFFD handler: prefault done in 1.2s — prefaulted=1 served=3 skipped=0 total=4\n"
	}
	if err := os.WriteFile(filepath.Join(jail, "ch.log"), []byte(log), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (f *templateHotFixture) id() string {
	f.t.Helper()
	id, err := templateHotIdentity(f.snapDir)
	if err != nil {
		f.t.Fatal(err)
	}
	return id
}

// The first restore of an image asks CH to record; the collector keeps the
// list under the image's identity; every later restore hands CH that list as
// memory-hot, in the order the first restore touched the pages.
func TestTemplateHotRecordsOnceThenEveryRestoreReplaysInFirstTouchOrder(t *testing.T) {
	f := newTemplateHotFixture(t)
	step, jailA := f.clone("sbx_first")
	if step.Mode != "record" {
		t.Fatalf("first restore of an image: %v, want record", step)
	}
	if fi, err := os.Stat(filepath.Join(jailA, "snap", templateHotRecordFile)); err != nil || fi.Size() != 0 {
		t.Fatalf("the record request must be an empty file in the clone's snap dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(jailA, "snap", templateHotReplayFile)); err == nil {
		t.Fatal("a recording restore has no list to replay")
	}

	// A second restore while the first records neither records nor replays.
	step, jailB := f.clone("sbx_concurrent")
	if step.Mode != "" || step.Why != "recording" {
		t.Fatalf("restore during a recording: %v, want none(recording)", step)
	}
	if _, err := os.Stat(filepath.Join(jailB, "snap", templateHotRecordFile)); err == nil {
		t.Fatal("only one restore of an image records at a time")
	}

	firstTouch := []uint64{0x7f000, 0x1000, 0x3_0000_0000, 0x2000}
	chRecords(t, jailA, firstTouch, true)
	if len(f.started) != 1 {
		t.Fatalf("collectors started: %d, want 1", len(f.started))
	}
	f.started[0].collect()

	list, err := os.ReadFile(templateHotListPath(f.snapDir, f.id()))
	if err != nil {
		t.Fatalf("the list was not kept beside the template: %v", err)
	}
	if !bytes.Equal(list, encodeHotPages(firstTouch)) {
		t.Fatal("the kept list must be the record, byte for byte")
	}
	if _, err := os.Stat(filepath.Join(jailA, "snap", templateHotRecordFile)); err == nil {
		t.Fatal("the record is removed once kept")
	}

	for _, sbx := range []string{"sbx_second", "sbx_third"} {
		step, jail := f.clone(sbx)
		if step.Mode != "replay" || step.Pages != len(firstTouch) {
			t.Fatalf("%s: %v, want replay pages=%d", sbx, step, len(firstTouch))
		}
		got, err := os.ReadFile(filepath.Join(jail, "snap", templateHotReplayFile))
		if err != nil {
			t.Fatalf("%s: no memory-hot beside the clone's memory-ranges: %v", sbx, err)
		}
		pages, err := parseHotPages(got)
		if err != nil {
			t.Fatal(err)
		}
		for i := range firstTouch {
			if pages[i] != firstTouch[i] {
				t.Fatalf("%s: replay order %#x, want first-touch order %#x", sbx, pages, firstTouch)
			}
		}
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
			t.Fatalf("%s: a restore with a list must not record again", sbx)
		}
	}
	if len(f.started) != 1 {
		t.Fatalf("one recording per image per host, got %d", len(f.started))
	}
}

// A re-bake gives the template another identity: the old list is never handed
// to a clone of the new image, the new image records its own, and the old list
// is removed once the new one is kept.
func TestTemplateHotRebakeInvalidatesTheList(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_a")
	chRecords(t, jail, []uint64{0x1000, 0x2000}, true)
	f.started[0].collect()
	oldID := f.id()
	oldList, err := os.ReadFile(templateHotListPath(f.snapDir, oldID))
	if err != nil {
		t.Fatal(err)
	}

	// The control plane re-bakes (#3963 keepPageCache). snapshotTemplate empties
	// the dir, so plant the old list in the new one too, as if it survived,
	// dated before the new image's meta.json as a leftover would be.
	f.bake("2026-12-03T11:00:00Z")
	if err := os.WriteFile(templateHotListPath(f.snapDir, oldID), oldList, 0o644); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(templateHotListPath(f.snapDir, oldID), past, past); err != nil {
		t.Fatal(err)
	}
	newID := f.id()
	if newID == oldID {
		t.Fatal("a re-bake must change the image's identity")
	}
	step, jail := f.clone("sbx_b")
	if step.Mode != "record" {
		t.Fatalf("first restore after a re-bake: %v, want record", step)
	}
	if _, err := os.Stat(filepath.Join(jail, "snap", templateHotReplayFile)); err == nil {
		t.Fatal("a clone of the new image was handed the old image's list")
	}
	chRecords(t, jail, []uint64{0x9000}, true)
	f.started[1].collect()
	if _, err := os.Stat(templateHotListPath(f.snapDir, newID)); err != nil {
		t.Fatalf("the new image's list was not kept: %v", err)
	}
	if _, err := os.Stat(templateHotListPath(f.snapDir, oldID)); err == nil {
		t.Fatal("the old image's list must be removed once the new one is kept")
	}
}

// A rewrite of memory-ranges or state.json in place, without a new meta.json,
// is another image too.
func TestTemplateHotIdentityFollowsTheMemoryImage(t *testing.T) {
	f := newTemplateHotFixture(t)
	a := f.id()
	if b := f.id(); b != a {
		t.Fatal("the identity of an unchanged image must be stable")
	}
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(filepath.Join(f.snapDir, "memory-ranges"), later, later); err != nil {
		t.Fatal(err)
	}
	if f.id() == a {
		t.Fatal("a rewritten memory-ranges must change the identity")
	}
	b := f.id()
	if err := os.WriteFile(filepath.Join(f.snapDir, "state.json"), []byte(`{"snapshots":{"x":{}}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if f.id() == b {
		t.Fatal("a rewritten state.json must change the identity")
	}
}

// A list recorded from one image that lands after the template was re-baked is
// not kept: it describes another image.
func TestTemplateHotRecordFinishedAfterARebakeIsDiscarded(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_a")
	recID := f.started[0].id
	chRecords(t, jail, []uint64{0x1000}, true)
	f.bake("2026-12-03T12:00:00Z")
	f.started[0].collect()
	if _, err := os.Stat(templateHotListPath(f.snapDir, recID)); err == nil {
		t.Fatal("a list from the old image was kept in the re-baked template")
	}
	if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err == nil {
		t.Fatal("a list from the old image was kept under the new image's name")
	}
}

// What bounds a recording: a session cut short before its prefault, a clone
// whose jail goes, a malformed record, the attempt budget, the page cap.
func TestTemplateHotRecordingBounds(t *testing.T) {
	t.Run("a session that ended before its prefault is not kept", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		_, jail := f.clone("sbx_cut")
		chRecords(t, jail, []uint64{0x1000, 0x2000}, false)
		f.started[0].deadline = time.Now().Add(20 * time.Millisecond)
		f.started[0].collect()
		if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err == nil {
			t.Fatal("a partial list was kept")
		}
	})
	t.Run("a clone whose jail goes ends the recording", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		_, jail := f.clone("sbx_gone")
		if err := os.RemoveAll(jail); err != nil {
			t.Fatal(err)
		}
		f.started[0].deadline = time.Now().Add(time.Hour)
		done := make(chan struct{})
		go func() { f.started[0].collect(); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("the collector kept waiting for a clone that is gone")
		}
		templateHotInFlight.Lock()
		inFlight := len(templateHotInFlight.m)
		templateHotInFlight.Unlock()
		if inFlight != 0 {
			t.Fatal("a finished recording must release its image")
		}
	})
	t.Run("a malformed record is not kept", func(t *testing.T) {
		for name, data := range map[string][]byte{
			"bad magic":       append([]byte("NOTHOT01"), encodeHotPages([]uint64{0x1000})[8:]...),
			"unaligned page":  encodeHotPages([]uint64{0x1001}),
			"zero pages":      encodeHotPages(nil),
			"over CH's cap":   encodeHotPages(make([]uint64, templateHotMaxListPages+1)),
			"longer than its": append(encodeHotPages([]uint64{0x1000}), 0, 0, 0, 0, 0, 0, 0, 0),
		} {
			if _, err := parseHotPages(data); err == nil {
				t.Errorf("%s: accepted", name)
			}
		}
		if _, err := parseHotPages(encodeHotPages([]uint64{0x1000, 0x2000})[:20]); err != errHotIncomplete {
			t.Errorf("a record still being written must read as incomplete, got %v", err)
		}
	})
	t.Run("at most two attempts per image per host", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		for i, sbx := range []string{"sbx_1", "sbx_2"} {
			step, _ := f.clone(sbx)
			if step.Mode != "record" {
				t.Fatalf("attempt %d: %v", i+1, step)
			}
			f.started[i].deadline = time.Now() // CH never writes: the attempt fails
			f.started[i].collect()
		}
		// An agent restart forgets the in-memory state, not the count on disk.
		resetTemplateHotInFlight()
		step, jail := f.clone("sbx_3")
		if step.Mode != "" || step.Why != "attempts spent" {
			t.Fatalf("third restore: %v, want none(attempts spent)", step)
		}
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
			t.Fatal("no record request once the attempts are spent")
		}
	})
	t.Run("PT_TEMPLATE_HOT_MAX_PAGES keeps the first touches", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		t.Setenv("PT_TEMPLATE_HOT_MAX_PAGES", "2")
		_, jail := f.clone("sbx_cap")
		chRecords(t, jail, []uint64{0x5000, 0x1000, 0x9000}, true)
		f.started[0].collect()
		list, err := os.ReadFile(templateHotListPath(f.snapDir, f.id()))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(list, encodeHotPages([]uint64{0x5000, 0x1000})) {
			t.Fatal("a capped list must keep the first touches, in order")
		}
	})
}

// When the template restore does nothing at all.
func TestTemplateHotLeavesOtherRestoresAlone(t *testing.T) {
	t.Run("off", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		t.Setenv("PT_TEMPLATE_HOT", "0")
		step, jail := f.clone("sbx_off")
		if step.Mode != "" || step.Why != "off" {
			t.Fatalf("PT_TEMPLATE_HOT=0: %v", step)
		}
		if ents, _ := os.ReadDir(filepath.Join(jail, "snap")); len(ents) != 0 {
			t.Fatal("PT_TEMPLATE_HOT=0 must leave the clone's snap dir alone")
		}
	})
	t.Run("a CH without patch 0012 is never asked to record", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		chHasTemplateHotRecord = func() bool { return false }
		step, jail := f.clone("sbx_oldch")
		if step.Mode != "" || step.Why != "ch cannot record" {
			t.Fatalf("old CH: %v", step)
		}
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
			t.Fatal("a record request for a CH that cannot fill it")
		}
		if _, err := os.Stat(templateHotAttemptsPath(f.snapDir, f.id())); err == nil {
			t.Fatal("an old CH must not spend the image's attempts")
		}
	})
	t.Run("a list already kept is replayed by a CH without 0012 too", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		if err := os.WriteFile(templateHotListPath(f.snapDir, f.id()), encodeHotPages([]uint64{0x4000}), 0o644); err != nil {
			t.Fatal(err)
		}
		chHasTemplateHotRecord = func() bool { return false }
		if step, _ := f.clone("sbx_replay_oldch"); step.Mode != "replay" {
			t.Fatalf("replay needs only 0008/0010: %v", step)
		}
	})
	t.Run("a cold image is not recorded from and spends no attempt", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		templateHotResidency = func(string) float64 { return 0.3 }
		step, jail := f.clone("sbx_cold")
		if step.Mode != "" || step.Why != "image cold" {
			t.Fatalf("cold image: %v, want none(image cold)", step)
		}
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
			t.Fatal("a record request from a cold image")
		}
		if _, err := os.Stat(templateHotAttemptsPath(f.snapDir, f.id())); err == nil {
			t.Fatal("a cold image must not spend the image's attempts")
		}
		templateHotResidency = func(string) float64 { return 0.95 }
		if step, _ := f.clone("sbx_warm"); step.Mode != "record" {
			t.Fatalf("the same image once warm: %v, want record", step)
		}
	})
	t.Run("an image whose residency cannot be measured still records", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		templateHotResidency = func(string) float64 { return -1 }
		if step, _ := f.clone("sbx_unknown"); step.Mode != "record" {
			t.Fatalf("unmeasured residency: %v, want record", step)
		}
	})
	t.Run("a torn list is dropped and recorded again", func(t *testing.T) {
		f := newTemplateHotFixture(t)
		torn := encodeHotPages([]uint64{0x1000, 0x2000})[:20]
		if err := os.WriteFile(templateHotListPath(f.snapDir, f.id()), torn, 0o644); err != nil {
			t.Fatal(err)
		}
		step, jail := f.clone("sbx_torn")
		if step.Mode != "record" {
			t.Fatalf("torn list: %v, want record", step)
		}
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotReplayFile)); err == nil {
			t.Fatal("a torn list was handed to CH")
		}
		if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err == nil {
			t.Fatal("a torn list must be removed")
		}
	})
	t.Run("a stopped sandbox's image is not a template", func(t *testing.T) {
		newTemplateHotFixture(t)
		stopSnap := filepath.Join(dataRoot, "vms", "sbx_src", "stop-snap")
		snap := filepath.Join(dataRoot, "vms", "sbx_memclone", "snap")
		if err := os.MkdirAll(snap, 0o755); err != nil {
			t.Fatal(err)
		}
		if step := templateHotPrepare("sbx_memclone", stopSnap, snap, filepath.Dir(snap)); step.Why != "not a template" {
			t.Fatalf("memclone: %v", step)
		}
	})
}

// The capability probe reads the binary again when it is swapped under a
// running agent (deploy-hosts ch_only), not once per agent start.
func TestCHBinaryHasRereadsASwappedBinary(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "cloud-hypervisor")
	if err := os.WriteFile(bin, []byte("\x7fELF ... UFFD handler: prefault done ..."), 0o755); err != nil {
		t.Fatal(err)
	}
	if chBinaryHas(bin, templateHotRecordFile) {
		t.Fatal("a CH without 0012 reported the record marker")
	}
	next := bin + ".new"
	if err := os.WriteFile(next, []byte("\x7fELF ... memory-hot.record ... prefault done"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(next, bin); err != nil {
		t.Fatal(err)
	}
	if !chBinaryHas(bin, templateHotRecordFile) {
		t.Fatal("a swapped-in CH with 0012 was not read again")
	}
	if chBinaryHas(filepath.Join(t.TempDir(), "missing"), templateHotRecordFile) {
		t.Fatal("a missing binary has no capability")
	}
}

// The hook sits in the restore after the clone's snap dir has its symlinks and
// before CH is started: CH reads memory-hot and opens memory-hot.record as the
// restore begins. Right before the start, so a warm of the template image placed
// after the symlinks (#3946) runs first and a recording sees the image warm.
func TestRestoreCloneHandsCHTheTemplateListBeforeTheSpawn(t *testing.T) {
	body := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	hook := strings.Index(body, "templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir)")
	// The memory-ranges link may target the org's own image (restore_mmap.go), so the link is made from target.
	links := strings.Index(body, `os.Symlink(target, filepath.Join(cloneSnapDir, f))`)
	spawn := strings.Index(body, "startCH(sandboxID, cpu, ramMb, args,")
	if hook < 0 || links < 0 || spawn < 0 {
		t.Fatalf("restoreCloneFrom: hook %d, symlinks %d, CH start %d", hook, links, spawn)
	}
	if !(links < hook && hook < spawn) {
		t.Fatalf("templateHotPrepare must run after the snap dir symlinks and before CH starts (symlinks %d, hook %d, CH start %d)", links, hook, spawn)
	}
}
