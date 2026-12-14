package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// PT_SHAREDFS_TLS_PINS: a host told to encrypt starts its clients with
// -tls-pins, refuses to start one in plaintext when the binary cannot take
// it, and hands over every running client whose TLS setting differs (on,
// off, or another pins file), so turning TLS on needs no remount.
func TestSharedfsTLSArgsAndHandover(t *testing.T) {
	origBin, origPins := sharedfsBin, sharedfsTLSPins
	t.Cleanup(func() { sharedfsBin, sharedfsTLSPins = origBin, origPins })
	dir := t.TempDir()
	bin := func(name, help string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\nif [ \"$2\" = -h ]; then printf '"+help+"'; exit 2; fi\nsleep 30\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return p
	}
	withTLS := bin("new", "  -cred string\\n  -tls-pins string\\n")
	without := bin("old", "  -cred string\\n")
	run := func(args ...string) int {
		cmd := exec.Command(withTLS, args...)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
		return cmd.Process.Pid
	}
	forget := func() { // the flag check is cached per binary mtime
		sharedfsCredFlag.Lock()
		sharedfsCredFlag.mt = time.Time{}
		sharedfsCredFlag.Unlock()
	}
	plain := run("mount", "-vol", "v", "-cred", "/c", "/mnt")
	pinned := run("mount", "-vol", "v", "-cred", "/c", "-tls-pins", "/etc/pins.pem", "/mnt")
	other := run("mount", "-vol", "v", "-tls-pins=/etc/old.pem", "/mnt")

	sharedfsBin, sharedfsTLSPins = withTLS, "/etc/pins.pem"
	forget()
	if a, err := sharedfsTLSArgs(); err != nil || !reflect.DeepEqual(a, []string{"-tls-pins", "/etc/pins.pem"}) {
		t.Fatalf("args %v %v", a, err)
	}
	for pid, want := range map[int]bool{plain: true, pinned: false, other: true} {
		if got := sharedfsRunsWithOtherTLS(pid); got != want {
			t.Fatalf("TLS on: client %d flagged %v, want %v", pid, got, want)
		}
	}

	sharedfsTLSPins = ""
	if a, err := sharedfsTLSArgs(); err != nil || a != nil {
		t.Fatalf("TLS off: args %v %v", a, err)
	}
	for pid, want := range map[int]bool{plain: false, pinned: true, other: true} {
		if got := sharedfsRunsWithOtherTLS(pid); got != want {
			t.Fatalf("TLS off: client %d flagged %v, want %v", pid, got, want)
		}
	}

	sharedfsBin, sharedfsTLSPins = without, "/etc/pins.pem"
	forget()
	if _, err := sharedfsTLSArgs(); err == nil || !strings.Contains(err.Error(), "not starting a client in plaintext") {
		t.Fatalf("a binary without -tls-pins: %v, want refused", err)
	}
	if sharedfsRunsWithOtherTLS(plain) {
		t.Fatal("handed over to a binary that cannot take -tls-pins")
	}
	if !sharedfsBinTakesCred() {
		t.Fatal("-cred no longer detected")
	}
}
