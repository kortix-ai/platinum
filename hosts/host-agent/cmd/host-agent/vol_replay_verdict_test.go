package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// Only the helper's own refusal of the journal, and a replay larger than
// the scratch, are final; everything that can go away is retried.
func TestVolReplayVerdict(t *testing.T) {
	ctx := context.Background()
	refused := &volimg.VolfsError{Errno: syscall.EIO, Op: "replay", Msg: "Bad magic number in super-block"}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	for _, c := range []struct {
		name  string
		ctx   context.Context
		err   error
		ioErr error
		final bool
	}{
		{"the helper refuses the journal", ctx, refused, nil, true},
		{"wrapped", ctx, fmt.Errorf("start: %w", refused), nil, true},
		{"too large for the scratch", ctx, refused, vold.ErrReplayTooLarge, true},
		{"an image read failed under it", ctx, refused, errors.New("s3: 503"), false},
		{"the helper is out of memory", ctx, &volimg.VolfsError{Errno: syscall.ENOMEM, Op: "replay"}, nil, false},
		{"the open after the replay", ctx, &volimg.VolfsError{Errno: syscall.EIO, Op: "open"}, nil, false},
		{"the helper died", ctx, errors.New("volfs replay: helper gone: EOF"), nil, false},
		{"the helper is missing", ctx, errors.New("volfs: start /usr/local/bin/pt-volfs: no such file or directory"), nil, false},
		{"the commit's deadline", cancelled, refused, nil, false},
	} {
		got := volReplayVerdict(c.ctx, c.err, c.ioErr)
		if errors.Is(got, vold.ErrJournalUnreplayable) != c.final {
			t.Errorf("%s: %v, final = %v, want %v", c.name, got, !c.final, c.final)
		}
	}
}

// fileView is an ImageView over a file.
type fileView struct{ f *os.File }

func (v fileView) ReadAt(_ context.Context, p []byte, off int64) error {
	_, err := v.f.ReadAt(p, off)
	return err
}
func (v fileView) Size() int64 { st, _ := v.f.Stat(); return st.Size() }

// The real helper on a real ext4 image whose journal superblock is
// destroyed: the replay is refused, final. The same image intact replays.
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
	replay := func() error {
		f, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		sc, err := vold.NewScratch(fileView{f}, filepath.Join(dir, "scratch"), 0)
		if err != nil {
			t.Fatal(err)
		}
		defer sc.Remove()
		return volJournal{}.Replay(context.Background(), sc, helper)
	}
	if err := replay(); err != nil {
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
	err = replay()
	if !errors.Is(err, vold.ErrJournalUnreplayable) {
		t.Fatalf("a destroyed journal superblock: %v, want final", err)
	}
	t.Logf("refused: %v", err)
}
