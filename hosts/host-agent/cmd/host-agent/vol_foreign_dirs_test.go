package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A drive mount's commit taken while a sync or a change-log batch has its
// copies staged beside their paths (the temp files are never indexed, and
// may not be recorded yet) or has made only the folders so far holds nothing
// but folders: their times moved, or they are the batch's own adopted
// folders. It is foreign-only, so the control plane settles it instead of
// queueing a merge, and the mount's next foreign-only commit is not held
// behind that merge. A file, a folder, a removal or a chmod of the guest's
// own in the same commit still makes it the mount's change, and a git-mode
// mount's folder times are left to its merge as before.
func TestVolForeignOnlyFoldersAlone(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	const size = 64 << 20
	const org, vol = "org_fd", "vol_fd"
	const headG, headN = "01J0000000000000000000000G", "01J0000000000000000000000N"
	c1, c2 := "vc_01J00000000000000000000001", "vc_01J00000000000000000000002"
	const t0 = int64(1_700_000_000_000_000_000)
	ctx := context.Background()
	cases := []struct {
		name string
		// guest is what the guest itself changes besides the staged copy.
		guest       func(fs *volimg.Volfs, f *os.File) error
		madeFolder  bool // a sync made folder n (adopted by its inode)
		unrecorded  bool // the copy is staged, not recorded yet
		git         bool // a git-mode mount (IndexReq.Drive false)
		wantForeign bool
	}{
		{name: "staged copy only", wantForeign: true},
		{name: "staged copy not recorded yet", unrecorded: true, wantForeign: true},
		{name: "git mode, a folder's times alone", unrecorded: true, git: true},
		{name: "staged copy and a folder the sync made", madeFolder: true, wantForeign: true},
		{name: "guest file beside it", guest: func(fs *volimg.Volfs, f *os.File) error {
			return volTestCreate(fs, f, "d/mine", 'm', t0+5e9)
		}},
		{name: "guest folder beside it", guest: func(fs *volimg.Volfs, f *os.File) error {
			_, err := fs.Mkdir("e", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 5e9, CtimeNs: t0 + 5e9})
			return err
		}},
		{name: "guest removal beside it", guest: func(fs *volimg.Volfs, f *os.File) error {
			return fs.Remove("d/f", false)
		}},
		{name: "guest chmod of the folder", guest: func(fs *volimg.Volfs, f *os.File) error {
			_, err := fs.SetAttr("d", volimg.Attrs{Mode: 0o700, MtimeNs: t0 + 5e9, CtimeNs: t0 + 5e9}, false, nil)
			return err
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			img := filepath.Join(t.TempDir(), "img")
			if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v %s", err, out)
			}
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			rw := func(fn func(fs *volimg.Volfs) error) {
				fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, cmFile{f})
				if err != nil {
					t.Fatal(err)
				}
				if err := fn(fs); err != nil {
					fs.Kill()
					t.Fatal(err)
				}
				if err := fs.Close(); err != nil {
					t.Fatal(err)
				}
			}
			// Commit 1: folder d holding the guest's file f.
			rw(func(fs *volimg.Volfs) error {
				if _, err := fs.Mkdir("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0, CtimeNs: t0}); err != nil {
					return err
				}
				return volTestCreate(fs, f, "d/f", 'f', t0)
			})
			st := volimg.NewMemStore()
			x := volIndexer{st: st}
			r1, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{f}, Helper: helper})
			if err != nil {
				t.Fatal(err)
			}
			ref1 := vold.CommitRef{CommitID: c1, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r1.Root)), SizeBytes: size}
			before, err := os.ReadFile(img)
			if err != nil {
				t.Fatal(err)
			}

			// Commit 2: a copy of head's d/g staged beside its path (recorded
			// before the rename, as the sync and the log record it), the
			// folder's times moved by it, and what the case adds.
			var adopt []vold.AdoptEntry
			rw(func(fs *volimg.Volfs) error {
				if err := volTestCreate(fs, f, "d/.pt-repl.sync0001.tmp", 'g', t0+1e9); err != nil {
					return err
				}
				tmp, err := fs.Stat("d/.pt-repl.sync0001.tmp")
				if err != nil {
					return err
				}
				adopt = append(adopt, vold.AdoptEntry{Path: "d/g", Vid: headG, Size: int64(tmp.Size), MtimeMs: tmp.MtimeNs / 1_000_000, Ino: tmp.Ino})
				if _, err := fs.SetAttr("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 2e9, CtimeNs: t0 + 2e9}, false, nil); err != nil {
					return err
				}
				if tc.madeFolder {
					n, err := fs.Mkdir("n", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 3e9, CtimeNs: t0 + 3e9})
					if err != nil {
						return err
					}
					adopt = append(adopt, vold.AdoptEntry{Path: "n", Vid: headN, Ino: n.Ino, Dir: true})
				}
				if tc.guest != nil {
					return tc.guest(fs, f)
				}
				return nil
			})
			after, err := os.ReadFile(img)
			if err != nil {
				t.Fatal(err)
			}
			var dirty []vold.Extent
			for off := 0; off < len(after); off += 4096 {
				if !bytes.Equal(before[off:off+4096], after[off:off+4096]) {
					dirty = append(dirty, vold.Extent{Off: int64(off), Len: 4096})
				}
			}
			if tc.unrecorded {
				adopt = nil
			}
			r2, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c2, Base: ref1, Image: cmView{f}, Dirty: dirty, Helper: helper, Adopt: adopt, Drive: !tc.git})
			if err != nil {
				t.Fatal(err)
			}
			if r2.Unchanged {
				t.Fatalf("the delta is empty: the case does not reach the folders (changed=%d)", r2.ChangedPaths)
			}
			if r2.ForeignOnly != tc.wantForeign {
				t.Errorf("foreign only = %v, want %v", r2.ForeignOnly, tc.wantForeign)
			}
			idx, err := volimg.LoadIndex(ctx, st, org, vol, volimg.CommitRef{CommitID: c2, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r2.Root)), SizeBytes: size})
			if err != nil {
				t.Fatal(err)
			}
			if _, ok, err := idx.Lookup(ctx, "d/.pt-repl.sync0001.tmp"); err != nil || ok {
				t.Errorf("the staged copy is indexed: %v %v", ok, err)
			}
		})
	}
}

// volTestCreate makes a two-block file at p filled with fill.
func volTestCreate(fs *volimg.Volfs, f *os.File, p string, fill byte, mtimeNs int64) error {
	e, err := fs.Create(p, volimg.Attrs{Mode: 0o644, MtimeNs: mtimeNs, CtimeNs: mtimeNs}, 2*4096, []volimg.AllocRun{{LBlk: 0, NBlk: 2, Phase: volimg.NoPhase}})
	if err != nil {
		return err
	}
	for _, x := range e.Extents {
		if _, err := f.WriteAt(bytes.Repeat([]byte{fill}, int(x.Len)), int64(x.ImageOff)); err != nil {
			return err
		}
	}
	return nil
}
