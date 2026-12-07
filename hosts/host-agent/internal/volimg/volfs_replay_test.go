package volimg

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"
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
		if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
			t.Fatalf("e2fsck after the replay: %v\n%s", err, out)
		}
		if got := treeOf(t, img); got != kernel {
			t.Fatalf("the replay's tree differs from the kernel's:\n%s", treeDiff(kernel, got))
		}
	})

	// Fast commits after the last full commit are fsyncs the guest was
	// told landed. The replay does not apply them, so it must not save the
	// image without them either: it fails, not as a final refusal, and
	// leaves the journal as it was for the next try.
	t.Run("fast commits after the last full commit", func(t *testing.T) {
		kernel, img := kernelAndCut(t, "fc")
		if !strings.Contains(kernel, "full/fsynced5 ") {
			t.Fatalf("the kernel's recovery has no fsynced file; the cut holds no fast commits:\n%s", kernel)
		}
		refusedKept(t, helper, img, "journal replay: the journal holds fast commits, which this replay does not apply")
	})

	t.Run("torn first fast commit", func(t *testing.T) {
		_, img := kernelAndCut(t, "fc")
		tearFirstFastCommit(t, img)
		cp := img + ".kernel"
		copyFile(t, img, cp)
		mnt := t.TempDir()
		if exec.Command("mount", "-o", "loop", cp, mnt).Run() == nil {
			_ = exec.Command("umount", mnt).Run()
			t.Log("this kernel recovers a torn first fast commit")
		}
		refusedKept(t, helper, img, "journal replay: the journal's fast-commit area is damaged")
	})

	// A replayed image the guest boots again: ext4 turns fast commits back
	// on, the guest fsyncs and is cut again. Whatever the helper does with
	// that cut, it never saves an image without the fsynced file.
	t.Run("the guest runs on after the replay", func(t *testing.T) {
		_, img := kernelAndCut(t, "wrap")
		replayCut(t, helper, img)
		// What the kernel leaves after a recovery and a clean unmount: the
		// next transaction is the one after the log, fast commits off.
		j := openTestJournal(t, img)
		if be32(j.read(0)[40:])&0x20 != 0 {
			t.Fatal("the replayed journal still has the fast-commit feature")
		}
		j.close()
		mnt := t.TempDir()
		if out, err := exec.Command("mount", "-o", "loop,commit=600", img, mnt).CombinedOutput(); err != nil {
			t.Fatalf("mount the replayed image: %v\n%s", err, out)
		}
		mounted := true
		defer func() {
			if mounted {
				_ = exec.Command("umount", mnt).Run()
			}
		}()
		af, err := os.Create(filepath.Join(mnt, "after"))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := af.WriteString("after the replay\n"); err != nil {
			t.Fatal(err)
		}
		if err := af.Sync(); err != nil {
			t.Fatal(err)
		}
		af.Close()
		cut := img + ".cut"
		copyFile(t, img, cut)
		_ = exec.Command("umount", mnt).Run()
		mounted = false
		for _, k := range []string{"Journal features:", "Journal sequence:", "Journal start:"} {
			t.Logf("second cut: %s %s", k, journalField(t, cut, k))
		}
		kcp := cut + ".kernel"
		copyFile(t, cut, kcp)
		kernel := treeOf(t, kcp)
		if !strings.Contains("\n"+kernel, "\nafter ") {
			t.Fatalf("the kernel's recovery of the second cut lost the fsynced file:\n%s", kernel)
		}
		f, err := os.OpenFile(cut, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
		if err == nil {
			err = fs.Close()
		}
		f.Close()
		if err != nil {
			var ve *VolfsError
			if errors.As(err, &ve) && ve.Errno == syscall.EUCLEAN {
				t.Fatalf("the second cut was refused for good: %v", err)
			}
			t.Logf("the second cut is retried: %v", err)
			return
		}
		if got := treeOf(t, cut); got != kernel {
			t.Fatalf("the replay of the second cut differs from the kernel's:\n%s", treeDiff(kernel, got))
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

// refusedKept replays img and wants it to fail with want, retried (not
// EUCLEAN, the helper's final refusal) and with the journal unchanged.
func refusedKept(t *testing.T, helper, img, want string) {
	t.Helper()
	before := journalHeader(t, img)
	jbefore := journalBlock0(t, img)
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f})
	if err == nil {
		fs.Close()
		t.Fatal("the replay succeeded without the fast commits")
	}
	var ve *VolfsError
	if !errors.As(err, &ve) || ve.Msg != want {
		t.Fatalf("want %q, got %v", want, err)
	}
	if ve.Errno == syscall.EUCLEAN {
		t.Fatalf("a final refusal: %v", err)
	}
	if after := journalHeader(t, img); after != before {
		t.Fatalf("the failed replay changed the journal:\nbefore %s\nafter  %s", before, after)
	}
	if !bytes.Equal(journalBlock0(t, img), jbefore) {
		t.Fatal("the failed replay rewrote the journal superblock")
	}
}

// journalBlock0 is the journal's superblock block.
func journalBlock0(t *testing.T, img string) []byte {
	t.Helper()
	j := openTestJournal(t, img)
	defer j.close()
	return j.read(0)
}

// tearFirstFastCommit flips a byte of the first fast commit's tail
// checksum: the fsync that wrote it never finished.
func tearFirstFastCommit(t *testing.T, img string) {
	t.Helper()
	j := openTestJournal(t, img)
	defer j.close()
	nfc := be32(j.read(0)[0x54:])
	if nfc == 0 {
		nfc = 256
	}
	fcFirst := j.maxlen - nfc + 1
	blk := j.read(fcFirst)
	for off := 0; off+4 <= len(blk); {
		tag, n := int(blk[off])|int(blk[off+1])<<8, int(blk[off+2])|int(blk[off+3])<<8
		if tag == 8 { // tail: tid, crc
			blk[off+8] ^= 0xff
			j.block(fcFirst, blk)
			return
		}
		if tag == 0 {
			break
		}
		off += 4 + n
	}
	t.Fatal("no fast-commit tail in the cut")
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

// Journals a guest can write that no kernel would: each must fail the replay
// by name, and none may hang it (only the helper's CPU and wall limits did).
// They are made on an empty image (pt-volfs mkfs) by rewriting its journal.
// Needs root, e2fsprogs and PT_VOLFS_TEST_HELPER.
func TestJournalReplayRefusesHostileJournals(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Geteuid() != 0 {
		t.Skip("needs root and PT_VOLFS_TEST_HELPER")
	}
	const seq = 7
	cases := []struct {
		name string
		make func(j *testJournal)
		want string // "" = the replay succeeds
	}{
		{"descriptors without a commit around the wrap", func(j *testJournal) {
			j.sb(func(sb []byte) { put32(sb[28:], j.first) })
			for b := j.first; b < j.maxlen; b++ {
				j.block(b, j.desc(seq, 100))
			}
		}, "journal replay: the log is longer than the journal"},
		{"fast-commit area longer than the journal, s_first inside it", func(j *testJournal) {
			j.sb(func(sb []byte) {
				put32(sb[40:], 0x20)          // fast commit
				put32(sb[0x54:], j.maxlen+10) // s_num_fc_blks
				put32(sb[20:], j.maxlen-5)    // s_first
				put32(sb[28:], j.maxlen-5)    // s_start
			})
		}, "journal replay: the journal is too short"},
		{"revoke count past the block in a committed transaction", func(j *testJournal) {
			j.block(1, j.revoke(seq, j.bs+100))
			j.block(2, j.hdr(2, seq))
		}, "journal replay: a revoke block is malformed"},
		{"revoke count past the block in the uncommitted tail", func(j *testJournal) {
			j.block(1, j.hdr(2, seq))
			j.block(2, j.revoke(seq+1, j.bs+100))
		}, ""},
		{"a hole in the journal inside the log", func(j *testJournal) {
			j.block(1, j.desc(seq, 100))
			j.block(3, j.desc(seq, 101))
			j.block(5, j.desc(seq, 102))
			j.block(7, j.hdr(2, seq))
			j.punch(5)
		}, "journal replay: a log block is not in the journal"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			img := filepath.Join(t.TempDir(), "img")
			if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(32<<20), "--out", img).CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v\n%s", err, out)
			}
			j := openTestJournal(t, img)
			j.sb(func(sb []byte) {
				put32(sb[24:], seq)
				put32(sb[28:], 1)
				put32(sb[36:], 0) // no checksums: these journals are about structure
				put32(sb[40:], 0)
				put32(sb[44:], 0)
			})
			c.make(j)
			j.close()
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, ReplayJournal: true, CPUSeconds: 20}, fileIO{f})
			if err == nil {
				fs.Close()
			}
			switch {
			case c.want == "" && err != nil:
				t.Fatalf("the replay failed: %v", err)
			case c.want != "" && err == nil:
				t.Fatalf("the replay succeeded; want %q", c.want)
			case c.want != "" && !strings.Contains(err.Error(), c.want):
				t.Fatalf("want %q, got %v", c.want, err)
			}
		})
	}
}

