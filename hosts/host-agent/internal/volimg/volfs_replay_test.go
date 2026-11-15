package volimg

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// A crash-consistent commit (the VM gone without a freeze: a delete, a stop
// after the agent was killed) replays the guest's journal before it is
// published. The replay must leave a filesystem the kernel mounts: it marked
// the log empty but left the journal superblock's checksum stale, and every
// such commit with a checksummed journal failed to mount (EBADMSG).
// Needs root, a loop device, e2fsprogs and PT_VOLFS_TEST_HELPER.
func TestJournalReplayLeavesAMountableImage(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
		return string(out)
	}
	dir := t.TempDir()
	img, dirty, mnt := filepath.Join(dir, "img"), filepath.Join(dir, "dirty"), filepath.Join(dir, "mnt")
	run(helper, "mkfs", "--size", fmt.Sprint(128<<20), "--out", img)
	if err := os.Mkdir(mnt, 0o755); err != nil {
		t.Fatal(err)
	}
	run("mount", "-o", "loop", img, mnt)
	mounted := true
	defer func() {
		if mounted {
			_ = exec.Command("umount", mnt).Run()
		}
	}()
	// Committed transactions the journal has not checkpointed yet: the state
	// an epoch taken without a freeze captures.
	for i := 0; i < 200; i++ {
		d := filepath.Join(mnt, fmt.Sprintf("d%d", i%10))
		_ = os.MkdirAll(d, 0o755)
		if err := os.WriteFile(filepath.Join(d, fmt.Sprintf("f%d", i)), []byte(strings.Repeat("x", 3000)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 200; i += 3 {
		_ = os.Remove(filepath.Join(mnt, fmt.Sprintf("d%d", i%10), fmt.Sprintf("f%d", i)))
	}
	run("sync")
	run("cp", "--sparse=always", img, dirty)
	run("umount", mnt)
	mounted = false
	if h := run("dumpe2fs", "-h", dirty); !strings.Contains(h, "needs_recovery") {
		t.Fatalf("the copy has no journal to replay:\n%s", h)
	}

	f, err := os.OpenFile(dirty, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	f.Close()

	if out, err := exec.Command("e2fsck", "-fn", dirty).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after the replay: %v\n%s", err, out)
	}
	run("mount", "-o", "loop", dirty, mnt)
	mounted = true
	if _, err := os.Stat(filepath.Join(mnt, "d1", "f1")); err != nil {
		t.Fatalf("a committed file is missing after the replay: %v", err)
	}
}

// The crash cuts under testdata/jbd2 are images a kernel wrote, copied while
// still mounted (gen.sh). Their journals have the fast-commit area, so the
// log wraps short of s_maxlen: a replay that wrapped at s_maxlen read the
// blocks past the wrap point from the wrong place, stopped there, and marked
// the journal clean over the transactions it never reached.
// Needs root, a loop device, e2fsprogs and PT_VOLFS_TEST_HELPER.
func TestJournalReplayMatchesTheKernel(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}

	t.Run("log past the wrap point", func(t *testing.T) {
		kernel, img := kernelAndCut(t, "wrap")
		fs := replayCut(t, helper, img)
		if fs.Replay == 0 {
			t.Fatal("the replay wrote nothing")
		}
		if fs.ReplayFastCommitsSkipped {
			t.Fatal("reported fast commits the cut has none of")
		}
		if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
			t.Fatalf("e2fsck after the replay: %v\n%s", err, out)
		}
		if got := treeOf(t, img); got != kernel {
			t.Fatalf("the replay's tree differs from the kernel's:\n%s", treeDiff(kernel, got))
		}
	})

	t.Run("fast commits after the last full commit", func(t *testing.T) {
		kernel, img := kernelAndCut(t, "fc")
		if !strings.Contains(kernel, "full/fsynced5 ") {
			t.Fatalf("the kernel's recovery has no fsynced file; the cut holds no fast commits:\n%s", kernel)
		}
		fs := replayCut(t, helper, img)
		if !fs.ReplayFastCommitsSkipped {
			t.Fatal("the replay dropped the fast commits without saying so")
		}
		// Everything but what only the fast commits carry.
		var want []string
		for _, l := range strings.Split(kernel, "\n") {
			if !strings.HasPrefix(l, "full/fsynced") && !strings.HasPrefix(l, "full ") {
				want = append(want, l)
			}
		}
		var got []string
		for _, l := range strings.Split(treeOf(t, img), "\n") {
			if !strings.HasPrefix(l, "full ") {
				got = append(got, l)
			}
		}
		if w, g := strings.Join(want, "\n"), strings.Join(got, "\n"); w != g {
			t.Fatalf("the replay's tree differs from the kernel's beyond the fast commits:\n%s", treeDiff(w, g))
		}
	})

	t.Run("damaged committed block", func(t *testing.T) {
		img := gunzipCut(t, "wrap-damaged")
		cp := img + ".kernel"
		copyFile(t, img, cp)
		mnt := t.TempDir()
		if exec.Command("mount", "-o", "loop", cp, mnt).Run() == nil {
			_ = exec.Command("umount", mnt).Run()
			t.Fatal("the kernel recovers the damaged cut; it is not damaged")
		}
		before := journalHeader(t, img)
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
		if err == nil {
			fs.Close()
			t.Fatal("the replay succeeded over a damaged committed transaction")
		}
		if !strings.Contains(err.Error(), "journal replay: a logged block's checksum is bad") {
			t.Fatalf("want the named checksum failure, got %v", err)
		}
		if after := journalHeader(t, img); after != before {
			t.Fatalf("the failed replay changed the journal:\nbefore %s\nafter  %s", before, after)
		}
	})
}

