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

// syncedBase is a commit's base index: the root and a folder ws (inode 10)
// holding a file.
func syncedBase(t *testing.T, own [16]byte) *volimg.Index {
	t.Helper()
	idx, err := volimg.WriteIndex(context.Background(), volimg.NewMemStore(), "org", nil, []volimg.EntryOp{
		{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755, Ino: 2, Igen: 1}},
		{Entry: &volimg.Entry{Path: "ws", Type: volimg.TypeDir, Mode: 0o40755, Ino: 10, Igen: 1, MtimeNs: 1_000, Vid: own}},
		{Entry: &volimg.Entry{Path: "ws/a", Type: volimg.TypeFile, Mode: 0o100644, Ino: 11, Igen: 1, Size: 1, Vid: own}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return idx
}

// A folder the sync gave head's mode and owner (its record, volSyncedFolder)
// is taken as head's copy only when the commit's base does not hold that
// same folder: one the base holds keeps the commit's own version, its times
// moved by the files the sync wrote into it.
func TestVolAdoptKeepsAFolderTheBaseHolds(t *testing.T) {
	ctx := context.Background()
	const commitID = "vc_01J00000000000000000000002"
	own := volimg.VidOf(commitID)
	headVid := vidAt(5_000, 'h')
	hv, _ := volimg.ParseULID(headVid)
	base := syncedBase(t, volimg.VidOf("vc_01J00000000000000000000001"))
	for _, c := range []struct {
		name  string
		e     volimg.Entry
		base  *volimg.Index
		adopt bool
	}{
		{"the base's folder, its times moved", volimg.Entry{Path: "ws", Ino: 10, Igen: 1, MtimeNs: 9_000}, base, false},
		{"the base's folder, the guest changed its mode", volimg.Entry{Path: "ws", Ino: 10, Igen: 1, Mode: 0o40700}, base, false},
		{"made again since (another inode)", volimg.Entry{Path: "ws", Ino: 12, Igen: 1}, base, true},
		{"made again since (the inode reused)", volimg.Entry{Path: "ws", Ino: 10, Igen: 2}, base, true},
		{"a folder the base lacks", volimg.Entry{Path: "nd", Ino: 13, Igen: 1}, base, true},
		{"no base", volimg.Entry{Path: "ws", Ino: 10, Igen: 1}, nil, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := c.e
			e.Type, e.Vid = volimg.TypeDir, own
			if e.Mode == 0 {
				e.Mode = 0o40755
			}
			rec, ok := volSyncedFolder(e.Path, &volimg.Entry{Path: e.Path, Type: volimg.TypeDir, Mode: 0o40755, Vid: hv}, volLocal{exists: true, isDir: true, ino: e.Ino})
			if !ok {
				t.Fatal("no record")
			}
			settled := volAdoptOps([]volimg.EntryOp{{Path: e.Path, Entry: &e}}, []vold.AdoptEntry{rec}, volOwnSinceBase(ctx, c.base, nil, 4096))
			if len(settled) != 1 {
				t.Fatalf("settled %v: the record must settle either way", settled)
			}
			if got := e.Vid == hv; got != c.adopt {
				t.Fatalf("taken as head's = %v, want %v", got, c.adopt)
			}
		})
	}
}

// A commit whose changes are all copies is foreign-only, folders a sync or
// the log made (adopted with another commit's vid) included: a commit of
// nothing but such folders was not, and its merge refused it as a side with
// no version of its own. Anything of the mount's own is not.
func TestVolForeignOnlyCountsAdoptedFolders(t *testing.T) {
	ctx := context.Background()
	const commitID = "vc_01J00000000000000000000002"
	own := volimg.VidOf(commitID)
	head, _ := volimg.ParseULID(vidAt(5_000, 'h'))
	base := syncedBase(t, volimg.VidOf("vc_01J00000000000000000000001"))
	dir := func(p string, ino uint64, vid [16]byte, mode uint32) volimg.EntryOp {
		return volimg.EntryOp{Path: p, Entry: &volimg.Entry{Path: p, Type: volimg.TypeDir, Mode: mode, Ino: ino, Igen: 1, MtimeNs: 9_000, Vid: vid}}
	}
	file := func(p string, vid [16]byte) volimg.EntryOp {
		return volimg.EntryOp{Path: p, Entry: &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Ino: 20, Igen: 1, Size: 3, Vid: vid}}
	}
	adopt := []vold.AdoptEntry{{Path: "nd", Vid: volimg.VidString(head), Dir: true, Ino: 13}}
	for _, c := range []struct {
		name string
		ops  []volimg.EntryOp
		want bool
	}{
		{"only folders carrying head's vid", []volimg.EntryOp{dir("nd", 13, head, 0o40755), dir("nd/e", 14, head, 0o40755)}, true},
		{"head's folders and the base's folder's times", []volimg.EntryOp{dir("ws", 10, own, 0o40755), dir("ws/nd", 13, head, 0o40755)}, true},
		{"synced files and the base's folder's times", []volimg.EntryOp{dir("ws", 10, own, 0o40755), file("ws/new", head)}, true},
		{"the base's folder's times alone", []volimg.EntryOp{dir("ws", 10, own, 0o40755)}, false},
		{"head's folder and an own file", []volimg.EntryOp{dir("nd", 13, head, 0o40755), file("nd/x", own)}, false},
		{"head's folder and an own new folder", []volimg.EntryOp{dir("nd", 13, head, 0o40755), dir("mine", 15, own, 0o40755)}, false},
		{"head's folder and the base's folder's mode changed", []volimg.EntryOp{dir("nd", 13, head, 0o40755), dir("ws", 10, own, 0o40700)}, false},
		{"no changes", nil, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := volForeignOnly(ctx, base, c.ops, commitID, adopt); got != c.want {
				t.Fatalf("foreign only = %v, want %v", got, c.want)
			}
		})
	}
}

