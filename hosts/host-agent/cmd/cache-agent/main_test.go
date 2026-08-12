package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadTokenFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte(" secret-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := readTokenFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got != "secret-token" {
		t.Fatalf("token = %q", got)
	}
}

func TestReadTokenFileRejectsUnsafeFiles(t *testing.T) {
	dir := t.TempDir()
	t.Run("world_readable", func(t *testing.T) {
		path := filepath.Join(dir, "world-readable")
		if err := os.WriteFile(path, []byte("token"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("unsafe token permissions accepted")
		}
	})
	t.Run("empty", func(t *testing.T) {
		path := filepath.Join(dir, "empty")
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("empty token accepted")
		}
	})
	t.Run("oversized", func(t *testing.T) {
		path := filepath.Join(dir, "oversized")
		if err := os.WriteFile(path, []byte(strings.Repeat("x", 4097)), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("oversized token accepted")
		}
	})
	t.Run("symbolic_link", func(t *testing.T) {
		target := filepath.Join(dir, "target")
		if err := os.WriteFile(target, []byte("token"), 0o600); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "link")
		if err := os.Symlink(target, path); err != nil {
			t.Fatal(err)
		}
		if _, err := readTokenFile(path); err == nil {
			t.Fatal("symbolic link token file accepted")
		}
	})
}
