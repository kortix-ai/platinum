package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func gz(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	if _, err := w.Write(raw); err != nil {
		t.Fatal(err)
	}
	w.Close()
	return b.Bytes()
}

func TestGunzipCappedPassesAtTheLimitAndRefusesOneByteMore(t *testing.T) {
	raw := bytes.Repeat([]byte{0}, 1<<20)
	var out bytes.Buffer
	if err := gunzipCapped(&out, bytes.NewReader(gz(t, raw)), 1<<20, "patch"); err != nil || out.Len() != 1<<20 {
		t.Fatalf("at the limit: err=%v len=%d", err, out.Len())
	}
	out.Reset()
	err := gunzipCapped(&out, bytes.NewReader(gz(t, append(raw, 0))), 1<<20, "patch")
	if err == nil || !strings.Contains(err.Error(), "decompresses past 1048576 bytes") {
		t.Fatalf("one byte over: %v", err)
	}
	if out.Len() > 1<<20+1 {
		t.Fatalf("wrote %d bytes past a 1 MiB limit", out.Len())
	}
}

func TestGunzipCappedBombStopsEarly(t *testing.T) {
	// 64 MiB of zeros gzips to ~64 KiB; with a 1 MiB limit at most limit+1 bytes are written.
	raw := make([]byte, 64<<20)
	var out bytes.Buffer
	if err := gunzipCapped(&out, bytes.NewReader(gz(t, raw)), 1<<20, "patch"); err == nil {
		t.Fatal("a bomb was inflated in full")
	}
	if out.Len() > 1<<20+1 {
		t.Fatalf("wrote %d bytes", out.Len())
	}
}

func TestGunzipCappedZeroLimitIsUnbounded(t *testing.T) {
	raw := make([]byte, 3<<20)
	var out bytes.Buffer
	if err := gunzipCapped(&out, bytes.NewReader(gz(t, raw)), 0, "patch"); err != nil || out.Len() != 3<<20 {
		t.Fatalf("err=%v len=%d", err, out.Len())
	}
}

func TestGunzipCappedRefusesNonGzip(t *testing.T) {
	if err := gunzipCapped(io.Discard, strings.NewReader("plain"), 10, "patch"); err == nil || !strings.Contains(err.Error(), "gunzip patch") {
		t.Fatalf("got %v", err)
	}
}

func TestContextInflateLimit(t *testing.T) {
	if contextInflateLimit(0) != 0 {
		t.Fatal("admin (0) must be uncapped")
	}
	if contextInflateLimit(256) != minContextInflateBytes {
		t.Fatal("a small cap must floor at 2 GiB")
	}
	if contextInflateLimit(20480) != 20480<<20 {
		t.Fatal("the default 20 GiB cap passes through")
	}
}

// The context path streams the capped gunzip into tar's stdin: a real tarball
// under the limit extracts as before; one over it fails with the limit message.
func TestExtractContextCapped(t *testing.T) {
	if _, err := exec.LookPath("tar"); err != nil {
		t.Skip("no tar")
	}
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "Dockerfile"), []byte("FROM scratch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "big"), make([]byte, 3<<20), 0o644); err != nil {
		t.Fatal(err)
	}
	tgz := filepath.Join(t.TempDir(), "ctx.tar.gz")
	if out, err := exec.Command("tar", "-czf", tgz, "-C", src, ".").CombinedOutput(); err != nil {
		t.Fatalf("tar: %v %s", err, out)
	}
	ok := t.TempDir()
	if out, err := extractContextCapped(tgz, ok, 16<<20, func(cmd *exec.Cmd) ([]byte, error) { return cmd.CombinedOutput() }); err != nil {
		t.Fatalf("under the limit: %v %s", err, out)
	}
	if b, err := os.ReadFile(filepath.Join(ok, "Dockerfile")); err != nil || string(b) != "FROM scratch\n" {
		t.Fatalf("Dockerfile not extracted: %v", err)
	}
	_, err := extractContextCapped(tgz, t.TempDir(), 1<<20, func(cmd *exec.Cmd) ([]byte, error) { return cmd.CombinedOutput() })
	if err == nil || !strings.Contains(err.Error(), "build context decompresses past") {
		t.Fatalf("over the limit: %v", err)
	}
}
