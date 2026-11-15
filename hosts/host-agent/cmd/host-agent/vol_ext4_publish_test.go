package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// ext4FsWith is a real filesystem mke2fs made from files with features, then
// edited by debugfs -w commands, as a guest's tune2fs and chattr leave it.
// It returns the image path and a guard over it. Needs mke2fs and debugfs.
func ext4FsWith(t *testing.T, features string, files []string, edit ...string) (string, *volimg.Ext4Guard) {
	t.Helper()
	for _, tool := range []string{"mke2fs", "debugfs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is not installed", tool)
		}
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	for _, p := range files {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, p), []byte(strings.Repeat("x", 9000)), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	img := filepath.Join(dir, "img")
	cmd := exec.Command("mke2fs", "-q", "-F", "-t", "ext4", "-b", "4096", "-O", features, "-d", root, img, "65536k")
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG=/nonexistent")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mke2fs -O %s: %v %s", features, err, out)
	}
	for _, c := range edit {
		if out, err := exec.Command("debugfs", "-w", "-R", c, img).CombinedOutput(); err != nil {
			t.Fatalf("debugfs %s: %v %s", c, err, out)
		}
	}
	f, err := os.Open(img)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	st, _ := f.Stat()
	return img, volimg.NewExt4Guard(func(off int64, p []byte) error { _, err := f.ReadAt(p, off); return err }, st.Size())
}

// inodeOf is debugfs's inode number of p.
func inodeOf(t *testing.T, img, p string) uint64 {
	t.Helper()
	out, err := exec.Command("debugfs", "-R", "stat "+p, img).CombinedOutput()
	if err != nil {
		t.Fatalf("debugfs stat %s: %v %s", p, err, out)
	}
	f := strings.Fields(string(out))
	for i := 0; i+1 < len(f); i++ {
		if f[i] == "Inode:" {
			n, err := strconv.ParseUint(f[i+1], 10, 64)
			if err == nil {
				return n
			}
		}
	}
	t.Fatalf("debugfs stat %s: no inode in %q", p, out)
	return 0
}

// entriesOf are index-like entries of paths in img (dirs end in "/").
func entriesOf(t *testing.T, img string, paths ...string) map[string]*volimg.Entry {
	m := map[string]*volimg.Entry{}
	for _, p := range paths {
		typ := volimg.TypeFile
		if strings.HasSuffix(p, "/") {
			typ, p = volimg.TypeDir, strings.TrimSuffix(p, "/")
		}
		e := &volimg.Entry{Path: p, Type: typ, Ino: inodeOf(t, img, "/"+p), Size: 9000, Extents: []volimg.Extent{{Len: 9000}}}
		if typ == volimg.TypeDir {
			e.Size, e.Extents = 4096, nil
		}
		m[p] = e
	}
	return m
}

func pathsOf(cs []volimg.Change) []string {
	var out []string
	for _, c := range cs {
		out = append(out, c.Path)
	}
	return out
}

// A case-only rename in a case-folded directory reaches the sync as a put of
// the new name and a delete of the old, and the delete goes after the puts
// (volSyncLateDels): in the guest, which folds case, the delete then
// removes the file just written. Nothing inside a case-folded directory is
// published (by the sync or the drive log); outside one, the same rename is.
func TestACaseOnlyRenameInACaseFoldedDirectoryIsNotPublished(t *testing.T) {
	dels := []volimg.Change{{Path: "cf/Foo", Del: true}}
	writes := []volimg.Change{{Path: "cf/foo", M: &volimg.Entry{Path: "cf/foo", Type: volimg.TypeFile}}}
	first, later := volSyncLateDels(dels, writes)
	if len(first) != 0 || len(later) != 1 {
		t.Fatalf("the delete goes first=%v later=%v; want it after the puts", first, later)
	}
	// What the guest ends with, folding case: the put, then the late delete.
	guest := map[string]bool{"foo": true} // cf/Foo before the sync
	for _, w := range writes {
		guest[strings.ToLower(filepath.Base(w.Path))] = true
	}
	for _, d := range later {
		delete(guest, strings.ToLower(filepath.Base(d.Path)))
	}
	if guest["foo"] {
		t.Fatal("the folded guest kept the file: the hazard this rule exists for is gone; revisit the rule")
	}

	img, guard := ext4FsWith(t, "casefold", []string{"cf/Foo", "plain/Foo"}, "sif /cf flags 0x40080000")
	ents := entriesOf(t, img, "cf/", "plain/", "cf/Foo", "plain/Foo")
	dir := func(p string) *volimg.Entry { return ents[p] }
	changes := []volimg.Change{
		{Path: "cf/foo", M: ents["cf/Foo"]}, {Path: "cf/Foo", Del: true},
		{Path: "plain/foo", M: ents["plain/Foo"]}, {Path: "plain/Foo", Del: true},
	}
	got := volPublishable(context.Background(), guard, dir, changes, func(c volimg.Change) (string, string, *volimg.Entry) { return c.Path, "", c.M })
	if strings.Join(pathsOf(got), ",") != "plain/foo,plain/Foo" {
		t.Fatalf("published %v, want only the plain directory's", pathsOf(got))
	}
}

// Nothing encrypted is published, and nothing inside an encrypted directory:
// not a file, a new folder, a symlink, a rename's source or a delete.
func TestNothingUnderAnEncryptedDirectoryIsPublished(t *testing.T) {
	img, guard := ext4FsWith(t, "encrypt", []string{"secret/f", "secret/sub/g", "open/f"},
		"sif /secret flags 0x80800", "sif /secret/f flags 0x80800", "sif /secret/sub flags 0x80800", "sif /secret/sub/g flags 0x80800")
	ents := entriesOf(t, img, "secret/", "secret/sub/", "open/", "secret/f", "secret/sub/g", "open/f")
	dir := func(p string) *volimg.Entry { return ents[p] }
	type ch struct {
		at, from string
		e        *volimg.Entry
	}
	changes := []ch{
		{"secret", "", ents["secret"]},             // the encrypted folder itself
		{"secret/f", "", ents["secret/f"]},         // a file in it
		{"secret/sub", "", ents["secret/sub"]},     // a new folder in it
		{"secret/link", "", nil},                   // a symlink (or delete) in it
		{"open/moved", "secret/f", ents["open/f"]}, // a rename out of it
		{"open/f", "", ents["open/f"]},             // a plain file
	}
	got := volPublishable(context.Background(), guard, dir, changes, func(c ch) (string, string, *volimg.Entry) { return c.at, c.from, c.e })
	if len(got) != 1 || got[0].at != "open/f" {
		t.Fatalf("published %+v, want only open/f", got)
	}
}
