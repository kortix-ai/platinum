package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// A client an older agent started without -cred is handed over once the
// binary takes the flag; one started with it, or a binary without the flag,
// is left alone.
func TestSharedfsRunsWithoutCred(t *testing.T) {
	origBin := sharedfsBin
	t.Cleanup(func() { sharedfsBin = origBin })
	dir := t.TempDir()
	bin := func(name, help string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\nif [ \"$2\" = -h ]; then echo '"+help+"'; exit 2; fi\nsleep 30\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	withFlag, without := bin("new", "  -cred string"), bin("old", "  -vol string")
	run := func(args ...string) int {
		cmd := exec.Command(withFlag, args...)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
		return cmd.Process.Pid
	}
	plain := run("mount", "-vol", "v", "/mnt")
	credded := run("mount", "-vol", "v", "-cred", "/x/cred", "/mnt")

	sharedfsBin = withFlag
	if !sharedfsRunsWithoutCred(plain) {
		t.Fatal("a client without -cred under a binary that takes it was not flagged")
	}
	if sharedfsRunsWithoutCred(credded) {
		t.Fatal("a client with -cred was flagged")
	}
	sharedfsBin = without
	sharedfsCredFlag.Lock()
	sharedfsCredFlag.mt = time.Time{} // the flag check is cached per binary mtime
	sharedfsCredFlag.Unlock()
	if sharedfsRunsWithoutCred(plain) {
		t.Fatal("flagged although the binary does not take -cred")
	}
}