func gunzipCut(t *testing.T, name string) string {
	t.Helper()
	src, err := os.Open(filepath.Join("testdata", "jbd2", name+".img.gz"))
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	zr, err := gzip.NewReader(src)
	if err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(t.TempDir(), name+".img")
	out, err := os.Create(dst)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, zr); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	return dst
}

func copyFile(t *testing.T, from, to string) {
	t.Helper()
	if out, err := exec.Command("cp", "--sparse=always", from, to).CombinedOutput(); err != nil {
		t.Fatalf("cp: %v\n%s", err, out)
	}
}

// kernelAndCut is the tree the kernel recovers from the cut (a mount of a
// copy) and a fresh copy of the cut for the helper.
func kernelAndCut(t *testing.T, name string) (string, string) {
	t.Helper()
	img := gunzipCut(t, name)
	if h, _ := exec.Command("dumpe2fs", "-h", img).CombinedOutput(); !strings.Contains(string(h), "needs_recovery") {
		t.Fatalf("the cut has no journal to replay:\n%s", h)
	}
	cp := img + ".kernel"
	copyFile(t, img, cp)
	return treeOf(t, cp), img
}

func replayCut(t *testing.T, helper, img string) *Volfs {
	t.Helper()
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	return fs
}

// treeOf mounts img (the kernel recovers a journal that needs it) and lists
// every entry: path, type and mode, and a file's size and content hash.
func treeOf(t *testing.T, img string) string {
	t.Helper()
	mnt := t.TempDir()
	if out, err := exec.Command("mount", "-o", "loop", img, mnt).CombinedOutput(); err != nil {
		t.Fatalf("mount %s: %v\n%s", img, err, out)
	}
	defer func() { _ = exec.Command("umount", mnt).Run() }()
	var lines []string
	err := filepath.WalkDir(mnt, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(mnt, p)
		fi, err := d.Info()
		if err != nil {
			return err
		}
		l := fmt.Sprintf("%s %v", rel, fi.Mode())
		if fi.Mode().IsRegular() {
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			l += fmt.Sprintf(" %d %x", len(b), sha256.Sum256(b))
		}
		lines = append(lines, l)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

func treeDiff(want, got string) string {
	w, g := map[string]bool{}, map[string]bool{}
	for _, l := range strings.Split(want, "\n") {
		w[l] = true
	}
	for _, l := range strings.Split(got, "\n") {
		g[l] = true
	}
	var d []string
	for l := range w {
		if !g[l] {
			d = append(d, "- "+l)
		}
	}
	for l := range g {
		if !w[l] {
			d = append(d, "+ "+l)
		}
	}
	sort.Strings(d)
	if len(d) > 40 {
		d = append(d[:40], fmt.Sprintf("... %d more", len(d)-40))
	}
	return strings.Join(d, "\n")
}

// journalHeader is the fs superblock's recovery flag and the journal
// superblock's log position, as dumpe2fs reports them.
func journalHeader(t *testing.T, img string) string {
	t.Helper()
	out, err := exec.Command("dumpe2fs", "-h", img).CombinedOutput()
	if err != nil {
		t.Fatalf("dumpe2fs: %v\n%s", err, out)
	}
	var keep []string
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "Filesystem features:") || strings.HasPrefix(l, "Journal sequence:") || strings.HasPrefix(l, "Journal start:") {
			keep = append(keep, strings.Join(strings.Fields(l), " "))
		}
	}
	return strings.Join(keep, "; ")
}
