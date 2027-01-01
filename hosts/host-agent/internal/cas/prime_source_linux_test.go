//go:build linux

package cas

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"testing"
)

func TestPrimeSourceRangeKernelCoW(t *testing.T) {
	dir := t.TempDir()
	withChunkCache(t, dir)
	src, err := os.CreateTemp(dir, "source")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	data := bytes.Repeat([]byte{0x73}, 8192)
	if _, err := src.Write(data); err != nil {
		t.Fatal(err)
	}
	probe, err := os.CreateTemp(dir, "probe")
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	if err := cloneSourceRange(probe, src, 4096, 4096); err != nil {
		t.Skipf("filesystem lacks range reflink: %v", err)
	}
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	if !primeSourceRange(sha, data, src, 0) {
		t.Fatal("kernel clone not published")
	}
	if _, err := src.WriteAt(bytes.Repeat([]byte{0x74}, 8192), 0); err != nil {
		t.Fatal(err)
	}
	if err := src.Truncate(0); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(LocalChunkPath(sha))
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("cache followed source changes", err)
	}
}
