package volimg

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
)

// fileIO serves a helper from a plain image file.
type fileIO struct{ f *os.File }

func (x fileIO) ReadAt(p []byte, off int64) (int, error)  { return x.f.ReadAt(p, off) }
func (x fileIO) WriteAt(p []byte, off int64) (int, error) { return x.f.WriteAt(p, off) }
func (x fileIO) Size() int64 {
	st, err := x.f.Stat()
	if err != nil {
		return 0
	}
	return st.Size()
}

// A guest can write any bytes into a dirent. Names holding a '/' or equal to
// ".." must never reach an index path, and a path must never walk "..":
// that is how a sub_path mount would reach its neighbours. Needs a built
// pt-volfs (cmd/pt-volfs/build.sh) and mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestVolfsRejectsHostileNames(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	dir := t.TempDir()
	img := filepath.Join(dir, "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx := context.Background()
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, RW: true}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	a := Attrs{Mode: 0o644}
	for _, p := range []string{"AAAAA", "BBBBB", "DOTDOT"} {
		if _, err := fs.Create(p, a, 0, nil); err != nil {
			t.Fatalf("create %s: %v", p, err)
		}
	}
	if _, err := fs.Mkdir("sub", Attrs{Mode: 0o755}); err != nil {
		t.Fatal(err)
	}
	// Paths the helper must refuse to walk or make, whatever the image holds.
	for _, p := range []string{"sub/../AAAAA", "..", "sub/..", "./AAAAA", "sub//x"} {
		if _, err := fs.Stat(p); !errors.Is(err, syscall.EINVAL) {
			t.Errorf("stat %q: %v, want EINVAL", p, err)
		}
		if _, err := fs.Mkdir(p, Attrs{Mode: 0o755}); err == nil {
			t.Errorf("mkdir %q succeeded", p)
		}
	}
	if err := fs.Close(); err != nil {
		t.Fatal(err)
	}
	// Rename the dirents in place, the way a guest with the raw device can:
	// same length, so the directory block stays well formed (its checksum
	// no longer matches, which a read-only open ignores).
	raw, err := os.ReadFile(img)
	if err != nil {
		t.Fatal(err)
	}
	for old, evil := range map[string]string{"AAAAA": "../43", "BBBBB": "x/y/z", "DOTDOT": ".."} {
		i := bytes.Index(raw, []byte(old))
		if i < 0 {
			t.Fatalf("dirent %s not found", old)
		}
		raw[i-2] = byte(len(evil)) // name_len
		copy(raw[i:], evil)
	}
	if err := os.WriteFile(img, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	fs, err = StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
	if err != nil {
		t.Fatal(err)
	}
	defer fs.Kill()
	kids, err := fs.ReadDir(2)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, k := range kids {
		names = append(names, k.Name)
		if !ValidName(k.Name) {
			t.Errorf("readdir returned %q", k.Name)
		}
	}
	if len(names) != 2 { // lost+found and sub
		t.Errorf("readdir: %q", names)
	}
	ops, err := FullIndex(context.Background(), fs, [16]byte{1})
	if err != nil {
		t.Fatal(err)
	}
	for _, op := range ops {
		if !ValidIndexPath(op.Entry.Path) {
			t.Errorf("index path %q", op.Entry.Path)
		}
	}
}
