package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDiskUsageIncludesWarmSnapshots(t *testing.T) {
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = oldRoot })
	root := filepath.Join(dataRoot, "snapshot-templates", "stateful-test")
	if err := os.MkdirAll(root, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "memory-ranges"), []byte("snapshot"), 0600); err != nil {
		t.Fatal(err)
	}
	du := scanDiskUsage()
	for _, category := range du.Categories {
		if category.Name == "snapshot-templates" {
			if category.Bytes != 8 || category.Count != 1 {
				t.Fatalf("missing warm snapshot bytes: %+v", category)
			}
			return
		}
	}
	t.Fatal("warm snapshots missing from disk usage")
}