// testJournal rewrites the journal of an unmounted image through its block
// map (debugfs).
type testJournal struct {
	t             *testing.T
	img           string
	f             *os.File
	bs            uint32
	first, maxlen uint32
	phys          []int64
}

func openTestJournal(t *testing.T, img string) *testJournal {
	t.Helper()
	out, err := exec.Command("debugfs", "-R", "blocks <8>", img).Output()
	if err != nil {
		t.Fatalf("debugfs blocks: %v", err)
	}
	j := &testJournal{t: t, img: img, bs: 4096}
	for _, w := range strings.Fields(string(out)) {
		var b int64
		fmt.Sscan(w, &b)
		j.phys = append(j.phys, b)
	}
	if j.f, err = os.OpenFile(img, os.O_RDWR, 0); err != nil {
		t.Fatal(err)
	}
	sb := j.read(0)
	if be32(sb[0:]) != 0xc03b3998 || be32(sb[12:]) != j.bs {
		t.Fatal("no 4 KiB journal superblock")
	}
	j.maxlen, j.first = be32(sb[16:]), be32(sb[20:])
	return j
}

func (j *testJournal) read(b uint32) []byte {
	p := make([]byte, j.bs)
	if _, err := j.f.ReadAt(p, j.phys[b]*int64(j.bs)); err != nil {
		j.t.Fatal(err)
	}
	return p
}

