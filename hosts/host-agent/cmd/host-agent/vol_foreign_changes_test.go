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

// Which of a mount's own folder changes a commit reports as foreign-only
// (settled without a merge), and which of those hold no copy at all
// (foldersOnly: still taken onto head when the commit's base is head). A
// drive mount's folder times alone are foldersOnly; anything the guest did
// to a folder (made, removed, renamed, chmod, chown, xattr) or a data write
// is its own. A folder a sync made is adopted by its inode alone: a guest's
// change to it before the next commit is taken as the copy (a folder record
// carries no generation).
func TestVolForeignOnlyFolderChanges(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	const size = 64 << 20
	const org, vol = "org_ff", "vol_ff"
	const headN = "01J0000000000000000000000N"
	c1, c2 := "vc_01J00000000000000000000001", "vc_01J00000000000000000000002"
	const t0 = int64(1_700_000_000_000_000_000)
	ctx := context.Background()
	type probe struct {
		name  string
		drive bool
		act   func(fs *volimg.Volfs, f *os.File, img string, adopt *[]vold.AdoptEntry) error
	}
	var dataWrites []volimg.Extent
	xblob := append([]byte("user.tag\x00"), 1, 0, 'y')
	probes := []probe{
		{"touch -d folder d (mtime only)", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.SetAttr("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0 - 86400e9, CtimeNs: t0 + 9e9}, false, nil)
			return err
		}},
		{"temp file created+removed in d", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			if err := volTestCreate(fs, f, "d/tmpfile", 't', t0+1e9); err != nil {
				return err
			}
			return fs.Remove("d/tmpfile", false)
		}},
		{"subdir created+removed in d (nlink churn)", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			if _, err := fs.Mkdir("d/sub", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9}); err != nil {
				return err
			}
			return fs.Remove("d/sub", false)
		}},
		{"mkdir new empty folder", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.Mkdir("newdir", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9})
			return err
		}},
		{"rmdir empty folder e", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			return fs.Remove("e", false)
		}},
		{"rename folder e -> e2", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			return fs.Rename("e", "e2")
		}},
		{"rmdir e + mkdir e (same mode)", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			if err := fs.Remove("e", false); err != nil {
				return err
			}
			_, err := fs.Mkdir("e", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9})
			return err
		}},
		{"chmod e 0700", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.SetAttr("e", volimg.Attrs{Mode: 0o700, MtimeNs: t0, CtimeNs: t0 + 1e9}, false, nil)
			return err
		}},
		{"chown e 1000:1000", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.SetAttr("e", volimg.Attrs{Mode: 0o755, UID: 1000, GID: 1000, MtimeNs: t0, CtimeNs: t0 + 1e9}, false, nil)
			return err
		}},
		{"setxattr user.tag on e", true, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.SetAttr("e", volimg.Attrs{Mode: 0o755, MtimeNs: t0, CtimeNs: t0 + 1e9}, true, xblob)
			return err
		}},
		{"in-place data write to d/f (inode untouched) + d times", true, func(fs *volimg.Volfs, f *os.File, img string, _ *[]vold.AdoptEntry) error {
			e, err := fs.Stat("d/f")
			if err != nil {
				return err
			}
			if _, err := fs.SetAttr("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 2e9, CtimeNs: t0 + 2e9}, false, nil); err != nil {
				return err
			}
			// After the helper closes: written by the caller below via the extents.
			dataWrites = append(dataWrites, e.Extents...)
			return nil
		}},
		{"in-place data write to d/f only (no folder change)", true, func(fs *volimg.Volfs, f *os.File, img string, _ *[]vold.AdoptEntry) error {
			e, err := fs.Stat("d/f")
			if err != nil {
				return err
			}
			dataWrites = append(dataWrites, e.Extents...)
			return nil
		}},
		{"guest mkdir -m700 where a Pending dir record names the path", true, func(fs *volimg.Volfs, f *os.File, _ string, adopt *[]vold.AdoptEntry) error {
			*adopt = append(*adopt, vold.AdoptEntry{Path: "p", Vid: headN, Dir: true, Pending: true})
			_, err := fs.Mkdir("p", volimg.Attrs{Mode: 0o700, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9})
			return err
		}},
		{"sync-made folder n, guest rmdir n + mkdir -m700 n (inode reused)", true, func(fs *volimg.Volfs, f *os.File, _ string, adopt *[]vold.AdoptEntry) error {
			n, err := fs.Mkdir("n", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9})
			if err != nil {
				return err
			}
			*adopt = append(*adopt, vold.AdoptEntry{Path: "n", Vid: headN, Ino: n.Ino, Dir: true})
			if err := fs.Remove("n", false); err != nil {
				return err
			}
			_, err = fs.Mkdir("n", volimg.Attrs{Mode: 0o700, MtimeNs: t0 + 2e9, CtimeNs: t0 + 2e9})
			return err
		}},
		{"sync-made folder n, guest chmod 0700 n", true, func(fs *volimg.Volfs, f *os.File, _ string, adopt *[]vold.AdoptEntry) error {
			n, err := fs.Mkdir("n", volimg.Attrs{Mode: 0o755, MtimeNs: t0 + 1e9, CtimeNs: t0 + 1e9})
			if err != nil {
				return err
			}
			*adopt = append(*adopt, vold.AdoptEntry{Path: "n", Vid: headN, Ino: n.Ino, Dir: true})
			_, err = fs.SetAttr("n", volimg.Attrs{Mode: 0o700, MtimeNs: t0 + 2e9, CtimeNs: t0 + 2e9}, false, nil)
			return err
		}},
		{"git mode: touch -d folder d", false, func(fs *volimg.Volfs, f *os.File, _ string, _ *[]vold.AdoptEntry) error {
			_, err := fs.SetAttr("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0 - 86400e9, CtimeNs: t0 + 9e9}, false, nil)
			return err
		}},
	}
	want := map[string][2]bool{
		"touch -d folder d (mtime only)":                                   {true, true},
		"guest mkdir -m700 where a Pending dir record names the path":      {true, false},
		"sync-made folder n, guest rmdir n + mkdir -m700 n (inode reused)": {true, false},
		"sync-made folder n, guest chmod 0700 n":                           {true, false},
	}
	for _, pr := range probes {
		w := want[pr.name] // ForeignOnly, FoldersOnly; false, false when unnamed
		t.Run(pr.name, func(t *testing.T) {
			dataWrites = nil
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
			rw(func(fs *volimg.Volfs) error {
				if _, err := fs.Mkdir("d", volimg.Attrs{Mode: 0o755, MtimeNs: t0, CtimeNs: t0}); err != nil {
					return err
				}
				if _, err := fs.Mkdir("e", volimg.Attrs{Mode: 0o755, MtimeNs: t0, CtimeNs: t0}); err != nil {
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
			before, _ := os.ReadFile(img)
			var adopt []vold.AdoptEntry
			rw(func(fs *volimg.Volfs) error { return pr.act(fs, f, img, &adopt) })
			for _, x := range dataWrites {
				if _, err := f.WriteAt(bytes.Repeat([]byte{'Z'}, int(x.Len)), int64(x.ImageOff)); err != nil {
					t.Fatal(err)
				}
			}
			after, _ := os.ReadFile(img)
			var dirty []vold.Extent
			for off := 0; off < len(after); off += 4096 {
				if !bytes.Equal(before[off:off+4096], after[off:off+4096]) {
					dirty = append(dirty, vold.Extent{Off: int64(off), Len: 4096})
				}
			}
			r2, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c2, Base: ref1, Image: cmView{f}, Dirty: dirty, Helper: helper, Adopt: adopt, Drive: pr.drive})
			if err != nil {
				t.Fatal(err)
			}
			if r2.ForeignOnly != w[0] || r2.FoldersOnly != w[1] {
				t.Errorf("foreign only = %v, folders only = %v; want %v, %v (changed %d, deleted %d)",
					r2.ForeignOnly, r2.FoldersOnly, w[0], w[1], r2.ChangedPaths, r2.DeletedPaths)
			}
		})
	}
}
