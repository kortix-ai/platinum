package main

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

type imgFile struct{ f *os.File }

func (x imgFile) ReadAt(p []byte, off int64) (int, error)  { return x.f.ReadAt(p, off) }
func (x imgFile) WriteAt(p []byte, off int64) (int, error) { return x.f.WriteAt(p, off) }
func (x imgFile) Size() int64 {
	st, err := x.f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// The commit diff of a real image decides what is a move: the same inode at
// a new path, found by the delta's own rescan. A chain inside one commit is
// one move; a file rewritten under a new inode is a put, never a move or a
// delete. Needs a built pt-volfs: PT_VOLFS_TEST_HELPER=<path>.
func TestVolLogChangesFromARealImage(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	ctx := context.Background()
	dir := t.TempDir()
	img := filepath.Join(dir, "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	open := func(rw bool) (*volimg.Volfs, *os.File) {
		f, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		fs, err := volimg.StartVolfs(ctx, volimg.VolfsOptions{Helper: helper, RW: rw}, imgFile{f})
		if err != nil {
			t.Fatal(err)
		}
		return fs, f
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	file := volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000_000_000_000}
	folder := volimg.Attrs{Mode: 0o755}

	fs, f := open(true)
	for _, d := range []string{"d", "empty", "tree", "keep"} {
		_, err := fs.Mkdir(d, folder)
		must(err)
	}
	for _, p := range []string{"d/a", "d/b", "d/c", "d/over", "d/tmp", "d/rew", "tree/x"} {
		_, err := fs.Create(p, file, 0, nil)
		must(err)
	}
	must(fs.Close())
	f.Close()
	baseRaw, err := os.ReadFile(img)
	must(err)

	fs, f = open(false)
	baseOps, err := volimg.FullIndex(context.Background(), fs, volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FEPW"))
	must(err)
	fs.Kill()
	f.Close()
	st := volimg.NewMemStore()
	base, err := volimg.WriteIndex(ctx, st, "org", nil, baseOps)
	must(err)

	fs, f = open(true)
	must(fs.Rename("d/a", "d/a2"))     // a move
	must(fs.Rename("d/b", "d/b1"))     // a chain inside one commit ...
	must(fs.Rename("d/b1", "keep/b2")) // ... is one move
	must(fs.Rename("d/c", "d/c2"))     // moved and edited:
	_, err = fs.SetAttr("d/c2", volimg.Attrs{Mode: 0o644, MtimeNs: file.MtimeNs + 5}, false, nil)
	must(err)                          // a new file and a delete
	must(fs.Remove("d/over", false))   // an atomic save over d/over
	must(fs.Rename("d/tmp", "d/over")) // from a file the base had
	must(fs.Remove("d/rew", false))    // rewritten under a new inode
	_, err = fs.Create("d/rew", file, 0, nil)
	must(err)
	must(fs.Remove("empty", false))  // an empty folder removed
	must(fs.Rename("tree", "tree2")) // a folder moved: the merge's
	_, err = fs.Mkdir("new", folder) // a folder made, with a file
	must(err)
	_, err = fs.Create("new/f", file, 0, nil)
	must(err)
	must(fs.Close())
	f.Close()
	raw, err := os.ReadFile(img)
	must(err)
	var dirty []uint64
	for b := 0; b*4096 < len(raw); b++ {
		lo, hi := b*4096, min((b+1)*4096, len(raw))
		if hi > len(baseRaw) || !bytes.Equal(raw[lo:hi], baseRaw[lo:hi]) {
			dirty = append(dirty, uint64(b))
		}
	}

	const commit = "vc_01M3WG3BS070W35862W6HM9S96"
	fs, f = open(false)
	defer f.Close()
	defer fs.Kill()
	ops, _, err := volimg.BuildDelta(ctx, fs, base, dirty, commit)
	must(err)
	got := volLogChanges(ctx, base, ops, commit, nil)
	var rows []string
	for _, g := range got {
		r := g.Op + " " + g.Path
		if g.SrcPath != "" {
			r += " <- " + g.SrcPath
		}
		if g.BaseVid != "" {
			r += " (based)"
		}
		rows = append(rows, r)
	}
	if len(rows) == 0 || rows[0] != "mkdir new" || rows[len(rows)-1] != "rmdir empty (based)" {
		t.Errorf("folders out of order: %q", rows)
	}
	sort.Strings(rows)
	want := []string{
		"del d/c (based)",
		"mkdir new",
		"mv d/a2 <- d/a",
		"mv d/over <- d/tmp (based)",
		"mv keep/b2 <- d/b",
		"put d/c2",
		"put d/rew (based)",
		"put new/f",
		"rmdir empty (based)",
	}
	if len(rows) != len(want) {
		t.Fatalf("got %q\nwant %q", rows, want)
	}
	for i := range want {
		if rows[i] != want[i] {
			t.Errorf("got %q\nwant %q", rows, want)
			break
		}
	}
}
