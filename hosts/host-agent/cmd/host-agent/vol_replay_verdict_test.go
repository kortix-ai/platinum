package main

import (
	"context"
	"encoding/binary"
	"errors"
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
// it replays. With its journal superblock destroyed (libext2fs's named
// refusal, "Bad magic number in super-block"), the replay is final; with the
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
