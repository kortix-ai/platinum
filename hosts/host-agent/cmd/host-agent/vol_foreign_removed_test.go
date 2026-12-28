package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

type layeredView struct {
	*volimg.Layered
	size int64
}

func (v layeredView) ReadAt(_ context.Context, p []byte, off int64) error {
	if _, err := v.Layered.ReadAt(p, off); err != nil && err != io.EOF {
		return err
	}
	return nil
}
func (v layeredView) Size() int64 { return v.size }

// Another mount removes files, a sync or the change log removes them in this
// sandbox too, and the volume is restored to a version that has them. The
// sandbox's next save has a file of its own in it, so it is merged. It takes
// from the volume what its own program deleted, and nothing else: on real
// images, from the records of the removals to the merge.
func TestVolSaveTakesOnlyItsOwnRemovalsFromTheVolume(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	const size, org, vol = int64(64 << 20), "org_fr", "vol_fr"
	id := func(n int) string { return fmt.Sprintf("vc_01J0000000000000000000000%d", n) }
	ctx, st := context.Background(), volimg.NewMemStore()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	raw := filepath.Join(t.TempDir(), "img")
	if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", raw).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	data, err := os.ReadFile(raw)
	must(err)
	img := volimg.NewLayered(ctx, st, org, volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: 4096}), 1<<30)
	_, err = img.WriteAt(data, 0)
	must(err)
	// save makes a commit of what change does to img, as a mount does.
	save := func(id string, base vold.CommitRef, adopt []vold.AdoptEntry, change func(fs *volimg.Volfs)) (vold.CommitRef, vold.IndexResult) {
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, img)
		must(err)
		change(fs)
		must(fs.Close())
		m, sha, _, err := img.Publish(ctx, volimg.CommitDir(org, vol, id), 16)
		must(err)
		r, err := volIndexer{st: st}.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: id, Base: base, Image: layeredView{img, size},
			Dirty: []vold.Extent{{Len: size}}, Helper: helper, Adopt: adopt, Drive: true})
		must(err)
		return vold.CommitRef{CommitID: id, ImageSha: sha, IndexSha: volimg.Sum(r.Root).String(), SizeBytes: m.Desc.SizeBytes}, r
	}
	file := func(fs *volimg.Volfs, p string) {
		_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000e9}, &volimg.BytesFile{Data: []byte(p)}, nil)
		must(err)
	}
	theirs := []string{"d", "dir/a", "dir/sub/b"}
	base, _ := save(id(1), vold.CommitRef{}, nil, func(fs *volimg.Volfs) {
		for _, d := range []string{"dir", "dir/sub", "both"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			must(err)
		}
		for _, p := range append([]string{"mine", "both/mine", "both/theirs"}, theirs...) {
			file(fs, p)
		}
	})
	vid := volimg.VidString(volimg.VidOf(id(1)))
	var records []vold.AdoptEntry
	for _, p := range append([]string{"dir", "dir/sub", "both", "both/theirs"}, theirs...) {
		records = append(records, vold.AdoptEntry{Path: p, Vid: vid, Gone: true})
	}
	side, r := save(id(2), base, records, func(fs *volimg.Volfs) {
		must(fs.Remove("mine", false))
		must(fs.Remove("both/mine", false))
		for _, p := range []string{"d", "dir", "both"} {
			must(fs.Remove(p, true))
		}
		file(fs, "own")
	})
	if r.ForeignOnly {
		t.Fatal("the save has a file of its own")
	}
	if want := []string{"both", "both/theirs/", "d/", "dir/"}; !slices.Equal(r.ForeignRemoved, want) {
		t.Errorf("the save names %q, want %q", r.ForeignRemoved, want)
	}
	job := volgw.MergeJob{JobID: "j", Side: volimgRef(side), Base: volimgRef(base), KeepBoth: true, ForeignRemoved: r.ForeignRemoved}
	gw, err := volgw.New(volgw.Config{Store: st, Helper: helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
	must(err)
	// The volume is at the version that has them all: what a restore makes.
	out, err := gw.Merge(ctx, volgw.MergeReq{VolumeID: vol, OrgID: org, Head: volimgRef(base), NewCommitID: id(3), Jobs: []volgw.MergeJob{job}})
	must(err)
	idx, err := volimg.LoadIndex(ctx, st, org, vol, volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes})
	must(err)
	var got []string
	must(idx.Walk(ctx, "", func(e *volimg.Entry) bool {
		if e.Type == volimg.TypeFile {
			got = append(got, e.Path)
		}
		return true
	}))
	want := append([]string{"both/theirs", "own"}, theirs...)
	slices.Sort(got)
	if slices.Sort(want); !slices.Equal(got, want) {
		t.Errorf("the volume has %q, want %q", got, want)
	}
}

func TestVolForeignRemovedNames(t *testing.T) {
	del := func(paths ...string) (ops []volimg.EntryOp) {
		for _, p := range paths {
			ops = append(ops, volimg.EntryOp{Del: true, Path: p})
		}
		return ops
	}
	gone := func(paths ...string) (out []vold.AdoptEntry) {
		for _, p := range paths {
			out = append(out, vold.AdoptEntry{Path: p, Gone: true})
		}
		return out
	}
	defer func(n int) { volForeignRemovedBytes = n }(volForeignRemovedBytes)
	volForeignRemovedBytes = 30 // two names of ten, each with its slash and 4 more
	for _, c := range []struct {
		name  string
		ops   []volimg.EntryOp
		adopt []vold.AdoptEntry
		want  []string
	}{
		{"none", del("a"), nil, nil},
		{"all its own", del("a"), []vold.AdoptEntry{{Path: "a", PlacedAt: 1}}, nil},
		{"a file", del("a", "b"), gone("a"), []string{"a/"}},
		{"not in the save", del("b"), gone("a"), nil},
		{"the program has made it again", []volimg.EntryOp{{Entry: &volimg.Entry{Path: "a"}}}, gone("a"), nil},
		{"a folder is one name", del("d/s/x", "d/s", "d/y", "d", "d2"), gone("d", "d/s", "d/s/x", "d/y", "d2"), []string{"d/", "d2/"}},
		{"a folder the program deleted something in", del("d", "d/s", "d/s/x", "d/s/mine", "d/y"), gone("d", "d/s", "d/s/x", "d/y"), []string{"d", "d/s", "d/s/x/", "d/y/"}},
		{"a folder with a file that stays", del("d/x"), gone("d/x"), []string{"d/x/"}},
		{"as long as allowed", del("0123456789", "1123456789", "mine"), gone("0123456789", "1123456789"), []string{"0123456789/", "1123456789/"}},
		{"longer", del("0123456789", "1123456789", "2123456789", "mine"), gone("0123456789", "1123456789", "2123456789"), []string{"/"}},
	} {
		if got := volForeignRemoved(c.ops, c.adopt); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}
