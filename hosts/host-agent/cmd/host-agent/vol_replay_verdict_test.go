package main

import (
	"compress/gzip"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// fileView is an ImageView over a file.
// failAt, when set, fails every read of that offset.
type fileView struct {
	f      *os.File
	failAt int64
}

func (v fileView) ReadAt(_ context.Context, p []byte, off int64) error {
	if v.failAt > 0 && off <= v.failAt && v.failAt < off+int64(len(p)) {
		return errors.New("s3: 503 slow down")
	}
	_, err := v.f.ReadAt(p, off)
	return err
}
func (v fileView) Size() int64 { st, _ := v.f.Stat(); return st.Size() }

// The host's replayer with the real helper, on a real ext4 image: intact,
// it replays. With its journal superblock destroyed (the helper's named
// refusal, "journal replay: the journal superblock has no journal magic";
// an older helper sent libext2fs's "Bad magic number in super-block"), the
// replay is final; with the
// image read failing under the helper, the same refusal is not.
// PT_VOLFS_TEST_HELPER names the helper (skipped without it, mkfs.ext4 and
// debugfs).
func TestVolJournalRefusedJournalIsFinal(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	for _, tool := range []string{"mkfs.ext4", "debugfs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s: %v", tool, err)
		}
	}
	dir := t.TempDir()
	img := filepath.Join(dir, "img")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "4096", img, "64M").CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	replay := func(failAt int64) error {
		f, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		sc, err := vold.NewScratch(fileView{f, failAt}, filepath.Join(dir, "scratch"), 0)
		if err != nil {
			t.Fatal(err)
		}
		defer sc.Remove()
		return volJournal{}.Replay(context.Background(), sc, helper)
	}
	if err := replay(0); err != nil {
		t.Fatalf("an intact journal: %v", err)
	}
	out, err := exec.Command("debugfs", "-R", "bmap <8> 0", img).Output()
	if err != nil {
		t.Fatalf("debugfs: %v", err)
	}
	blk, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
	if err != nil || blk <= 0 {
		t.Fatalf("journal block %q: %v", out, err)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	var junk [4]byte
	binary.BigEndian.PutUint32(junk[:], 0xdeadbeef)
	if _, err := f.WriteAt(junk[:], blk*4096); err != nil {
		t.Fatal(err)
	}
	f.Close()
	err = replay(0)
	if !errors.Is(err, vold.ErrJournalUnreplayable) {
		t.Fatalf("a destroyed journal superblock: %v, want final", err)
	}
	t.Logf("refused: %v", err)
	if err := replay(blk * 4096); err == nil || errors.Is(err, vold.ErrJournalUnreplayable) {
		t.Fatalf("a replay whose image read failed: %v, want it retried", err)
	}
}

