package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// tarOf writes hdrs (with bodies for regular files) as one tar stream.
func tarOf(t *testing.T, entries []tarEntry) []byte {
	t.Helper()
	var b bytes.Buffer
	tw := tar.NewWriter(&b)
	for _, e := range entries {
		h := e.hdr
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(e.body))
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatalf("write %q: %v", h.Name, err)
		}
		if len(e.body) > 0 {
			if _, err := tw.Write(e.body); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

type tarEntry struct {
	hdr  tar.Header
	body []byte
}

func readBack(t *testing.T, raw []byte) []tarEntry {
	t.Helper()
	var out []tarEntry
	tr := tar.NewReader(bytes.NewReader(raw))
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return out
		}
		if err != nil {
			t.Fatalf("read back: %v", err)
		}
		body, _ := io.ReadAll(tr)
		out = append(out, tarEntry{hdr: *h, body: body})
	}
}

// The 2026-11-16 Dev reproduction: a context whose Dockerfile is a device node.
// Every special kind is refused, and nothing of it reaches tar.
func TestFilterContextTarRefusesSpecialFiles(t *testing.T) {
	mt := time.Unix(1700000000, 0)
	for _, tc := range []struct {
		typ  byte
		kind string
	}{
		{tar.TypeChar, "character device"},
		{tar.TypeBlock, "block device"},
		{tar.TypeFifo, "named pipe"},
		{'X', "tar entry of type"},
	} {
		raw := tarOf(t, []tarEntry{
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "hello.txt", Mode: 0o644, ModTime: mt}, body: []byte("hi\n")},
			{hdr: tar.Header{Typeflag: tc.typ, Name: "Dockerfile", Mode: 0o666, Devmajor: 1, Devminor: 5, ModTime: mt}},
			{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "after.txt", Mode: 0o644, ModTime: mt}, body: []byte("x")},
		})
		var out bytes.Buffer
		err := filterContextTar(&out, bytes.NewReader(raw), 0)
		var ee *contextEntryError
		if !errors.As(err, &ee) || !strings.Contains(err.Error(), tc.kind) || !strings.Contains(err.Error(), `"Dockerfile"`) {
			t.Fatalf("type %q: want a refusal naming %q and the entry, got %v", tc.typ, tc.kind, err)
		}
		// Only the entry before the refusal was written; the device never was.
		for _, e := range readBackPartial(out.Bytes()) {
			if e != "hello.txt" {
				t.Fatalf("type %q: %q reached tar", tc.typ, e)
			}
		}
	}
}

// readBackPartial lists the names in a tar stream the filter abandoned midway.
func readBackPartial(raw []byte) []string {
	var names []string
	tr := tar.NewReader(bytes.NewReader(raw))
	for {
		h, err := tr.Next()
		if err != nil {
			return names
		}
		names = append(names, h.Name)
	}
}

// Everything a real context carries comes out the other side unchanged: names
// (long, nested, non-ASCII), dirs, symlinks, hard links, modes incl. setuid,
// owners and mtimes. A PAX global header (git archive) is dropped, not refused.
func TestFilterContextTarKeepsOrdinaryContexts(t *testing.T) {
	mt := time.Unix(1700000000, 0)
	long := strings.Repeat("d", 120) + "/" + strings.Repeat("f", 120) + ".txt"
	in := []tarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "pax_global_header", PAXRecords: map[string]string{"comment": "0123456789abcdef0123456789abcdef01234567"}}},
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "src/", Mode: 0o755, ModTime: mt, Uid: 1000, Gid: 1000, Uname: "dev", Gname: "dev"}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "Dockerfile", Mode: 0o644, ModTime: mt}, body: []byte("FROM alpine:3.20\nCOPY . /app\n")},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "src/run.sh", Mode: 0o4755, ModTime: mt}, body: []byte("#!/bin/sh\necho ok\n")},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "src/empty", Mode: 0o600, ModTime: mt}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: long, Mode: 0o644, ModTime: mt}, body: bytes.Repeat([]byte("z"), 70000)},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "src/ünï.txt", Mode: 0o644, ModTime: mt}, body: []byte("u")},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "src/link", Linkname: "run.sh", Mode: 0o777, ModTime: mt}},
		{hdr: tar.Header{Typeflag: tar.TypeLink, Name: "src/hard", Linkname: "src/run.sh", Mode: 0o4755, ModTime: mt}},
	}
	var out bytes.Buffer
	if err := filterContextTar(&out, bytes.NewReader(tarOf(t, in)), 0); err != nil {
		t.Fatal(err)
	}
	got := readBack(t, out.Bytes())
	want := in[1:] // the global header is dropped
	if len(got) != len(want) {
		t.Fatalf("got %d entries, want %d", len(got), len(want))
	}
	for i, w := range want {
		g := got[i]
		if g.hdr.Typeflag != w.hdr.Typeflag || g.hdr.Name != w.hdr.Name || g.hdr.Linkname != w.hdr.Linkname ||
			g.hdr.Mode != w.hdr.Mode || g.hdr.Uid != w.hdr.Uid || g.hdr.Gid != w.hdr.Gid ||
			g.hdr.Uname != w.hdr.Uname || g.hdr.Gname != w.hdr.Gname || !g.hdr.ModTime.Equal(w.hdr.ModTime) ||
			!bytes.Equal(g.body, w.body) {
			t.Fatalf("entry %d changed:\n got  %+v\n want %+v", i, g.hdr, w.hdr)
		}
	}
}

