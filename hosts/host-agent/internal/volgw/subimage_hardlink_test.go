package volgw

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func debugfs(t *testing.T, img string, cmds ...string) string {
	t.Helper()
	cmd := exec.Command("debugfs", "-w", "-f", "-", img)
	cmd.Stdin = strings.NewReader(strings.Join(cmds, "\n") + "\n")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("debugfs %v: %v %s", cmds, err, out)
	}
	return string(out)
}

// rawCommit commits the ext4 image file at raw: indexed whole when base is
// nil, else as a mount commits, from the fs blocks that differ from prev.
func rawCommit(r *mergeRig, raw string, prev []byte, base *volimg.CommitRef) (volimg.CommitRef, []byte) {
	b, err := os.ReadFile(raw)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, volimg.NewEmptyMap(int64(len(b)), volimg.FSInfo{Type: "ext4", BlockSize: 4096}), 4<<30)
	_, err = img.WriteAt(b, 0)
	r.must(err)
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper}, img)
	r.must(err)
	defer fs.Kill()
	id := r.commitID()
	var idx *volimg.Index
	if base == nil {
		ops, err := volimg.FullIndex(r.ctx, fs, volimg.VidOf(id))
		r.must(err)
		idx, err = volimg.WriteIndex(r.ctx, r.st, r.org, nil, ops)
		r.must(err)
	} else {
		var dirty []uint64
		for off := 0; off < len(b); off += 4096 {
			if string(b[off:off+4096]) != string(prev[off:off+4096]) {
				dirty = append(dirty, uint64(off/4096))
			}
		}
		bidx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, *base)
		r.must(err)
		ops, _, err := volimg.BuildDelta(r.ctx, fs, bidx, dirty, id)
		r.must(err)
		idx, err = volimg.WriteIndex(r.ctx, r.st, r.org, bidx, ops)
		r.must(err)
	}
	fs.Kill()
	return r.publish(img, id, idx), b
}

// A file with one name inside the folder and one outside, written in place
// through the outside name: the commit re-indexes every name of the inode,
// so the folder no longer compares the same and its image is not reused.
func TestHardlinkWriteOutsideTheFolderChangesItsInsideName(t *testing.T) {
	r := newMergeRig(t, 0)
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	dir := t.TempDir()
	raw := filepath.Join(dir, "img")
	if out, err := exec.Command(r.helper, "mkfs", "--size", fmt.Sprint(64<<20), "--out", raw).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	data := filepath.Join(dir, "data")
	r.must(os.WriteFile(data, benchBytes(1, 10000), 0o644))
	debugfs(t, raw, "mkdir a", "mkdir b", "write "+data+" a/x", "ln a/x b/y", "sif a/x links_count 2", "write "+data+" b/z")
	p, prev := rawCommit(r, raw, nil, nil)

	out := debugfs(t, raw, "bmap b/y 0")
	var blk int64
	for _, l := range strings.Split(out, "\n") {
		if n, err := strconv.ParseInt(strings.TrimSpace(l), 10, 64); err == nil && n > 0 {
			blk = n
		}
	}
	if blk == 0 {
		t.Fatalf("no block for b/y: %s", out)
	}
	f, err := os.OpenFile(raw, os.O_RDWR, 0)
	r.must(err)
	_, err = f.WriteAt(benchBytes(2, 4096), blk*4096)
	r.must(err)
	r.must(f.Close())
	// What the kernel does on that write: the inode's times move.
	debugfs(t, raw, "sif b/y mtime @1800000000", "sif b/y ctime @1800000000")
	h, _ := rawCommit(r, raw, prev, &p)

	pIdx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, p)
	r.must(err)
	hIdx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, h)
	r.must(err)
	for _, name := range []string{"a/x", "b/y"} {
		pe, ok, err := pIdx.Lookup(r.ctx, name)
		r.must(err)
		he, ok2, err := hIdx.Lookup(r.ctx, name)
		r.must(err)
		if !ok || !ok2 || pe.Nlink != 2 {
			t.Fatalf("%s: before %v after %v nlink %d", name, ok, ok2, pe.Nlink)
		}
		if pe.Vid == he.Vid || pe.SameContent(he) {
			t.Fatalf("%s did not change in the commit (vid %x -> %x)", name, pe.Vid, he.Vid)
		}
	}
	same, _, err := volimg.SubtreeSame(r.ctx, pIdx, hIdx, "a")
	r.must(err)
	if same {
		t.Fatal("folder a compares the same after its file was written through another name")
	}
}
