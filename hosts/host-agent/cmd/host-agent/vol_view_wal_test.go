package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A WAL database in a read-only view gets an empty -wal and -shm, and one
// that has its own keeps them as they are.
func TestVolViewWALScriptGivesSidecars(t *testing.T) {
	root := t.TempDir()
	write := func(p, s string) {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, p)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, p), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("d/a b.db", "db")
	write("c.db", "db")
	write("c.db-wal", "frames")
	if out, err := exec.Command("sh", "-c", volViewWALScript, "sh", root, "d/a b.db", "c.db", "gone.db").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	for p, want := range map[string]int64{"d/a b.db-wal": 0, "d/a b.db-shm": 0, "c.db-wal": 6, "c.db-shm": 0} {
		fi, err := os.Stat(filepath.Join(root, p))
		if err != nil || fi.Size() != want {
			t.Fatalf("%s: %v (size %v), want size %d", p, err, fi, want)
		}
	}
	if _, err := os.Stat(filepath.Join(root, "gone.db-wal")); !os.IsNotExist(err) {
		t.Fatalf("a missing database got a sidecar: %v", err)
	}
	hdr := []byte("SQLite format 3\x00\x10\x00\x02\x02")
	if !volIsWALHeader(hdr) {
		t.Fatal("WAL header not recognised")
	}
	hdr[18], hdr[19] = 1, 1
	if volIsWALHeader(hdr) {
		t.Fatal("a rollback-journal database read as WAL")
	}
}
