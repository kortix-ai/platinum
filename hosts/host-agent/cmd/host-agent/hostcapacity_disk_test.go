package main

import (
	"os"
	"strings"
	"testing"
)

// hosts.disk_total_gb is the ceiling the scheduler places against. It must be
// the data disk's SIZE. It was its free space from the day hostCapacity was
// written, so every agent restart on a fuller disk lowered the fleet's
// capacity: prod 2026-09-15, 1,165 GB registered on a 6,940 GB disk, every
// 20 GB create refused with 1.4 TB free.
func TestHostCapacityRegistersTheDiskSizeNotItsFreeSpace(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	i := strings.Index(string(src), "func hostCapacity()")
	if i < 0 {
		t.Fatal("hostCapacity not found")
	}
	end := i + 4000
	if end > len(src) {
		end = len(src)
	}
	body := string(src)[i:end]
	if !strings.Contains(body, "df -BG --output=size /var/platinum/data") {
		t.Fatal("hostCapacity must register the data disk's size (`df --output=size`)")
	}
	if strings.Contains(body, "--output=avail") {
		t.Fatal("hostCapacity registers FREE space as the disk total again - the scheduler's ceiling would shrink on every restart")
	}
}
