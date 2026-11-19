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

// A copy a sync placed before the commit's base, written over in place by
// the guest with its inode left as it was (a guest killed after fdatasync,
// a lazytime mount), still has the size, mtime, inode and ctime its record
// names. The commit wrote its data blocks: it is the mount's own write, not
// head's copy. A copy the sync placed since the base is still adopted.
func TestVolAdoptLeavesACopyWrittenSinceTheBase(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	const size = 64 << 20
	const org, vol = "org_aw", "vol_aw"
	const headF, headG = "01J0000000000000000000000A", "01J0000000000000000000000B"
	c1, c2 := "vc_01J00000000000000000000001", "vc_01J00000000000000000000002"
	ctx := context.Background()
	for _, write := range []bool{true, false} {
		t.Run(fmt.Sprintf("written=%v", write), func(t *testing.T) {
			img := filepath.Join(t.TempDir(), "img")
			if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v %s", err, out)
			}
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			create := func(p string, fill byte) {
				fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, cmFile{f})
				if err != nil {
					t.Fatal(err)
				}
				e, err := fs.Create(p, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000, CtimeNs: 1_700_000_000_000_000_000}, 2*4096,
					[]volimg.AllocRun{{LBlk: 0, NBlk: 2, Phase: volimg.NoPhase}})
				if err != nil {
					t.Fatal(err)
				}
				for _, x := range e.Extents {
					if _, err := f.WriteAt(bytes.Repeat([]byte{fill}, int(x.Len)), int64(x.ImageOff)); err != nil {
						t.Fatal(err)
					}
				}
				if err := fs.Close(); err != nil {
					t.Fatal(err)
				}
			}
			stat := func(p string) *volimg.Entry {
				fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper}, cmFile{f})
				if err != nil {
					t.Fatal(err)
				}
				defer fs.Kill()
				e, err := fs.Stat(p)
				if err != nil {
					t.Fatal(err)
				}
				return e
			}
			record := func(e *volimg.Entry, vid string) vold.AdoptEntry {
				return vold.AdoptEntry{Path: e.Path, Vid: vid, Size: int64(e.Size), MtimeMs: e.MtimeNs / 1_000_000, Ino: e.Ino, CtimeNs: e.CtimeNs, PlacedAt: 1}
			}

			// Commit 1: the copy at f, placed by a sync.
			create("f", 'x')
			st := volimg.NewMemStore()
			x := volIndexer{st: st}
			fe := stat("f")
			r1, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{f}, Helper: helper, Adopt: []vold.AdoptEntry{record(fe, headF)}})
			if err != nil {
				t.Fatal(err)
			}
			ref1 := vold.CommitRef{CommitID: c1, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r1.Root)), SizeBytes: size}
			before, err := os.ReadFile(img)
			if err != nil {
				t.Fatal(err)
			}

			// Commit 2: a copy at g placed since, and the guest's write
			// over f's second block with f's inode left as it was.
			create("g", 'z')
			if write {
				if _, err := f.WriteAt(bytes.Repeat([]byte{'y'}, 4096), int64(fe.Extents[0].ImageOff+4096)); err != nil {
					t.Fatal(err)
				}
			}
			ge := stat("g")
			if now := stat("f"); !now.SameContent(fe) {
				t.Fatalf("f's inode changed: %+v, was %+v", now, fe)
			}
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
			adopt := []vold.AdoptEntry{record(fe, headF), record(ge, headG)}
			r2, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c2, Base: ref1, Image: cmView{f}, Dirty: dirty, Helper: helper, Adopt: adopt})
			if err != nil {
				t.Fatal(err)
			}
			idx, err := volimg.LoadIndex(ctx, st, org, vol, volimg.CommitRef{CommitID: c2, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r2.Root)), SizeBytes: size})
			if err != nil {
				t.Fatal(err)
			}
			vidOf := func(p string) string {
				e, ok, err := idx.Lookup(ctx, p)
				if err != nil || !ok {
					t.Fatalf("%s: %v %v", p, ok, err)
				}
				return volimg.VidString(e.Vid)
			}
			if got := vidOf("g"); got != headG {
				t.Errorf("g, placed since the base: vid %s, want head's %s", got, headG)
			}
			wantF := headF // commit 1 adopted it
			if write {
				wantF = volimg.VidString(volimg.VidOf(c2))
			}
			if got := vidOf("f"); got != wantF {
				t.Errorf("f: vid %s, want %s", got, wantF)
			}
			if r2.ForeignOnly == write {
				t.Errorf("foreign only = %v with f written = %v", r2.ForeignOnly, write)
			}
		})
	}
}
