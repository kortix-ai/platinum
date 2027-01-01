package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func attemptsOf(t *testing.T, f *templateHotFixture) int {
	t.Helper()
	n, ok := readAttempts(templateHotAttemptsPath(f.snapDir, f.id()))
	if !ok {
		t.Fatal("unreadable attempt count")
	}
	return n
}

func inFlight() (images, jails int) {
	templateHotInFlight.Lock()
	defer templateHotInFlight.Unlock()
	return len(templateHotInFlight.m), len(templateHotInFlight.byJail)
}

// A clone deleted before its prefault is done: the kill gate pauses its vCPUs
// and waits for the prefault, after which CH writes a list cut at the pause and
// logs "prefault done". That list must never be kept, and the attempt the clone
// did not get to use is given back, so deletes cannot spend the image.
func TestTemplateHotDeleteBeforeThePrefaultWithdrawsTheRecordingAndRefunds(t *testing.T) {
	f := newTemplateHotFixture(t)
	for i, sbx := range []string{"sbx_del1", "sbx_del2", "sbx_del3"} {
		step, jail := f.clone(sbx)
		if step.Mode != "record" {
			t.Fatalf("delete %d: restore %v, want record (deletes must not spend the image)", i+1, step)
		}
		templateHotBeforeKill(jail)
		if _, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile)); err == nil {
			t.Fatalf("delete %d: the record request survived the kill gate", i+1)
		}
		if n := attemptsOf(t, f); n != 0 {
			t.Fatalf("delete %d: attempts %d after the refund, want 0", i+1, n)
		}
		if images, jails := inFlight(); images != 0 || jails != 0 {
			t.Fatalf("delete %d: still in flight (%d images, %d jails)", i+1, images, jails)
		}
		// The paused CH still finishes its prefault and writes what it has. Even
		// if that reached the path, the settled recording keeps nothing.
		chRecords(t, jail, []uint64{0x1000, 0x2000}, true)
		f.started[i].collect()
		if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err == nil {
			t.Fatalf("delete %d: a list cut at the kill gate's pause was kept", i+1)
		}
	}
}

// A clone deleted after CH wrote its record but before the collector's next
// poll: the kill gate takes the record before the teardown removes the jail.
func TestTemplateHotDeleteAfterThePrefaultKeepsTheRecordBeforeTheJailGoes(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_done")
	pages := []uint64{0x7000, 0x1000, 0x3000}
	chRecords(t, jail, pages, true)
	templateHotBeforeKill(jail)
	if err := os.RemoveAll(jail); err != nil { // teardown
		t.Fatal(err)
	}
	f.started[0].collect() // the poller wakes after the jail is gone: nothing left to do
	list, err := os.ReadFile(templateHotListPath(f.snapDir, f.id()))
	if err != nil {
		t.Fatalf("the record was lost with the jail: %v", err)
	}
	if !bytes.Equal(list, encodeHotPages(pages)) {
		t.Fatal("the kept list must be the record, byte for byte")
	}
	if step, _ := f.clone("sbx_next"); step.Mode != "replay" || step.Pages != len(pages) {
		t.Fatalf("next restore: %v, want replay pages=%d", step, len(pages))
	}
}