func (j *testJournal) block(b uint32, p []byte) {
	if _, err := j.f.WriteAt(p, j.phys[b]*int64(j.bs)); err != nil {
		j.t.Fatal(err)
	}
}

func (j *testJournal) sb(edit func([]byte)) {
	sb := j.read(0)
	edit(sb)
	j.block(0, sb)
}

func (j *testJournal) hdr(typ, seq uint32) []byte {
	p := make([]byte, j.bs)
	put32(p[0:], 0xc03b3998)
	put32(p[4:], typ)
	put32(p[8:], seq)
	return p
}

// desc is a descriptor for one block (8-byte tags: no 64bit, no checksums).
func (j *testJournal) desc(seq, target uint32) []byte {
	p := j.hdr(1, seq)
	put32(p[12:], target)
	p[18], p[19] = 0, 2|8 // same uuid, last tag
	return p
}

func (j *testJournal) revoke(seq, count uint32) []byte {
	p := j.hdr(5, seq)
	put32(p[12:], count)
	return p
}

// punch unmaps journal block b, leaving a hole in the journal inode.
func (j *testJournal) punch(b uint32) {
	j.f.Sync()
	if out, err := exec.Command("debugfs", "-w", "-R", fmt.Sprintf("punch <8> %d %d", b, b), j.img).CombinedOutput(); err != nil {
		j.t.Fatalf("debugfs punch: %v\n%s", err, out)
	}
}

func (j *testJournal) close() { j.f.Close() }

func be32(p []byte) uint32 {
	return uint32(p[0])<<24 | uint32(p[1])<<16 | uint32(p[2])<<8 | uint32(p[3])
}
func put32(p []byte, v uint32) {
	p[0], p[1], p[2], p[3] = byte(v>>24), byte(v>>16), byte(v>>8), byte(v)
}

// journalField is the value of one dumpe2fs -h line.
func journalField(t *testing.T, img, key string) string {
	t.Helper()
	out, _ := exec.Command("dumpe2fs", "-h", img).CombinedOutput()
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, key) {
			return strings.TrimSpace(strings.TrimPrefix(l, key))
		}
	}
	return ""
}
