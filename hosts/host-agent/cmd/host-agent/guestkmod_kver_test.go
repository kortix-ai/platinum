package main

import (
	"os"
	"path/filepath"
	"testing"
)

// An ELF vmlinux is what get-vmlinux.sh stages now. `file -b` calls it
// "ELF 64-bit LSB executable, x86-64, version 1 (SYSV)" — reading the token
// after "version" would give "1" and stage modules for a kernel named 1.
func TestGuestKverReadsElfVmlinuxBanner(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "vmlinux")
	img := make([]byte, 0, 4096)
	img = append(img, 0x7f, 'E', 'L', 'F')
	img = append(img, make([]byte, 2000)...)
	img = append(img, []byte("Linux version 6.8.0-88-generic (buildd@lcy02) #89-Ubuntu SMP\x00")...)
	img = append(img, make([]byte, 1000)...)
	if err := os.WriteFile(p, img, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := guestKverFromVmlinux(p)
	if err != nil {
		t.Fatalf("guestKverFromVmlinux: %v", err)
	}
	if got != "6.8.0-88-generic" {
		t.Fatalf("kver = %q, want 6.8.0-88-generic", got)
	}
}

// The banner can sit across a read boundary; the scan overlaps for that reason.
func TestGuestKverBannerAcrossChunkBoundary(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "vmlinux")
	img := make([]byte, (1<<20)-8)
	copy(img, []byte{0x7f, 'E', 'L', 'F'})
	img = append(img, []byte("Linux version 6.16.9+ (ch@builder)\x00")...)
	img = append(img, make([]byte, 4096)...)
	if err := os.WriteFile(p, img, 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := guestKverFromVmlinux(p)
	if err != nil {
		t.Fatalf("guestKverFromVmlinux: %v", err)
	}
	if got != "6.16.9+" {
		t.Fatalf("kver = %q, want 6.16.9+", got)
	}
}

// No banner at all is an error, not a wrong answer.
func TestGuestKverRefusesAnImageWithNoBanner(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "vmlinux")
	if err := os.WriteFile(p, append([]byte{0x7f, 'E', 'L', 'F'}, make([]byte, 4096)...), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := guestKverFromVmlinux(p); err == nil {
		t.Fatalf("expected an error, got kver %q", got)
	}
}

func TestPlausibleKver(t *testing.T) {
	for _, s := range []string{"6.8.0-88-generic", "6.16.9+", "5.15.0"} {
		if !plausibleKver(s) {
			t.Errorf("plausibleKver(%q) = false", s)
		}
	}
	for _, s := range []string{"1", "", "(SYSV)", "x86-64"} {
		if plausibleKver(s) {
			t.Errorf("plausibleKver(%q) = true", s)
		}
	}
}
