package buildsafe

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveFileInsideRoot(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "Dockerfile"), []byte("FROM scratch"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := ResolveFile(root, "Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	want, err := filepath.EvalSymlinks(filepath.Join(root, "Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("got %q", got)
	}
}

func TestResolveRejectsLexicalAndAbsoluteEscapes(t *testing.T) {
	root := t.TempDir()
	for _, candidate := range []string{"../Dockerfile", "/etc/passwd", "sub/../../Dockerfile", ""} {
		t.Run(candidate, func(t *testing.T) {
			if _, err := ResolveFile(root, candidate); err == nil {
				t.Fatalf("expected %q to be rejected", candidate)
			}
		})
	}
}

func TestResolveRejectsSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "Dockerfile")
	if err := os.WriteFile(secret, []byte("FROM evil"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "pivot")); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveFile(root, "pivot/Dockerfile"); err == nil {
		t.Fatal("expected symlink escape rejection")
	}
}

func TestResolveDirectoryRejectsSymlinkEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "app")); err != nil {
		t.Fatal(err)
	}
	if _, err := ResolveDirectory(root, "app"); err == nil {
		t.Fatal("expected symlinked subdirectory escape rejection")
	}
}

func TestResolveOptionalFileRejectsSymlinkedParent(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "pivot")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ResolveOptionalFile(root, "pivot/missing"); err == nil {
		t.Fatal("expected optional path below symlinked parent to be rejected")
	}
	path, exists, err := ResolveOptionalFile(root, "Dockerfile")
	if err != nil || exists || filepath.Base(path) != "Dockerfile" {
		t.Fatalf("unexpected missing-file result: path=%q exists=%v err=%v", path, exists, err)
	}
}
