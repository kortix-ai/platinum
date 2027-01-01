package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

func needResize2fs(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("resize2fs"); err != nil {
		t.Skip("resize2fs not installed")
	}
}

func atimeOf(t *testing.T, p string) time.Time {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	st := fi.Sys().(*syscall.Stat_t)
	return time.Unix(st.Atim.Sec, st.Atim.Nsec)
}

func mustVariant(t *testing.T, tpl string, gb int) string {
	t.Helper()
	v, err := prepareVariant(tpl, gb)
	if err != nil || v == "" {
		t.Fatalf("prepareVariant(%dG): %q, %v", gb, v, err)
	}
	return v
}

// The whole point: a create at a pre-grown size clones a file that is already
// that size and already has the journal, so neither the grow nor the journal
// add runs on the create path.
func TestPregrownVariantSkipsTheGrowAndTheJournal(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	v := mustVariant(t, tpl, 1)
	if fi, _ := os.Stat(v); fi.Size() != 1<<30 {
		t.Fatalf("variant is %d bytes, want 1 GiB", fi.Size())
	}
	if out, err := exec.Command("e2fsck", "-fn", v).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck on the variant: %v: %s", err, out)
	}
	src, release := pregrownSource(tpl, 1)
	if src == tpl {
		t.Fatal("a create at 1G still clones the template")
	}
	a, _ := os.Stat(src)
	b, _ := os.Stat(v)
	if !os.SameFile(a, b) {
		t.Fatal("the source handed to the clone is not the variant")
	}
	clone := t.TempDir() + "/clone.ext4"
	if out, err := exec.Command("cp", "--sparse=always", src, clone).CombinedOutput(); err != nil {
		t.Fatalf("cp: %v: %s", err, out)
	}
	release()
	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Fatalf("the pin outlived the clone: %v", err)
	}
	if fi, _ := os.Stat(clone); int64(1)<<30 > fi.Size() {
		t.Fatalf("the clone (%d bytes) would still be grown", fi.Size())
	}
	if ensureRootfsJournal("sbx_test", clone) {
		t.Fatal("the clone of a pre-grown variant still wrote a journal")
	}
	if out, err := exec.Command("e2fsck", "-fn", clone).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck on the clone: %v: %s", err, out)
	}
}

func TestPregrownSourceIsTheTemplateWithoutAVariant(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	mustVariant(t, tpl, 1)
	if src, release := pregrownSource(tpl, 2); src != tpl {
		release()
		t.Fatalf("a create at 2G got %s, want the template", src)
	}
}

// A variant is of one template generation. Once the template is republished
// (new file, new sidecar) no create may clone the old variant, and the next
// preparation sweeps it.
func TestPregrownVariantOfAnOlderGenerationIsNeverUsed(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	old := mustVariant(t, tpl, 1)
	if out, err := exec.Command("cp", "--sparse=always", tpl, tpl+".next").CombinedOutput(); err != nil {
		t.Fatalf("cp: %v: %s", err, out)
	}
	if err := os.Rename(tpl+".next", tpl); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(tpl+".manifest-etag", []byte(`"etag-2"`), 0o644); err != nil {
		t.Fatal(err)
	}
	if src, release := pregrownSource(tpl, 1); src != tpl {
		release()
		t.Fatal("a create cloned a variant grown from a superseded template")
	}
	fresh := mustVariant(t, tpl, 1)
	if fresh == old {
		t.Fatal("the new generation reused the old variant's name")
	}
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatalf("the superseded variant was not swept: %v", err)
	}
}