// The rig's sequence, on a real image: a sync writes another mount's file
// into a folder the mount's last commit holds (recording the file, and the
// folder as head's version), and the mount commits. The folder keeps the
// commit's own version and the commit is foreign-only: the control plane
// records it without a merge, and a merge of it (one queued behind the
// mount's earlier job) finds a version of the side's own (volgw
// TestMergeOfSyncedFilesIntoAnExistingFolder). A guest's own change in the
// same commit is the mount's.
func TestVolCommitOfFilesSyncedIntoAnExistingFolder(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	const size = 64 << 20
	const org, vol = "org_sf", "vol_sf"
	c1, c2 := "vc_01J00000000000000000000001", "vc_01J00000000000000000000002"
	headDir, headNew := vidAt(3_000, 'd'), vidAt(4_500, 'n')
	ctx := context.Background()
	for _, guest := range []string{"", "chmod", "write"} {
		t.Run("guest="+guest, func(t *testing.T) {
			img := filepath.Join(t.TempDir(), "img")
			if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", img).CombinedOutput(); err != nil {
				t.Fatalf("mkfs: %v %s", err, out)
			}
			f, err := os.OpenFile(img, os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			rw := func(do func(fs *volimg.Volfs)) {
				fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: true}, cmFile{f})
				if err != nil {
					t.Fatal(err)
				}
				do(fs)
				if err := fs.Close(); err != nil {
					t.Fatal(err)
				}
			}
			must := func(_ *volimg.Entry, err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			create := func(fs *volimg.Volfs, p string, fill byte) *volimg.Entry {
				e, err := fs.Create(p, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000, CtimeNs: 1_700_000_000_000_000_000}, 4096,
					[]volimg.AllocRun{{LBlk: 0, NBlk: 1, Phase: volimg.NoPhase}})
				if err != nil {
					t.Fatal(err)
				}
				for _, x := range e.Extents {
					if _, err := f.WriteAt(bytes.Repeat([]byte{fill}, int(x.Len)), int64(x.ImageOff)); err != nil {
						t.Fatal(err)
					}
				}
				return e
			}

			// Commit 1: ws and ws/a, the mount's own.
			var ws *volimg.Entry
			rw(func(fs *volimg.Volfs) {
				var err error
				ws, err = fs.Mkdir("ws", volimg.Attrs{Mode: 0o755, MtimeNs: 1_600_000_000_000_000_000})
				must(ws, err)
				create(fs, "ws/a", 'a')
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

			// The sync: head's ws/new written into ws, and a folder nd it
			// makes; ws brought to head's version (its times move).
			var adopt []vold.AdoptEntry
			rw(func(fs *volimg.Volfs) {
				e := create(fs, "ws/new", 'n')
				adopt = append(adopt, vold.AdoptEntry{Path: e.Path, Vid: headNew, Size: int64(e.Size), MtimeMs: e.MtimeNs / 1_000_000, Ino: e.Ino, CtimeNs: e.CtimeNs, PlacedAt: 1})
				nd, err := fs.Mkdir("nd", volimg.Attrs{Mode: 0o755, MtimeNs: 1_700_000_000_000_000_000})
				must(nd, err)
				adopt = append(adopt, vold.AdoptEntry{Path: "nd", Vid: headDir, Dir: true, Ino: nd.Ino})
				a := volimg.AttrsOf(ws)
				a.MtimeNs, a.CtimeNs = 1_700_000_000_000_000_000, 1_700_000_000_000_000_000
				if guest == "chmod" {
					a.Mode = 0o700
				}
				cur, err := fs.SetAttr("ws", a, false, nil)
				must(cur, err)
				hv, _ := volimg.ParseULID(headDir)
				rec, ok := volSyncedFolder("ws", &volimg.Entry{Path: "ws", Type: volimg.TypeDir, Mode: 0o40755, Vid: hv}, volLocal{exists: true, isDir: true, ino: cur.Ino})
				if !ok {
					t.Fatal("no record of the synced folder")
				}
				adopt = append(adopt, rec)
				if guest == "write" {
					create(fs, "ws/mine", 'm')
				}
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
			r2, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c2, Base: ref1, Image: cmView{f}, Dirty: dirty, Helper: helper, Adopt: adopt})
			if err != nil {
				t.Fatal(err)
			}
			idx, err := volimg.LoadIndex(ctx, st, org, vol, volimg.CommitRef{CommitID: c2, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r2.Root)), SizeBytes: size})
			if err != nil {
				t.Fatal(err)
			}
			ownVid := volimg.VidString(volimg.VidOf(c2))
			vidOf := func(p string) string {
				e, ok, err := idx.Lookup(ctx, p)
				if err != nil || !ok {
					t.Fatalf("%s: %v %v", p, ok, err)
				}
				return volimg.VidString(e.Vid)
			}
			for p, want := range map[string]string{"ws": ownVid, "ws/new": headNew, "nd": headDir} {
				if got := vidOf(p); got != want {
					t.Errorf("%s: vid %s, want %s", p, got, want)
				}
			}
			if guest == "write" {
				if got := vidOf("ws/mine"); got != ownVid {
					t.Errorf("ws/mine, the guest's: vid %s, want the commit's %s", got, ownVid)
				}
			}
			if want := guest == ""; r2.ForeignOnly != want {
				t.Errorf("foreign only = %v, want %v", r2.ForeignOnly, want)
			}
			settled := map[string]bool{}
			for _, p := range r2.Adopted {
				settled[p] = true
			}
			for _, p := range []string{"ws", "ws/new", "nd"} {
				if !settled[p] {
					t.Errorf("%s's record not settled (%v)", p, r2.Adopted)
				}
			}
		})
	}
}
