package volgw

import (
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A folder under the sub_path cap whose build copies up more than the
// gateway's scratch budget is derived anyway: past the budget the copied-up
// blocks are stored early. prod 2026-11-01: a 100 GiB volume's folder of
// media under the 10 GiB cap failed every build at the 2 GiB scratch budget
// ("scratch image over budget"), and the control plane asked again every
// ~45 s.
func TestSubImageOfAFolderOverTheScratchBudget(t *testing.T) {
	r := newMergeRig(t, 0)
	files := map[string][]byte{}
	head := r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, d := range []string{"keep", "other"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
		}
		for d := 0; d < 4; d++ {
			dir := fmt.Sprintf("keep/d%02d", d)
			_, err := fs.Mkdir(dir, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < 120; i++ {
				p := fmt.Sprintf("%s/f%04d", dir, i)
				files[p] = benchBytes(d*10000+i, 20000+(i%13)*3000)
				writeBench(r, fs, img, p, files[p])
			}
		}
		writeBench(r, fs, img, "other/x", benchBytes(7, 5000))
	})
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, ScratchLimit: 4 * volimg.BlockSize})
	r.must(err)
	_, err = g.MkEmpty(r.ctx, 1)
	r.must(err)
	res, err := g.SubImage(r.ctx, SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: head, SubPath: "keep", MaxBytes: 1 << 30})
	if err != nil {
		t.Fatalf("a folder under the cap did not derive: %v", err)
	}
	ref := volimg.CommitRef{CommitID: head.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: "keep"}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	got := 0
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		if e.Type != volimg.TypeFile {
			return true
		}
		want, ok := files["keep/"+e.Path]
		if !ok {
			t.Errorf("derived image holds %s, which is not under the folder", e.Path)
			return true
		}
		buf := make([]byte, e.Size)
		_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(buf, 0)
		r.must(err)
		if volimg.Sum(buf) != volimg.Sum(want) {
			t.Errorf("%s differs in the derived image", e.Path)
		}
		got++
		return true
	}))
	if got != len(files) {
		t.Fatalf("derived image holds %d of the folder's %d files", got, len(files))
	}
}

// Over the cap is a refusal (422 sub_path_too_large) found by the walk, before
// any build: the control plane treats it as final for this commit.
func TestSubImageOverTheCapIsRefusedBeforeBuilding(t *testing.T) {
	r := newMergeRig(t, 0)
	head := r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("keep", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "keep/a", benchBytes(1, 300000))
		writeBench(r, fs, img, "keep/b", benchBytes(2, 300000))
	})
	// No empty image: a build would fail on it, a refusal never gets there.
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	_, err = g.SubImage(r.ctx, SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: head, SubPath: "keep", MaxBytes: 500000})
	res, ok := ErrorResult(err)
	if !ok || res["code"] != "sub_path_too_large" {
		t.Fatalf("over the cap: %v, want sub_path_too_large", err)
	}
}