// The eviction sweeps judge a template idle by its atime. A create that clones
// the variant must still mark the template used, without touching the mtime
// that its identity (and so its variants' names) depend on.
func TestPregrownUseKeepsTheTemplateLookingUsed(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	mustVariant(t, tpl, 1)
	id0, _ := templateIdentity(tpl)
	stale := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(tpl, stale, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if id, _ := templateIdentity(tpl); id != id0 {
		t.Fatal("setting the atime changed the identity; the test setup is wrong")
	}
	src, release := pregrownSource(tpl, 1)
	defer release()
	if src == tpl {
		t.Fatal("the variant was not used")
	}
	if at := atimeOf(t, tpl); time.Since(at) > time.Minute {
		t.Fatalf("template atime is %s: a hot template would look idle to the evictor", at)
	}
	if id, _ := templateIdentity(tpl); id != id0 {
		t.Fatal("marking the template used changed its identity")
	}
}

func TestPregrowCapsTheSizesPerTemplate(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	for gb := 1; gb <= maxTemplateVariants; gb++ {
		mustVariant(t, tpl, gb)
	}
	if v, err := prepareVariant(tpl, maxTemplateVariants+1); err == nil || v != "" {
		t.Fatalf("a %d-th size was prepared: %q, %v", maxTemplateVariants+1, v, err)
	}
}

func TestTemplateEvictionTakesItsVariants(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	mustVariant(t, tpl, 1)
	mustVariant(t, tpl, 2)
	removeTemplateVariants(tpl)
	if left := variantFiles(tpl); len(left) != 0 {
		t.Fatalf("variants left after eviction: %v", left)
	}
}

// A pin is a hard link, so it carries the variant's mtime. A sweep must judge
// it by the time in its name, or it deletes a pin an in-flight clone holds.
func TestPregrowSweepSparesALivePin(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	v := mustVariant(t, tpl, 1)
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(v, old, old); err != nil {
		t.Fatal(err)
	}
	src, release := pregrownSource(tpl, 1)
	defer release()
	abandoned := fmt.Sprintf("%s.pin-1-%d", v, old.UnixNano())
	if err := os.Link(v, abandoned); err != nil {
		t.Fatal(err)
	}
	id, _ := templateIdentity(tpl)
	sweepTemplateVariants(tpl, id)
	if _, err := os.Stat(src); err != nil {
		t.Fatalf("the sweep deleted a live pin: %v", err)
	}
	if _, err := os.Stat(abandoned); !os.IsNotExist(err) {
		t.Fatalf("an hour-old pin survived the sweep: %v", err)
	}
	if _, err := os.Stat(v); err != nil {
		t.Fatalf("the sweep deleted the current variant: %v", err)
	}
}

// The template's first create schedules its journal swap and its variant
// together; the swap lands during the variant's preparation. The variant
// must still exist afterwards, grown from the swapped template.
func TestPregrowSurvivesTheJournalSwapOfTheFirstCreate(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	plain := templateJournalCopy
	swapped := false
	templateJournalCopy = func(src, dst string) error {
		if err := plain(src, dst); err != nil {
			return err
		}
		if !swapped { // the concurrent #1588 swap: a new file at the template path
			swapped = true
			if err := plain(src, src+".swap"); err != nil {
				return err
			}
			return os.Rename(src+".swap", src)
		}
		return nil
	}
	schedulePregrow(tpl, 1)
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if _, busy := pregrowInflight.Load(tpl + "#1"); !busy {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !swapped {
		t.Fatal("the swap never happened; the test did not exercise the race")
	}
	if _, err := os.Stat(variantForCurrent(tpl, 1)); err != nil {
		t.Fatalf("no variant for the swapped template: %v (files: %v)", err, variantFiles(tpl))
	}
}

// The ordering E12 found: the variant must not be grown from a template whose
// journal swap is still in flight, or it is stale the moment the swap lands.
func TestPregrowWaitsForAnInflightJournalSwap(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	templateJournalInflight.Store(tpl, struct{}{})
	defer templateJournalInflight.Delete(tpl)
	schedulePregrow(tpl, 1)
	time.Sleep(500 * time.Millisecond)
	if left := variantFiles(tpl); len(left) != 0 {
		t.Fatalf("the variant started while the journal swap was in flight: %v", left)
	}
	if err := prepareTemplateJournal(tpl); err != nil { // the swap, in place
		t.Fatal(err)
	}
	if err := os.Chtimes(tpl, time.Now(), time.Now()); err != nil { // a new generation
		t.Fatal(err)
	}
	templateJournalInflight.Delete(tpl)
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if _, busy := pregrowInflight.Load(tpl + "#1"); !busy {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := os.Stat(variantForCurrent(tpl, 1)); err != nil {
		t.Fatalf("no variant of the swapped template: %v (files: %v)", err, variantFiles(tpl))
	}
	if len(variantFiles(tpl)) != 1 {
		t.Fatalf("a stale variant was built as well: %v", variantFiles(tpl))
	}
}

// cloneRootfs must hand the journal swap over before it schedules the variant,
// or the variant's wait above finds nothing in flight and grows the old file.
func TestCloneSchedulesTheVariantAfterTheJournal(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	j := strings.Index(string(src), "scheduleTemplateJournal(rootfsPath)")
	g := strings.Index(string(src), "schedulePregrow(rootfsPath, diskGb)")
	if j < 0 || g < 0 || g < j {
		t.Fatalf("cloneRootfs schedules the variant (at %d) before the journal (at %d)", g, j)
	}
}

func TestPregrowKillSwitch(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	needResize2fs(t)
	mustVariant(t, tpl, 1)
	t.Setenv("PT_TEMPLATE_PREGROW", "0")
	if src, release := pregrownSource(tpl, 1); src != tpl {
		release()
		t.Fatal("PT_TEMPLATE_PREGROW=0 still cloned the variant")
	}
	schedulePregrow(tpl, 2)
	time.Sleep(200 * time.Millisecond)
	for _, p := range variantFiles(tpl) {
		if strings.Contains(p, ".grown-2G") {
			t.Fatalf("PT_TEMPLATE_PREGROW=0 still prepared %s", p)
		}
	}
}

// Cleanup can run between any two guestfs commands. In-progress copies are
// private to the builder, even when eviction removes the source template.
func TestPregrowCleanupSparesActiveCopy(t *testing.T) {
	for _, cleanup := range []string{"sweep", "eviction"} {
		t.Run(cleanup, func(t *testing.T) {
			_, tpl := templateJournalFixture(t)
			needResize2fs(t)
			plain := templateJournalCopy
			templateJournalCopy = func(src, dst string) error {
				if err := plain(src, dst); err != nil {
					return err
				}
				old := time.Now().Add(-2 * time.Hour)
				if err := os.Chtimes(dst, old, old); err != nil {
					return err
				}
				if cleanup == "eviction" {
					if err := os.Remove(tpl); err != nil {
						return err
					}
					removeTemplateVariants(tpl)
				} else {
					id, err := templateIdentity(tpl)
					if err != nil {
						return err
					}
					sweepTemplateVariants(tpl, id)
				}
				if _, err := os.Stat(dst); err != nil {
					return fmt.Errorf("cleanup removed active pregrow: %w", err)
				}
				return nil
			}
			v, err := prepareVariant(tpl, 1)
			if err != nil {
				t.Fatal(err)
			}
			if cleanup == "eviction" {
				if v != "" {
					t.Fatalf("published evicted template: %s", v)
				}
			} else if v == "" {
				t.Fatal("no variant after sweep")
			}
			for _, p := range variantFiles(tpl) {
				if strings.HasSuffix(p, ".tmp") {
					t.Fatalf("temporary copy leaked: %s", p)
				}
			}
		})
	}
}

func TestPregrowSweepStillRemovesAbandonedCopy(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	id, err := templateIdentity(tpl)
	if err != nil {
		t.Fatal(err)
	}
	tmp := variantPath(tpl, 1, id) + ".tmp"
	if err := os.WriteFile(tmp, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(tmp, old, old); err != nil {
		t.Fatal(err)
	}
	sweepTemplateVariants(tpl, id)
	if _, err := os.Stat(tmp); !os.IsNotExist(err) {
		t.Fatalf("abandoned copy survived: %v", err)
	}
}
