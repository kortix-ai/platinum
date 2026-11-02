package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

func allocatedOnDisk(t *testing.T, p string) int64 {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Sys().(*syscall.Stat_t).Blocks * 512
}

func needFallocate(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("fallocate"); err != nil {
		t.Skip("fallocate not installed")
	}
}

// The whole point: a template prepared once hands every clone a journal, so
// the create path has nothing left to write, and the template itself does not
// grow by the 64 MB of zeros tune2fs wrote.
func TestPreparedTemplateJournalIsInheritedByEveryClone(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	needFallocate(t)
	before := allocatedOnDisk(t, img)
	if err := prepareTemplateJournal(img); err != nil {
		t.Fatal(err)
	}
	sb := superblockOf(t, img)
	if jb, ok := sb.journalBytes(); !ok || jb != rootfsJournalMB<<20 || !sb.clean() {
		t.Fatalf("prepared template: journal %d bytes ok=%v clean=%v", jb, ok, sb.clean())
	}
	if grew := allocatedOnDisk(t, img) - before; grew > 1<<20 {
		t.Fatalf("the template grew by %d bytes; the journal's zero blocks were not returned to holes", grew)
	}
	clone := filepath.Join(t.TempDir(), "clone.ext4")
	if out, err := exec.Command("cp", "--sparse=always", img, clone).CombinedOutput(); err != nil {
		t.Fatalf("cp: %v: %s", err, out)
	}
	if ensureRootfsJournal("sbx_test", clone) {
		t.Fatal("a clone of the prepared template still wrote its own journal")
	}
	if out, err := exec.Command("e2fsck", "-fn", clone).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck on the clone: %v: %s", err, out)
	}
	// What the guest's first mount does with it: replay nothing, journal empty.
	if superblockOf(t, clone).needsRecovery() {
		t.Fatal("the inherited journal claims transactions to replay")
	}
}

// A clone that still has to grow (resize2fs runs before the journal check on
// the create path) grows fine with the inherited journal in place.
func TestPreparedTemplateJournalSurvivesTheCreateGrow(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	needFallocate(t)
	if err := prepareTemplateJournal(img); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("truncate", "-s", "1G", img).CombinedOutput(); err != nil {
		t.Fatalf("truncate: %v: %s", err, out)
	}
	if out, err := exec.Command("resize2fs", img).CombinedOutput(); err != nil {
		t.Fatalf("resize2fs: %v: %s", err, out)
	}
	if ensureRootfsJournal("sbx_test", img) {
		t.Fatal("the grown clone wrote a journal of its own")
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after the grow: %v: %s", err, out)
	}
}

func templateJournalFixture(t *testing.T) (root, tpl string) {
	t.Helper()
	src := journalTestImage(t, "-O", "^has_journal")
	needFallocate(t)
	root = t.TempDir()
	oldRoot, oldMat, oldCopy := dataRoot, casMat, templateJournalCopy
	t.Cleanup(func() { dataRoot, casMat, templateJournalCopy = oldRoot, oldMat, oldCopy })
	dataRoot = root
	casMat = cas.NewMaterializer(nil, "bucket", "prefix")
	templateJournalCopy = func(src, dst string) error { return exec.Command("cp", "--sparse=always", src, dst).Run() }
	tpl = filepath.Join(root, "templates", "tpl_test", "rootfs.ext4")
	if err := os.MkdirAll(filepath.Dir(tpl), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("cp", "--sparse=always", src, tpl).CombinedOutput(); err != nil {
		t.Fatalf("cp: %v: %s", err, out)
	}
	if err := os.WriteFile(tpl+".manifest-etag", []byte(`"etag-1"`), 0o644); err != nil {
		t.Fatal(err)
	}
	return root, tpl
}

func waitTemplateJournal(t *testing.T, tpl string) {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		if _, busy := templateJournalInflight.Load(tpl); !busy {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("template journal preparation did not finish")
}

// The production trigger, end to end: the create path schedules it, the swap
// lands, and only the journal changed.
func TestScheduleTemplateJournalSwapsTheTemplate(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	fi0, _ := os.Stat(tpl)
	scheduleTemplateJournal(tpl)
	waitTemplateJournal(t, tpl)
	fi1, err := os.Stat(tpl)
	if err != nil {
		t.Fatal(err)
	}
	if fi1.Size() != fi0.Size() {
		t.Fatalf("template size changed %d -> %d; the materializer's size check would re-fetch it", fi0.Size(), fi1.Size())
	}
	if jb, ok := superblockOf(t, tpl).journalBytes(); !ok || jb != rootfsJournalMB<<20 {
		t.Fatalf("template journal after the swap: %d bytes ok=%v", jb, ok)
	}
	if b, _ := os.ReadFile(tpl + ".manifest-etag"); string(b) != `"etag-1"` {
		t.Fatalf("manifest sidecar changed to %q", b)
	}
	if _, err := os.Stat(tpl + ".prepared.tmp"); !os.IsNotExist(err) {
		t.Fatalf("temp copy left behind: %v", err)
	}
}

func TestScheduleTemplateJournalKillSwitch(t *testing.T) {
	_, tpl := templateJournalFixture(t)
	t.Setenv("PT_TEMPLATE_JOURNAL_ONCE", "0")
	scheduleTemplateJournal(tpl)
	waitTemplateJournal(t, tpl)
	if superblockOf(t, tpl).hasJournal() {
		t.Fatal("PT_TEMPLATE_JOURNAL_ONCE=0 still journaled the template")
	}
}

// Only a template the materializer published. A restore's staged image, a
// sandbox's own overlay, and a template file without its manifest sidecar are
// someone else's file.
func TestTemplateJournalOnlyTouchesPublishedTemplates(t *testing.T) {
	root, tpl := templateJournalFixture(t)
	if !isPreparableTemplate(tpl) {
		t.Fatalf("%s should be preparable", tpl)
	}
	bare := filepath.Join(root, "templates", "tpl_local", "rootfs.ext4")
	_ = os.MkdirAll(filepath.Dir(bare), 0o755)
	_ = os.WriteFile(bare, []byte("x"), 0o644)
	for _, p := range []string{
		filepath.Join(root, "vms", "sbx_test", "rootfs.ext4"),
		filepath.Join(root, "restore-stage", "sbx_test", "rootfs.ext4"),
		filepath.Join(root, "templates", "..", "vms", "sbx_test", "rootfs.ext4"),
		bare,
	} {
		if isPreparableTemplate(p) {
			t.Errorf("%s must not be preparable", p)
		}
	}
}