// The real kill gate settles the recording before it pauses the guest.
func TestKillGateSettlesATemplateRecordingBeforeItPauses(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_gate")
	if err := os.WriteFile(uffdSessionMarkerPath(jail), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "ch.log"), []byte("UFFD restore: demand-paged restore enabled\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	withPrefaultSeams(t, "5")
	recordAtPause := true
	chKillPauseVM = func(string) error {
		_, err := os.Stat(filepath.Join(jail, "snap", templateHotRecordFile))
		recordAtPause = err == nil
		finishPrefault(t, jail) // the paused guest's prefault completes, as on a host
		return nil
	}
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultConfirmed {
		t.Fatalf("gate outcome %q, want %q", got, prefaultConfirmed)
	}
	if recordAtPause {
		t.Fatal("the record request was still there when the gate paused the vCPUs")
	}
	if n := attemptsOf(t, f); n != 0 {
		t.Fatalf("attempts %d, want 0: a delete does not spend the image", n)
	}
}

// An image already recording, or with its attempts spent, never pays the
// residency sample.
func TestTemplateHotSampleOnlyWhenARecordingCouldStart(t *testing.T) {
	f := newTemplateHotFixture(t)
	samples := 0
	templateHotResidency = func(string) float64 { samples++; return 1 }
	f.clone("sbx_rec")
	if samples != 1 {
		t.Fatalf("the recording restore sampled %d times, want 1", samples)
	}
	if step, _ := f.clone("sbx_busy"); step.Why != "recording" || samples != 1 {
		t.Fatalf("restore during a recording: %v after %d samples, want none(recording) and no sample", step, samples)
	}
	if err := os.WriteFile(templateHotAttemptsPath(f.snapDir, f.id()), []byte("2"), 0o644); err != nil {
		t.Fatal(err)
	}
	resetTemplateHotInFlight()
	if step, _ := f.clone("sbx_spent"); step.Why != "attempts spent" || samples != 1 {
		t.Fatalf("spent image: %v after %d samples, want none(attempts spent) and no sample", step, samples)
	}
}

// The record is read as root from a dir the clone's CH owns: no symlink, only a
// regular file, and never more than the longest list plus one byte.
func TestTemplateHotRecordIsReadWithoutTrustingTheJail(t *testing.T) {
	valid := encodeHotPages([]uint64{0x1000, 0x2000})
	for name, plant := range map[string]func(t *testing.T, jail string){
		"a symlinked record": func(t *testing.T, jail string) {
			target := filepath.Join(t.TempDir(), "elsewhere")
			if err := os.WriteFile(target, valid, 0o644); err != nil {
				t.Fatal(err)
			}
			rec := filepath.Join(jail, "snap", templateHotRecordFile)
			_ = os.Remove(rec)
			if err := os.Symlink(target, rec); err != nil {
				t.Fatal(err)
			}
		},
		"a symlinked snap dir": func(t *testing.T, jail string) {
			other := t.TempDir()
			if err := os.WriteFile(filepath.Join(other, templateHotRecordFile), valid, 0o644); err != nil {
				t.Fatal(err)
			}
			snap := filepath.Join(jail, "snap")
			if err := os.RemoveAll(snap); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(other, snap); err != nil {
				t.Fatal(err)
			}
		},
		"a record longer than any list": func(t *testing.T, jail string) {
			big := append(append([]byte{}, valid...), make([]byte, hotRecordMaxBytes)...)
			if err := os.WriteFile(filepath.Join(jail, "snap", templateHotRecordFile), big, 0o644); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newTemplateHotFixture(t)
			_, jail := f.clone("sbx_evil")
			if err := os.WriteFile(filepath.Join(jail, "ch.log"), []byte("UFFD handler: prefault done in 1s\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			plant(t, jail)
			f.started[0].deadline = time.Now().Add(time.Hour)
			done := make(chan struct{})
			go func() { f.started[0].collect(); close(done) }()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("the collector kept waiting on a record it must refuse")
			}
			if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err == nil {
				t.Fatal("a list was kept from a record the agent must not trust")
			}
		})
	}
}

// A reused jail: a list or a record request an earlier restore left in snap/
// never reaches this restore's CH, and a planted symlink is removed, not followed.
func TestTemplateHotClearsAReusedJail(t *testing.T) {
	f := newTemplateHotFixture(t)
	jail := filepath.Join(dataRoot, "vms", "sbx_reused")
	snap := filepath.Join(jail, "snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	victim := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(victim, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(snap, templateHotReplayFile)); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(snap, templateHotRecordFile), []byte("stale"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A restore from a stopped sandbox's image (not a template) clears them too.
	templateHotPrepare("sbx_reused", filepath.Join(dataRoot, "vms", "sbx_src", "stop-snap"), snap, jail)
	for _, n := range []string{templateHotReplayFile, templateHotRecordFile} {
		if _, err := os.Lstat(filepath.Join(snap, n)); err == nil {
			t.Fatalf("%s from an earlier restore is still in the reused jail", n)
		}
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep me" {
		t.Fatal("the planted symlink's target was written")
	}
	// A template restore with a list writes a fresh file, never through a link.
	if err := os.WriteFile(templateHotListPath(f.snapDir, f.id()), encodeHotPages([]uint64{0x4000}), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, filepath.Join(snap, templateHotReplayFile)); err != nil {
		t.Fatal(err)
	}
	if step := templateHotPrepare("sbx_reused", f.snapDir, snap, jail); step.Mode != "replay" {
		t.Fatalf("reused jail: %v, want replay", step)
	}
	if b, _ := os.ReadFile(victim); string(b) != "keep me" {
		t.Fatal("the list was copied through a planted symlink")
	}
	if fi, err := os.Lstat(filepath.Join(snap, templateHotReplayFile)); err != nil || !fi.Mode().IsRegular() {
		t.Fatalf("memory-hot is not a fresh regular file: %v", err)
	}
}

// keep() removes what belongs to older images and leaves a newer image's list
// alone: a re-bake racing it writes files dated after the image keep() sees.
func TestTemplateHotKeepLeavesANewerImagesListAlone(t *testing.T) {
	f := newTemplateHotFixture(t)
	older := templateHotListPath(f.snapDir, "0123456789abcdef")
	newer := templateHotListPath(f.snapDir, "fedcba9876543210")
	for _, p := range []string{older, newer} {
		if err := os.WriteFile(p, encodeHotPages([]uint64{0x1000}), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(older, past, past); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(time.Hour)
	if err := os.Chtimes(newer, future, future); err != nil {
		t.Fatal(err)
	}
	_, jail := f.clone("sbx_keep")
	chRecords(t, jail, []uint64{0x9000}, true)
	f.started[0].collect()
	if _, err := os.Stat(templateHotListPath(f.snapDir, f.id())); err != nil {
		t.Fatalf("this image's list was not kept: %v", err)
	}
	if _, err := os.Stat(older); err == nil {
		t.Fatal("an older image's list survived")
	}
	if _, err := os.Stat(newer); err != nil {
		t.Fatal("a newer image's list was deleted")
	}
}

// A copy that cannot be made leaves no partial memory-hot behind.
func TestTemplateHotFailedCopyLeavesNothing(t *testing.T) {
	f := newTemplateHotFixture(t)
	if err := os.WriteFile(templateHotListPath(f.snapDir, f.id()), encodeHotPages([]uint64{0x4000}), 0o644); err != nil {
		t.Fatal(err)
	}
	jail := filepath.Join(dataRoot, "vms", "sbx_ro")
	snap := filepath.Join(jail, "snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(snap, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(snap, 0o755) })
	if os.Geteuid() == 0 {
		t.Skip("root writes through 0555")
	}
	if step := templateHotPrepare("sbx_ro", f.snapDir, snap, jail); step.Why != "copy failed" {
		t.Fatalf("unwritable snap dir: %v, want none(copy failed)", step)
	}
	if _, err := os.Lstat(filepath.Join(snap, templateHotReplayFile)); err == nil {
		t.Fatal("a failed copy left a memory-hot")
	}
}
