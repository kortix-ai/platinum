package volimg

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// slowIO serves the helper's image frames late, the way a busy gateway's
// serveImage goroutine can run behind the replies.
type slowIO struct {
	fileIO
	delay atomic.Int64
}

func (x *slowIO) WriteAt(p []byte, off int64) (int, error) {
	if d := x.delay.Load(); d > 0 {
		time.Sleep(time.Duration(d))
	}
	return x.fileIO.WriteAt(p, off)
}

// A merge writes a file's bytes straight into the scratch image (fillFile)
// right after pt-volfs answers its create. The helper's own image writes
// carry no reply, so an extent block of a file removed just before could
// still be on its way, and land on a data block the create reused: the new
// file then held an old extent leaf where 4 KiB of its bytes belong (seen on
// a head image of the drive torture). Every image write of an op must be in
// the image before its reply. Needs PT_VOLFS_TEST_HELPER and mke2fs.
func TestVolfsOpsWritesLandBeforeTheReply(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	dir := t.TempDir()
	img := filepath.Join(dir, "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sio := &slowIO{fileIO: fileIO{f}}
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: helper, RW: true}, sio)
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	a := Attrs{Mode: 0o644}
	// One block per run, each at another phase of its MiB: one extent each,
	// more than the inode holds, so the file gets an extent leaf block.
	var runs []AllocRun
	for i := uint64(0); i < 8; i++ {
		runs = append(runs, AllocRun{LBlk: i, NBlk: 1, Phase: uint32(17 + 29*i)})
	}
	old, err := fs.Create("f", a, 8*FSBlockSize, runs)
	if err != nil {
		t.Fatal(err)
	}
	if len(old.Extents) <= 4 {
		t.Fatalf("old file has %d extents; the test needs an extent leaf block", len(old.Extents))
	}
	if err := fs.Flush(); err != nil {
		t.Fatal(err)
	}
	st, err := fs.StatFS()
	if err != nil {
		t.Fatal(err)
	}

	// From here the helper's writes reach the image late.
	sio.delay.Store(int64(20 * time.Millisecond))
	if err := fs.Remove("f", false); err != nil {
		t.Fatal(err)
	}
	// The new file takes almost every free block, the old leaf among them.
	nblk := uint64(st.FreeBlocks) + 8 - 64
	e, err := fs.Create("f", a, nblk*FSBlockSize, []AllocRun{{LBlk: 0, NBlk: nblk, Phase: NoPhase}})
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, nblk*FSBlockSize)
	for i := range want {
		want[i] = byte(i/FSBlockSize) ^ 0x5a
	}
	for _, x := range e.Extents {
		if _, err := f.WriteAt(want[x.FileOff:x.FileOff+x.Len], int64(x.ImageOff)); err != nil {
			t.Fatal(err)
		}
	}
	sio.delay.Store(0)
	if err := fs.Flush(); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, len(want))
	for _, x := range e.Extents {
		if _, err := f.ReadAt(got[x.FileOff:x.FileOff+x.Len], int64(x.ImageOff)); err != nil {
			t.Fatal(err)
		}
	}
	for off := 0; off < len(want); off += FSBlockSize {
		if !bytes.Equal(got[off:off+FSBlockSize], want[off:off+FSBlockSize]) {
			t.Fatalf("file block %d holds %x..., not the bytes written after the create: a helper write landed after its op's reply", off/FSBlockSize, got[off:off+16])
		}
	}
}
