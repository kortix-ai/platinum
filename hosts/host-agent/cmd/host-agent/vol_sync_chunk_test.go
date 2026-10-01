package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A staged copy gets head's mode and mtime: the guest agent created it
// under its umask (022), which narrows a group-writable file.
func TestVolPrepScriptGivesHeadsModeAndMtime(t *testing.T) {
	d := t.TempDir()
	f := filepath.Join(d, ".pt-repl.sync1.tmp")
	if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	mt := time.Date(2026, 9, 1, 12, 0, 0, 123456789, time.UTC)
	tn, ts := volTouchTimes(mt.UnixNano())
	out, err := exec.Command("sh", "-c", volPrepScript, "sh", f, "0", "-", "664", tn, ts, "--", f).Output()
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(f)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o664 || !fi.ModTime().Equal(mt) || !strings.HasSuffix(strings.TrimSpace(string(out)), "|"+f) {
		t.Fatalf("staged copy: mode %o mtime %v, stat %q", fi.Mode().Perm(), fi.ModTime(), out)
	}
}