// Fast commits the replay leaves out are not a failure: on a crash cut a
// kernel wrote (with fast commits after its last full commit, and with the
// first of them torn) the replay succeeds and the scratch says the guest's
// last fsyncs are missing. A read of the fast-commit area the host fails is
// neither: it is retried. PT_VOLFS_TEST_HELPER names the helper (skipped
// without it and debugfs).
func TestVolJournalLostFastCommitsIsNotAnError(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skipf("debugfs: %v", err)
	}
	for _, c := range []string{"plain", "torn", "host read fails"} {
		torn := c == "torn"
		dir := t.TempDir()
		img := filepath.Join(dir, "img")
		gz, err := os.Open("../../internal/volimg/testdata/jbd2/fc.img.gz")
		if err != nil {
			t.Fatal(err)
		}
		zr, err := gzip.NewReader(gz)
		if err != nil {
			t.Fatal(err)
		}
		out, err := os.Create(img)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.Copy(out, zr); err != nil {
			t.Fatal(err)
		}
		out.Close()
		gz.Close()
		if torn {
			tearFirstFastCommit(t, img)
		}
		var failAt int64
		if c == "host read fails" {
			failAt = fastCommitAreaAt(t, img)
		}
		f, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		sc, err := vold.NewScratch(fileView{f, failAt}, filepath.Join(dir, "scratch"), 0)
		if err != nil {
			t.Fatal(err)
		}
		err = volJournal{}.Replay(context.Background(), sc, helper)
		lost := sc.FastCommitsLost()
		sc.Remove()
		f.Close()
		if failAt > 0 {
			if err == nil || errors.Is(err, vold.ErrJournalUnreplayable) {
				t.Fatalf("%s: %v, want it retried", c, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: the replay failed: %v", c, err)
		}
		if !lost {
			t.Fatalf("%s: the replay did not say the fast commits are lost", c)
		}
	}
}

// fastCommitAreaAt is the image offset of the fast-commit area's first block
// (one block past s_maxlen - s_num_fc_blks).
func fastCommitAreaAt(t *testing.T, img string) int64 {
	t.Helper()
	phys := func(lblk uint32) int64 {
		out, err := exec.Command("debugfs", "-R", "bmap <8> "+strconv.Itoa(int(lblk)), img).Output()
		if err != nil {
			t.Fatalf("debugfs: %v", err)
		}
		b, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
		if err != nil {
			t.Fatalf("bmap %q: %v", out, err)
		}
		return b * 4096
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sb := make([]byte, 4096)
	if _, err := f.ReadAt(sb, phys(0)); err != nil {
		t.Fatal(err)
	}
	maxlen, nfc := binary.BigEndian.Uint32(sb[16:]), binary.BigEndian.Uint32(sb[0x54:])
	if nfc == 0 {
		nfc = 256
	}
	return phys(maxlen - nfc + 1)
}

// tearFirstFastCommit flips a byte of the first fast commit's tail checksum.
func tearFirstFastCommit(t *testing.T, img string) {
	t.Helper()
	at := fastCommitAreaAt(t, img)
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	blk := make([]byte, 4096)
	if _, err := f.ReadAt(blk, at); err != nil {
		t.Fatal(err)
	}
	for off := 0; off+4 <= len(blk); {
		tag, n := binary.LittleEndian.Uint16(blk[off:]), int(binary.LittleEndian.Uint16(blk[off+2:]))
		if tag == 8 {
			blk[off+8] ^= 0xff
			if _, err := f.WriteAt(blk, at); err != nil {
				t.Fatal(err)
			}
			return
		}
		if tag == 0 {
			break
		}
		off += 4 + n
	}
	t.Fatal("no fast-commit tail")
}

// osImage is a volimg.ImageIO over a file.
type osImage struct{ f *os.File }

func (x osImage) ReadAt(p []byte, off int64) (int, error)  { return x.f.ReadAt(p, off) }
func (x osImage) WriteAt(p []byte, off int64) (int, error) { return x.f.WriteAt(p, off) }
func (x osImage) Size() int64 {
	st, err := x.f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// Each superblock libext2fs refuses, as the real helper reports it, is a
// final verdict (vold.ReplayVerdict's replayRefusals), except an unsupported
// feature, which is the helper's library and not the image: retried. The
// replay's own open meets the ones it checks; a writable open meets the two
// only a writer does (unknown read-only features, a bad superblock checksum).
// PT_VOLFS_TEST_HELPER names the helper (skipped without it and mkfs.ext4).
func TestVolJournalSuperblockRefusals(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skipf("mkfs.ext4: %v", err)
	}
	const sb = 1024 // the primary superblock's offset
	put32 := func(p []byte, v uint32) { binary.LittleEndian.PutUint32(p, v) }
	cases := []struct {
		want     string
		features string
		rw       bool
		final    bool
		edit     func(p []byte) // the superblock's 1024 bytes
	}{
		{"Bad magic number in super-block", "metadata_csum", false, true, func(p []byte) { p[0x38], p[0x39] = 0, 0 }},
		{"Filesystem revision too high", "metadata_csum", false, true, func(p []byte) { put32(p[0x4c:], 7) }},
		{"The ext2 superblock is corrupt", "metadata_csum", false, true, func(p []byte) { put32(p[0x18:], 20) }},
		{"Filesystem has unsupported feature(s)", "metadata_csum", false, false, func(p []byte) { put32(p[0x60:], binary.LittleEndian.Uint32(p[0x60:])|1<<30) }},
		{"Filesystem has unsupported read-only feature(s)", "^metadata_csum", true, false, func(p []byte) { put32(p[0x64:], binary.LittleEndian.Uint32(p[0x64:])|1<<30) }},
		{"Superblock checksum does not match superblock", "metadata_csum", true, true, func(p []byte) { p[0x34]++ }},
	}
	for _, c := range cases {
		t.Run(c.want, func(t *testing.T) {
			dir := t.TempDir()
			img := filepath.Join(dir, "img")
			if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-b", "4096", "-O", c.features, img, "64M").CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v %s", err, out)
			}
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			p := make([]byte, 1024)
			if _, err := f.ReadAt(p, sb); err != nil {
				t.Fatal(err)
			}
			c.edit(p)
			if _, err := f.WriteAt(p, sb); err != nil {
				t.Fatal(err)
			}
			var refused error
			if c.rw {
				fs, err := volimg.StartVolfs(context.Background(), volimg.VolfsOptions{Helper: helper, RW: true}, osImage{f})
				if err == nil {
					fs.Close()
				}
				refused = err
			} else {
				sc, err := vold.NewScratch(fileView{f, 0}, filepath.Join(dir, "scratch"), 0)
				if err != nil {
					t.Fatal(err)
				}
				refused = volJournal{}.Replay(context.Background(), sc, helper)
				sc.Remove()
			}
			f.Close()
			if refused == nil || !strings.Contains(refused.Error(), c.want) {
				t.Fatalf("the helper answered %v, want %q", refused, c.want)
			}
			if c.rw {
				refused = vold.ReplayVerdict(context.Background(), refused, nil)
			}
			if errors.Is(refused, vold.ErrJournalUnreplayable) != c.final {
				t.Fatalf("%v: final=%t, want %t", refused, !c.final, c.final)
			}
		})
	}
}
