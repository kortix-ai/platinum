package main

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestScanDiskCapacityEncodesEmptyCategoriesAsArray(t *testing.T) {
	original := dataRoot
	t.Cleanup(func() { dataRoot = original })
	dataRoot = t.TempDir()

	diskBreakdownMu.Lock()
	lastDiskBreakdown = nil
	diskBreakdownMu.Unlock()

	b, err := json.Marshal(scanDiskCapacity())
	if err != nil {
		t.Fatal(err)
	}
	if string(b) == "" || !json.Valid(b) {
		t.Fatalf("invalid JSON: %q", b)
	}
	var wire struct {
		Categories []diskBreakdownCategory `json:"categories"`
	}
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	if wire.Categories == nil {
		t.Fatalf("categories encoded as null instead of []: %s", b)
	}
}

func TestScanDiskCapacityRefreshesStatfsWithoutWalkingCategories(t *testing.T) {
	original := dataRoot
	t.Cleanup(func() { dataRoot = original })
	dataRoot = t.TempDir()

	diskBreakdownMu.Lock()
	lastDiskBreakdown = []diskBreakdownCategory{{Name: "templates", Bytes: 7, Count: 1}}
	diskBreakdownMu.Unlock()

	before := scanDiskCapacity()
	if before.FsTotalBytes <= 0 || before.FsAvailBytes <= 0 {
		t.Fatalf("expected live statfs values, got total=%d avail=%d", before.FsTotalBytes, before.FsAvailBytes)
	}
	if len(before.Categories) != 1 || before.Categories[0].Bytes != 7 {
		t.Fatalf("expected cached breakdown, got %#v", before.Categories)
	}

	p := filepath.Join(dataRoot, "capacity-probe")
	payload := make([]byte, 8<<20)
	if _, err := rand.Read(payload); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	after := scanDiskCapacity()
	if after.FsAvailBytes >= before.FsAvailBytes {
		t.Fatalf("expected fresh lower availability after allocation: before=%d after=%d", before.FsAvailBytes, after.FsAvailBytes)
	}
	if len(after.Categories) != 1 || after.Categories[0].Bytes != 7 {
		t.Fatalf("capacity refresh unexpectedly walked/replaced categories: %#v", after.Categories)
	}
}
