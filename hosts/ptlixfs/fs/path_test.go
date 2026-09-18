package fs

import (
	"errors"
	"testing"
)

func TestCleanPath(t *testing.T) {
	ok := map[string]string{
		"/":           "/",
		"/a":          "/a",
		"/a/b":        "/a/b",
		"/a/b/":       "/a/b",
		"/a/b///":     "/a/b",
		"/with space": "/with space",
		"/naïve/日本語":  "/naïve/日本語",
	}
	for in, want := range ok {
		got, err := CleanPath(in)
		if err != nil {
			t.Errorf("CleanPath(%q) unexpected error %v", in, err)
			continue
		}
		if got != want {
			t.Errorf("CleanPath(%q) = %q, want %q", in, got, want)
		}
	}

	bad := []string{"", "a/b", "/a//b", "/a/./b", "/a/../b", "/..", "/a\x00b"}
	for _, in := range bad {
		if got, err := CleanPath(in); err == nil {
			t.Errorf("CleanPath(%q) = %q, want error", in, got)
		}
	}

	if _, err := CleanPath("/" + repeat("x", 256)); !errors.Is(err, ErrBadPath) {
		t.Errorf("a 256-byte component must be refused, got %v", err)
	}
	if _, err := CleanPath("/" + repeat("x", 255)); err != nil {
		t.Errorf("a 255-byte component must be accepted, got %v", err)
	}
}

func repeat(s string, n int) string {
	out := make([]byte, 0, n*len(s))
	for i := 0; i < n; i++ {
		out = append(out, s...)
	}
	return string(out)
}

func TestValidName(t *testing.T) {
	for _, n := range []string{"a", "a.b", ".hidden", "..hidden"} {
		if err := ValidName(n); err != nil {
			t.Errorf("ValidName(%q) = %v, want nil", n, err)
		}
	}
	for _, n := range []string{"", ".", "..", "a/b", "a\x00b", repeat("x", 256)} {
		if err := ValidName(n); err == nil {
			t.Errorf("ValidName(%q) = nil, want error", n)
		}
	}
}

func TestJoin(t *testing.T) {
	cases := []struct{ dir, name, want string }{
		{"/", "a", "/a"},
		{"/a", "b", "/a/b"},
		{"/a/", "b", "/a/b"},
		{"/a/b", "c.txt", "/a/b/c.txt"},
	}
	for _, c := range cases {
		got, err := Join(c.dir, c.name)
		if err != nil || got != c.want {
			t.Errorf("Join(%q,%q) = %q,%v want %q,nil", c.dir, c.name, got, err, c.want)
		}
	}
	if _, err := Join("/a", ".."); err == nil {
		t.Error(`Join("/a","..") must be refused: the kernel never sends it, so its presence means a bug`)
	}
	if _, err := Join("/a", "b/c"); err == nil {
		t.Error("a name containing a slash must be refused")
	}
}

func TestParentBase(t *testing.T) {
	cases := []struct{ in, parent, base string }{
		{"/", "/", "/"},
		{"/a", "/", "a"},
		{"/a/b", "/a", "b"},
		{"/a/b/c.txt", "/a/b", "c.txt"},
	}
	for _, c := range cases {
		if got := Parent(c.in); got != c.parent {
			t.Errorf("Parent(%q) = %q want %q", c.in, got, c.parent)
		}
		if got := Base(c.in); got != c.base {
			t.Errorf("Base(%q) = %q want %q", c.in, got, c.base)
		}
	}
}

func TestReserved(t *testing.T) {
	for _, p := range []string{"/.ptlixfs", "/.ptlixfs/meta.json", "/.ptlixfs/anything/deep"} {
		if !IsReserved(p) {
			t.Errorf("IsReserved(%q) = false, want true", p)
		}
	}
	for _, p := range []string{"/", "/a", "/.ptlixfsx", "/x/.ptlixfs"} {
		if IsReserved(p) {
			t.Errorf("IsReserved(%q) = true, want false", p)
		}
	}
	if MetaPath != "/.ptlixfs/meta.json" {
		t.Errorf("sidecar path moved to %q; the protocol doc pins it", MetaPath)
	}
}

func TestToFromLix(t *testing.T) {
	if _, err := ToLixFile("/"); err == nil {
		t.Error("the root directory is not a file and must be refused by ToLixFile")
	}
	got, err := ToLixFile("/a/b.txt")
	if err != nil || got != "/a/b.txt" {
		t.Errorf("ToLixFile = %q,%v", got, err)
	}
	// A directory is addressed without a trailing slash on the wire.
	for in, want := range map[string]string{"/": "/", "/a": "/a", "/a/": "/a"} {
		got, err := ToLixDir(in)
		if err != nil || got != want {
			t.Errorf("ToLixDir(%q) = %q,%v want %q", in, got, err, want)
		}
	}
	// FromLix tolerates rows written by something other than ptlixfs.
	for in, want := range map[string]string{"/a/b": "/a/b", "a/b": "/a/b", "/a/b/": "/a/b"} {
		got, err := FromLix(in)
		if err != nil || got != want {
			t.Errorf("FromLix(%q) = %q,%v want %q", in, got, err, want)
		}
	}
	if _, err := FromLix(""); err == nil {
		t.Error("FromLix(\"\") must error")
	}
}

func TestRoundTrip(t *testing.T) {
	// POSIX path -> lix_file path -> POSIX path must be the identity for every
	// path we are willing to accept.
	for _, p := range []string{"/a", "/a/b", "/a/b/c.txt", "/spaces are ok/x"} {
		lix, err := ToLixFile(p)
		if err != nil {
			t.Fatalf("ToLixFile(%q): %v", p, err)
		}
		back, err := FromLix(lix)
		if err != nil {
			t.Fatalf("FromLix(%q): %v", lix, err)
		}
		if back != p {
			t.Errorf("round trip %q -> %q -> %q", p, lix, back)
		}
	}
}

func TestHasPrefixDir(t *testing.T) {
	if !HasPrefixDir("/a", "/a/b") {
		t.Error("/a/b is under /a")
	}
	if HasPrefixDir("/a", "/ab") {
		t.Error("/ab is NOT under /a: the check must be component-aware")
	}
	if !HasPrefixDir("/", "/anything") {
		t.Error("everything is under /")
	}
	if !HasPrefixDir("/a", "/a") {
		t.Error("a path is under itself")
	}
}
