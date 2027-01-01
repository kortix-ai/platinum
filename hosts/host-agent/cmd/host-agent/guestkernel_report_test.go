package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeFakeVmlinux(t *testing.T, path, kver string, mtime time.Time) {
	t.Helper()
	img := append([]byte{0x7f, 'E', 'L', 'F'}, make([]byte, 4096)...)
	img = append(img, []byte("Linux version "+kver+" (buildd@test) #1 SMP\x00")...)
	if err := os.WriteFile(path, img, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
}

// The report follows the staged image: a re-staged vmlinux (rig 2026-10-14:
// 7.0.0-15 replaced by 7.0.0-29) must reach the control plane on the next beat,
// or placement keeps sending the host templates it can no longer boot.
func TestReportedGuestKernelFollowsTheStagedImage(t *testing.T) {
	p := filepath.Join(t.TempDir(), "vmlinux")
	if got := guestKernelAt(p); got != "" {
		t.Fatalf("missing image reported %q, want \"\"", got)
	}
	t0 := time.Unix(1_790_000_000, 0)
	writeFakeVmlinux(t, p, "7.0.0-15-generic", t0)
	if got := guestKernelAt(p); got != "7.0.0-15-generic" {
		t.Fatalf("got %q, want 7.0.0-15-generic", got)
	}
	writeFakeVmlinux(t, p, "7.0.0-29-generic", t0.Add(time.Minute))
	if got := guestKernelAt(p); got != "7.0.0-29-generic" {
		t.Fatalf("after re-stage got %q, want 7.0.0-29-generic", got)
	}
	// An image with no readable version is unknown, not the last good answer.
	if err := os.WriteFile(p, append([]byte{0x7f, 'E', 'L', 'F'}, make([]byte, 8192)...), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := guestKernelAt(p); got != "" {
		t.Fatalf("unreadable image reported %q, want \"\"", got)
	}
}
