package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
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
//
// What the control plane does between the two is in foreignRemoved.json: the
// saves say that here, and commits.int.test.ts makes those jobs of them.
func TestVolSaveTakesOnlyItsOwnRemovalsFromTheVolume(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	var cases []struct {
		Name  string
		Saves []struct {
			ID, Base string
			Stats    vold.CommitStats
		}
		Jobs []volgw.MergeJob
	}
	raw, err := os.ReadFile("../../../../apps/api/src/vol/testdata/foreignRemoved.json")
	must(err)
	must(json.Unmarshal(raw, &cases))

	const size, org, vol = int64(64 << 20), "org_fr", "vol_fr"
	id := func(n int) string { return fmt.Sprintf("vc_01J0000000000000000000000%d", n) }
	vid := func(n int) string { return volimg.VidString(volimg.VidOf(id(n))) }
	ctx, st := context.Background(), volimg.NewMemStore()
	refs := map[string]vold.CommitRef{}
	// save makes commit id of what change does to the image of base, as a mount
	// does with these records.
	save := func(id, base string, adopt []vold.AdoptEntry, change func(fs *volimg.Volfs, img *volimg.Layered)) vold.IndexResult {
		from := volimg.NewEmptyMap(size, volimg.FSInfo{Type: "ext4", BlockSize: 4096})
		if base != "" {
			from, err = volimg.LoadImage(ctx, st, org, vol, volimgRef(refs[base]))
			must(err)
		}
		img, was := volimg.NewLayered(ctx, st, org, from, 1<<30), volimg.NewLayered(ctx, st, org, from, 1<<30)
		if base == "" {
			mkfs := filepath.Join(t.TempDir(), "img")
			if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", mkfs).CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v %s", err, out)
			}
			data, err := os.ReadFile(mkfs)
			must(err)
			_, err = img.WriteAt(data, 0)
			must(err)
		}
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, img)
		must(err)
		change(fs, img)
		must(fs.Close())
		var dirty []vold.Extent
		a, b := make([]byte, 4096), make([]byte, 4096)
		for off := int64(0); off < size; off += 4096 {
			must(layeredView{img, size}.ReadAt(ctx, a, off))
			must(layeredView{was, size}.ReadAt(ctx, b, off))
			if !bytes.Equal(a, b) {
				dirty = append(dirty, vold.Extent{Off: off, Len: 4096})
			}
		}
		m, sha, _, err := img.Publish(ctx, volimg.CommitDir(org, vol, id), 16)
		must(err)
		// The daemon has the records from JSON.
		records, err := json.Marshal(adopt)
		must(err)
		must(json.Unmarshal(records, &adopt))
		r, err := volIndexer{st: st}.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: id, Base: refs[base], Image: layeredView{img, size},
			Dirty: dirty, Helper: helper, Adopt: adopt, Drive: true})
		must(err)
		refs[id] = vold.CommitRef{CommitID: id, ImageSha: sha, IndexSha: volimg.Sum(r.Root).String(), SizeBytes: m.Desc.SizeBytes}
		return r
	}
	file := func(fs *volimg.Volfs, img *volimg.Layered, paths ...string) {
		for _, p := range paths {
			_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000e9}, &volimg.BytesFile{Data: []byte(p)}, nil)
			must(err)
		}
	}
	files := []string{"mine", "both/mine", "both/theirs", "d", "dir/a", "dir/sub/b", "e", "bad\xff", "bad\uFFFD", "x.db"}
	save(id(1), "", nil, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, d := range []string{"dir", "dir/sub", "both"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			must(err)
		}
		file(fs, img, files...)
	})
	// What the volume is restored to: that version, and two files of another
	// mount that a sync brings here before the saves below.
	save(id(9), id(1), nil, func(fs *volimg.Volfs, img *volimg.Layered) { file(fs, img, "copy", "copy2") })
	gone := func(paths ...string) (out []vold.AdoptEntry) {
		for _, p := range paths {
			out = append(out, vold.AdoptEntry{Path: p, Vid: vid(1), Gone: true})
		}
		return out
	}
	copied := func(p string) vold.AdoptEntry { return vold.AdoptEntry{Path: p, Vid: vid(9), Size: 4, PlacedAt: 1} }
	remove := func(fs *volimg.Volfs, paths ...string) {
		for _, p := range paths {
			must(fs.Remove(p, true))
		}
	}
	saves := map[string]struct {
		records []vold.AdoptEntry
		change  func(fs *volimg.Volfs, img *volimg.Layered)
	}{
		id(2): {append(gone("both", "both/theirs", "d", "dir", "dir/a", "dir/sub", "dir/sub/b"), copied("copy")), func(fs *volimg.Volfs, img *volimg.Layered) {
			remove(fs, "mine", "both/mine", "both", "d", "dir")
			file(fs, img, "own")
		}},
		id(3): {append(gone("e"), copied("copy2")), func(fs *volimg.Volfs, img *volimg.Layered) {
			remove(fs, "e")
			file(fs, img, "own2")
		}},
		id(5): {gone("bad\xff"), func(fs *volimg.Volfs, img *volimg.Layered) {
			remove(fs, "bad\xff", "bad\uFFFD", "mine")
			file(fs, img, "own")
		}},
		id(6): {nil, func(fs *volimg.Volfs, img *volimg.Layered) { file(fs, img, "x.db-wal") }},
		id(7): {gone("x.db"), func(fs *volimg.Volfs, img *volimg.Layered) {
			remove(fs, "x.db")
			file(fs, img, "own")
		}},
	}
	// What the volume has then, besides files: what the program deleted is not
	// there (-), what it made is.
	want := [][]string{
		{"-mine", "-both/mine", "-copy", "own"},
		{"-mine", "-both/mine", "-copy", "own"}, // own2 was merged before the restore, which took it out
		{"-mine", "own"},                        // bad\uFFFD, which the program deleted, is back once: the names cannot say which of the two it was
		{"x.db-wal", "own"},
	}
	for i, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			for _, s := range c.Saves {
				if s.Stats.ResubmitOf != "" { // a copy of the image that the mount has
					last := refs[c.Saves[len(c.Saves)-2].ID]
					for _, name := range []string{"image.json", "index.bin"} {
						b, err := st.GetFile(ctx, volimg.CommitDir(org, vol, last.CommitID)+"/"+name)
						must(err)
						must(st.PutFile(ctx, volimg.CommitDir(org, vol, s.ID)+"/"+name, b))
					}
					last.CommitID = s.ID
					refs[s.ID] = last
					continue
				}
				r := save(s.ID, s.Base, saves[s.ID].records, saves[s.ID].change)
				if r.ForeignOnly {
					t.Fatalf("save %s has a file of its own", s.ID)
				}
				if got := (vold.CommitStats{RemovedCopies: r.Removed, ForeignRemoved: r.ForeignRemoved}); !reflect.DeepEqual(got, s.Stats) {
					t.Errorf("save %s says %+v, want %+v", s.ID, got, s.Stats)
				}
			}
			for i := range c.Jobs {
				j := &c.Jobs[i]
				j.JobID, j.KeepBoth = fmt.Sprint(i), true
				j.Side, j.Base = volimgRef(refs[j.Side.CommitID]), volimgRef(refs[j.Base.CommitID])
			}
			gw, err := volgw.New(volgw.Config{Store: st, Helper: helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			must(err)
			t.Cleanup(gw.WaitAudits)
			out, err := gw.Merge(ctx, volgw.MergeReq{VolumeID: vol, OrgID: org, Head: volimgRef(refs[id(9)]), NewCommitID: id(8), Jobs: c.Jobs})
			must(err)
			idx, err := volimg.LoadIndex(ctx, st, org, vol, volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes})
			must(err)
			has := map[string]bool{}
			must(idx.Walk(ctx, "", func(e *volimg.Entry) bool {
				if e.Type == volimg.TypeFile {
					has[e.Path] = true
				}
				return true
			}))
			expect := map[string]bool{"copy": true, "copy2": true}
			for _, p := range files {
				expect[p] = true
			}
			for _, p := range want[i] {
				if name, ok := strings.CutPrefix(p, "-"); ok {
					delete(expect, name)
				} else {
					expect[p] = true
				}
			}
			if !maps.Equal(has, expect) {
				t.Errorf("the volume has %q, want %q", slices.Sorted(maps.Keys(has)), slices.Sorted(maps.Keys(expect)))
			}
		})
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
		{"a name that is not UTF-8", del("bad\xff", "mine"), gone("bad\uFFFD"), []string{"bad\uFFFD/"}},
		{"a name that can be of another file", del("bad\uFFFD", "bad\xff", "mine"), gone("bad\uFFFD"), []string{"bad\uFFFD/"}},
		{"in a folder whose name is not UTF-8", del("d\xff", "d\xff/x", "d\xff/mine"), gone("d\uFFFD", "d\uFFFD/x"), []string{"d\uFFFD", "d\uFFFD/x/"}},
		{"such a name of its own", del("a", "bad\xff"), gone("a"), []string{"a/"}},
		{"as long as allowed", del("0123456789", "1123456789", "mine"), gone("0123456789", "1123456789"), []string{"0123456789/", "1123456789/"}},
		{"longer", del("0123456789", "1123456789", "2123456789", "mine"), gone("0123456789", "1123456789", "2123456789"), []string{"/"}},
	} {
		if got := volForeignRemoved(c.ops, c.adopt); !slices.Equal(got, c.want) {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
	// The save settles such a record too, so it says nothing of a later one.
	if got := volAdoptOps(del("bad\xff"), gone("bad\uFFFD"), nil); !slices.Equal(got, []string{"bad\uFFFD"}) {
		t.Errorf("settled %q", got)
	}
	// Another file that reads the same does not: the removal is still to come.
	made := []volimg.EntryOp{{Path: "bad\xff", Entry: &volimg.Entry{Path: "bad\xff", Type: volimg.TypeFile}}}
	if got := volAdoptOps(made, gone("bad\uFFFD"), nil); len(got) > 0 {
		t.Errorf("settled %q by another file", got)
	}
}
