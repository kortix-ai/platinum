package volgw

import (
	"compress/gzip"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The head is what a VM that ended without a freeze leaves behind: an image a
// kernel wrote, copied while it was mounted, its journal replayed. Linux had
// not written the superblock's free totals, and every merge onto such a head
// failed ("free block count disagrees with the bitmap") until the save behind
// it was parked. It lands, and e2fsck finds nothing wrong with the result. A
// group whose own count disagrees with its bitmap is damage: that head is
// still refused.
func TestAMergeOntoAHeadSavedWithoutAFreeze(t *testing.T) {
	r := newMergeRig(t, 0)
	if _, err := exec.LookPath("debugfs"); err != nil {
		t.Skip("debugfs is not installed")
	}
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	e2fsck := func(raw string) string {
		out, err := exec.Command("e2fsck", "-fn", raw).CombinedOutput()
		if err != nil {
			t.Fatalf("e2fsck: %v\n%s", err, out)
		}
		return string(out) // exits 0 over a wrong total: its words count
	}
	cut := replayedCut(r)
	if out := e2fsck(cut); !strings.Contains(out, "Free blocks count wrong") {
		t.Fatalf("the cut's free total is not old:\n%s", out)
	}
	merge := func() (*MergeComplete, error) {
		head, _ := imageFile(r, cut)
		side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
			writeBench(r, fs, img, "theirs.txt", benchBytes(7, 300000))
		})
		return g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
			Jobs: []MergeJob{{JobID: "vj_theirs", Side: side, Base: head, KeepBoth: true}}})
	}

	out, err := merge()
	r.must(err)
	if tree := headTree(r, out); !strings.Contains(tree, "theirs.txt ") || !strings.Contains(tree, sumOf(benchBytes(7, 300000))) {
		t.Fatalf("the save is not in the merged head:\n%s", tree)
	}
	if out := e2fsck(r.file(out)); strings.Contains(out, "wrong") {
		t.Fatalf("the merged head:\n%s", out)
	}

	for _, c := range []string{"set_bg 0 free_blocks_count 1000", "set_bg 0 checksum calc"} {
		if out, err := exec.Command("debugfs", "-w", "-R", c, cut).CombinedOutput(); err != nil {
			t.Fatalf("debugfs %s: %v %s", c, err, out)
		}
	}
	if _, err := merge(); err == nil || !strings.Contains(err.Error(), "free block count disagrees with the bitmap") {
		t.Fatalf("a merge onto a head with a damaged group: %v, want it refused", err)
	}
}

// replayedCut is volimg's crash cut (testdata/jbd2/gen.sh) with its journal
// replayed, as vold saves the overlay of a VM that ended.
func replayedCut(r *mergeRig) string {
	src, err := os.Open("../volimg/testdata/jbd2/wrap.img.gz")
	r.must(err)
	defer src.Close()
	zr, err := gzip.NewReader(src)
	r.must(err)
	raw := filepath.Join(r.t.TempDir(), "cut")
	f, err := os.Create(raw)
	r.must(err)
	defer f.Close()
	_, err = io.Copy(f, zr)
	r.must(err)
	fs, err := volimg.StartVolfs(r.ctx, volimg.VolfsOptions{Helper: r.helper, ReplayJournal: true}, sizedFile{f})
	r.must(err)
	r.must(fs.Close())
	return raw
}

// sizedFile is an image in a file.
type sizedFile struct{ *os.File }

func (f sizedFile) Size() int64 {
	st, err := f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// file is a merged head's image as a file.
func (r *mergeRig) file(out *MergeComplete) string {
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes})
	r.must(err)
	b := make([]byte, m.Desc.SizeBytes)
	_, err = volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30).ReadAt(b, 0)
	r.must(err)
	raw := filepath.Join(r.t.TempDir(), "merged")
	r.must(os.WriteFile(raw, b, 0o644))
	return raw
}
