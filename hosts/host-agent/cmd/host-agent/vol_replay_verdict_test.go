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
// last fsyncs are missing. PT_VOLFS_TEST_HELPER names the helper (skipped
// without it and debugfs).
func TestVolJournalLostFastCommitsIsNotAnError(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skipf("debugfs: %v", err)
	}
	for _, torn := range []bool{false, true} {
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
		f, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		sc, err := vold.NewScratch(fileView{f, 0}, filepath.Join(dir, "scratch"), 0)
		if err != nil {
			t.Fatal(err)
		}
		err = volJournal{}.Replay(context.Background(), sc, helper)
		lost := sc.FastCommitsLost()
		sc.Remove()
		f.Close()
		if err != nil {
			t.Fatalf("torn=%t: the replay failed: %v", torn, err)
		}
		if !lost {
			t.Fatalf("torn=%t: the replay did not say the fast commits are lost", torn)
		}
	}
}

// tearFirstFastCommit flips a byte of the first fast commit's tail checksum
// (the area starts one block past s_maxlen - s_num_fc_blks).
func tearFirstFastCommit(t *testing.T, img string) {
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
	at := phys(maxlen - nfc + 1)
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
