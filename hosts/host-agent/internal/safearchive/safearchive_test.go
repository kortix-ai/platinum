package safearchive

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type archiveEntry struct {
	name     string
	linkname string
	typeflag byte
	body     string
}

func gzipTar(t *testing.T, entries ...archiveEntry) *bytes.Reader {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, entry := range entries {
		h := &tar.Header{
			Name:     entry.name,
			Linkname: entry.linkname,
			Typeflag: entry.typeflag,
			Mode:     0o755,
			Size:     int64(len(entry.body)),
		}
		if entry.typeflag == tar.TypeSymlink || entry.typeflag == tar.TypeLink || entry.typeflag == tar.TypeDir {
			h.Size = 0
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if entry.body != "" {
			if _, err := tw.Write([]byte(entry.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(buf.Bytes())
}

func TestExtractRejectsPathTraversal(t *testing.T) {
	dest := t.TempDir()
	outside := filepath.Join(filepath.Dir(dest), "escaped")
	err := ExtractTarGzip(gzipTar(t, archiveEntry{name: "../escaped", typeflag: tar.TypeReg, body: "owned"}), dest, DefaultLimits())
	if err == nil || !strings.Contains(err.Error(), "unsafe archive path") {
		t.Fatalf("expected traversal rejection, got %v", err)
	}
	if _, statErr := os.Stat(outside); !os.IsNotExist(statErr) {
		t.Fatalf("archive wrote outside destination: %v", statErr)
	}
}

func TestExtractRejectsAbsolutePath(t *testing.T) {
	dest := t.TempDir()
	err := ExtractTarGzip(gzipTar(t, archiveEntry{name: "/etc/platinum-owned", typeflag: tar.TypeReg, body: "owned"}), dest, DefaultLimits())
	if err == nil || !strings.Contains(err.Error(), "unsafe archive path") {
		t.Fatalf("expected absolute-path rejection, got %v", err)
	}
}

func TestExtractRejectsSymlinkAncestorEscape(t *testing.T) {
	dest := t.TempDir()
	err := ExtractTarGzip(gzipTar(t,
		archiveEntry{name: "pivot", linkname: "../../outside", typeflag: tar.TypeSymlink},
		archiveEntry{name: "pivot/owned", typeflag: tar.TypeReg, body: "owned"},
	), dest, DefaultLimits())
	if err == nil {
		t.Fatal("expected symlink escape rejection")
	}
}

func TestExtractRejectsHardlinkEscapeAndSpecialFiles(t *testing.T) {
	for _, tc := range []archiveEntry{
		{name: "hard", linkname: "../../etc/passwd", typeflag: tar.TypeLink},
		{name: "device", typeflag: tar.TypeChar},
		{name: "fifo", typeflag: tar.TypeFifo},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := ExtractTarGzip(gzipTar(t, tc), t.TempDir(), DefaultLimits())
			if err == nil {
				t.Fatalf("expected unsafe %q entry to be rejected", tc.name)
			}
		})
	}
}

func TestExtractValidArchive(t *testing.T) {
	dest := t.TempDir()
	err := ExtractTarGzip(gzipTar(t,
		archiveEntry{name: "app/", typeflag: tar.TypeDir},
		archiveEntry{name: "app/data.txt", typeflag: tar.TypeReg, body: "hello"},
		archiveEntry{name: "app/data-hard", linkname: "app/data.txt", typeflag: tar.TypeLink},
		archiveEntry{name: "app/data-link", linkname: "data.txt", typeflag: tar.TypeSymlink},
	), dest, DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"app/data.txt", "app/data-hard", "app/data-link"} {
		got, readErr := os.ReadFile(filepath.Join(dest, name))
		if readErr != nil || string(got) != "hello" {
			t.Fatalf("%s: got %q, %v", name, got, readErr)
		}
	}
}

func TestExtractEnforcesLimits(t *testing.T) {
	limits := DefaultLimits()
	limits.MaxExpandedBytes = 4
	err := ExtractTarGzip(gzipTar(t, archiveEntry{name: "large", typeflag: tar.TypeReg, body: "12345"}), t.TempDir(), limits)
	if err == nil || !strings.Contains(err.Error(), "expanded size") {
		t.Fatalf("expected expanded-size rejection, got %v", err)
	}
}
