package shellpick

import (
	"os"
	"path/filepath"
	"testing"
)

// writeExe creates an executable file at dir/name and returns its full path.
func writeExe(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("#!/bin/true\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// Hermetic PATH so LookPath is deterministic (doesn't pick up the host's real
// /bin/bash). Restored after the test.
func setPATH(t *testing.T, v string) {
	t.Helper()
	old := os.Getenv("PATH")
	t.Cleanup(func() { os.Setenv("PATH", old) })
	os.Setenv("PATH", v)
}

func TestResolve_PrefersBashViaPATH(t *testing.T) {
	dir := t.TempDir()
	bash := writeExe(t, dir, "bash")
	writeExe(t, dir, "sh")
	setPATH(t, dir)
	if got := Resolve([]string{"bash", "sh"}, nil); got != bash {
		t.Errorf("got %q, want %q (bash via PATH)", got, bash)
	}
}

func TestResolve_FallsBackToShViaPATH(t *testing.T) {
	dir := t.TempDir()
	sh := writeExe(t, dir, "sh") // no bash
	setPATH(t, dir)
	if got := Resolve([]string{"bash", "sh"}, nil); got != sh {
		t.Errorf("got %q, want %q (sh via PATH)", got, sh)
	}
}

// The core fix: PATH can't find a shell (empty), but the absolute-path fallback
// finds the real shell under /usr/bin — i.e. the /bin symlink was deleted.
func TestResolve_AbsFallbackWhenBinSymlinkGone(t *testing.T) {
	root := t.TempDir()
	setPATH(t, "") // simulate a broken/empty PATH
	usrBinBash := writeExe(t, filepath.Join(root, "usr/bin"), "bash")
	binBash := filepath.Join(root, "bin", "bash") // deliberately NOT created (/bin gone)
	got := Resolve(nil, []string{usrBinBash, binBash})
	if got != usrBinBash {
		t.Errorf("got %q, want %q (/usr/bin/bash after /bin deleted)", got, usrBinBash)
	}
}

func TestResolve_LastResortWhenNothingExists(t *testing.T) {
	setPATH(t, "")
	abs := []string{"/no/such/bash", "/no/such/sh"}
	if got := Resolve(nil, abs); got != "/no/such/sh" {
		t.Errorf("got %q, want last-resort /no/such/sh", got)
	}
}

// A directory named like the shell must not be selected (mode check).
func TestResolve_SkipsDirectories(t *testing.T) {
	root := t.TempDir()
	setPATH(t, "")
	if err := os.MkdirAll(filepath.Join(root, "bash"), 0o755); err != nil {
		t.Fatal(err)
	}
	realSh := writeExe(t, root, "sh")
	got := Resolve(nil, []string{filepath.Join(root, "bash"), realSh})
	if got != realSh {
		t.Errorf("got %q, want %q (must skip the dir named bash)", got, realSh)
	}
}

// A non-executable file at an abs path must be skipped (a chmod-000 /usr/bin/bash
// would otherwise be returned and fail at pty.Start — the exact disconnect symptom).
func TestResolve_SkipsNonExecutable(t *testing.T) {
	root := t.TempDir()
	setPATH(t, "")
	noexec := filepath.Join(root, "usr/bin/bash")
	if err := os.MkdirAll(filepath.Dir(noexec), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(noexec, []byte("x"), 0o644); err != nil { // no exec bit
		t.Fatal(err)
	}
	realSh := writeExe(t, root, "sh")
	if got := Resolve(nil, []string{noexec, realSh}); got != realSh {
		t.Errorf("got %q, want %q (must skip non-executable bash)", got, realSh)
	}
}

func TestDefaults_UsrBeforeBin(t *testing.T) {
	// Regression: /usr/bin must be tried before /bin so a deleted /bin symlink
	// doesn't shadow the surviving real shell.
	if DefaultAbsPaths[0] != "/usr/bin/bash" {
		t.Errorf("DefaultAbsPaths[0]=%q, want /usr/bin/bash first", DefaultAbsPaths[0])
	}
}