// File bytes written count against the limit too: a sparse entry is written
// out whole, so it must not inflate past the cap the gunzip already enforces.
func TestFilterContextTarCapsFileBytes(t *testing.T) {
	raw := tarOf(t, []tarEntry{{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "a", Mode: 0o644}, body: make([]byte, 64)}})
	if err := filterContextTar(io.Discard, bytes.NewReader(raw), 63); !errors.Is(err, errInflateLimit) {
		t.Fatalf("want errInflateLimit, got %v", err)
	}
	if err := filterContextTar(io.Discard, bytes.NewReader(raw), 64); err != nil {
		t.Fatalf("at the limit: %v", err)
	}
}

// End to end through the real tar: the device-node context fails with the
// refusal, and no Dockerfile of any kind lands in the build dir.
func TestExtractContextCappedRefusesDeviceNode(t *testing.T) {
	if _, err := exec.LookPath("tar"); err != nil {
		t.Skip("no tar")
	}
	raw := tarOf(t, []tarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "hello.txt", Mode: 0o644}, body: []byte("hi\n")},
		{hdr: tar.Header{Typeflag: tar.TypeChar, Name: "Dockerfile", Mode: 0o644, Devmajor: 5, Devminor: 0}},
	})
	tgz := filepath.Join(t.TempDir(), "ctx.tar.gz")
	if err := os.WriteFile(tgz, gz(t, raw), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	_, err := extractContextCapped(tgz, dir, 16<<20, func(cmd *exec.Cmd) ([]byte, error) { return cmd.CombinedOutput() })
	if err == nil || !strings.Contains(err.Error(), "character device") {
		t.Fatalf("want the device refusal, got %v", err)
	}
	if _, serr := os.Lstat(filepath.Join(dir, "Dockerfile")); !os.IsNotExist(serr) {
		t.Fatalf("Dockerfile exists after a refused extract: %v", serr)
	}
}

// A git-archive style context (PAX global header first) still extracts.
func TestExtractContextCappedGitArchiveContext(t *testing.T) {
	if _, err := exec.LookPath("tar"); err != nil {
		t.Skip("no tar")
	}
	raw := tarOf(t, []tarEntry{
		{hdr: tar.Header{Typeflag: tar.TypeXGlobalHeader, Name: "pax_global_header", PAXRecords: map[string]string{"comment": "abc"}}},
		{hdr: tar.Header{Typeflag: tar.TypeDir, Name: "sub/", Mode: 0o755}},
		{hdr: tar.Header{Typeflag: tar.TypeReg, Name: "Dockerfile", Mode: 0o644}, body: []byte("FROM scratch\n")},
		{hdr: tar.Header{Typeflag: tar.TypeSymlink, Name: "sub/df", Linkname: "../Dockerfile"}},
	})
	tgz := filepath.Join(t.TempDir(), "ctx.tar.gz")
	var b bytes.Buffer
	zw := gzip.NewWriter(&b)
	zw.Write(raw)
	zw.Close()
	if err := os.WriteFile(tgz, b.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if out, err := extractContextCapped(tgz, dir, 16<<20, func(cmd *exec.Cmd) ([]byte, error) { return cmd.CombinedOutput() }); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "sub", "df")); err != nil || string(b) != "FROM scratch\n" {
		t.Fatalf("context not extracted: %v %q", err, b)
	}
}

func TestRequireDockerfileFile(t *testing.T) {
	dir := t.TempDir()
	ok := filepath.Join(dir, "Dockerfile")
	if err := os.WriteFile(ok, []byte("FROM scratch\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := requireDockerfileFile(ok); err != nil {
		t.Fatalf("regular Dockerfile refused: %v", err)
	}
	fifo := filepath.Join(dir, "fifo")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := requireDockerfileFile(fifo); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("FIFO: %v", err)
	}
	if err := requireDockerfileFile(dir); err == nil || !strings.Contains(err.Error(), "not a regular file") {
		t.Fatalf("directory: %v", err)
	}
	big := filepath.Join(dir, "big")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	f.Truncate(maxDockerfileBytes + 1) // sparse: no real disk
	f.Close()
	if err := requireDockerfileFile(big); err == nil || !strings.Contains(err.Error(), "at most") {
		t.Fatalf("oversized: %v", err)
	}
	if err := requireDockerfileFile(filepath.Join(dir, "missing")); err == nil {
		t.Fatal("missing Dockerfile accepted")
	}
}

func TestBuildSitesRequireRegularDockerfile(t *testing.T) {
	src, err := os.ReadFile("templates.go")
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(src), "requireDockerfileFile("); n < 2 {
		t.Fatalf("want the context and git build sites to check the Dockerfile kind (2), found %d", n)
	}
}
