package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A capped log must keep its head, keep taking the VMM's O_APPEND writes after
// the cut, and hand back those latest writes as the crash tail.
func TestCHLogCapKeepsHeadAndTail(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, chLogName)
	vmm, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer vmm.Close()
	vmm.WriteString("UFFD handler: prefault done\n" + strings.Repeat("x", 4096))

	if !capCHLog(path, 1024, 64) {
		t.Fatal("log over the cap was not cut")
	}
	vmm.WriteString("thread 'vmm' panicked at boom\n")

	b, _ := os.ReadFile(path)
	if int64(len(b)) > 64+256 {
		t.Fatalf("log not bounded: %d bytes", len(b))
	}
	if !strings.HasPrefix(string(b), "UFFD handler: prefault done") {
		t.Fatalf("head lost: %q", b)
	}
	if tail := chLogTail(dir, chLogTailBytes); !strings.Contains(tail, "panicked at boom") {
		t.Fatalf("tail missing the post-cut write: %s", tail)
	}
	if capCHLog(path, 1024, 64) {
		t.Fatal("log under the cap was cut")
	}
}
