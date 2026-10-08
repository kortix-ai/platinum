package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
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

// The heartbeat reads inventory from presenceRefreshLoop instead of walking
// the chunk cache itself (that walk stalled prod beats by up to 114 s). This
// pins that the refresher alone produces the full report: template list,
// chunk totals, and the storage panel's cas-chunks category.
func TestPresenceRefreshLoopReportsInventory(t *testing.T) {
	oldRoot := dataRoot
	dataRoot = t.TempDir()
	latestChunkTotals.Store(nil)
	latestPresence.Store(nil)
	latestDiskUsage.Store(nil)
	t.Cleanup(func() { dataRoot = oldRoot })
	if err := os.MkdirAll(filepath.Join(dataRoot, "templates", "tpl-a"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataRoot, "templates", "tpl-a", "rootfs.ext4"), []byte("rootfs"), 0644); err != nil {
		t.Fatal(err)
	}
	for _, sha := range []string{"aa01", "aa02", "bb01"} {
		dir := filepath.Join(dataRoot, "cas-chunks", sha[:2])
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, sha), make([]byte, 100), 0644); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	go func() { presenceRefreshLoop(ctx); close(stopped) }()
	// Runs before the dataRoot restore above (cleanups are LIFO): the loop
	// must be done reading dataRoot before the test puts it back.
	t.Cleanup(func() { cancel(); <-stopped })

	// The template scan runs every 5 s and copies the chunk totals the walker
	// published last; the first scan can beat the first walk, so allow three
	// scan periods (the race detector slows the walk enough to hit that).
	deadline := time.Now().Add(15 * time.Second)
	for {
		p, du := latestPresence.Load(), currentDiskUsage()
		if p != nil && du != nil && p.CasChunksCount == 3 {
			if p.CasChunksBytes != 300 || len(p.Templates) != 1 || !p.Templates[0].HasRootfs {
				t.Fatalf("presence: %+v", *p)
			}
			for _, c := range du.Categories {
				if c.Name == "cas-chunks" && c.Count == 3 && c.Bytes == 300 {
					return
				}
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("refresher never reported the inventory: presence=%v disk=%v", p, du)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
