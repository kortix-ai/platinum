package ublk

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// 2026-10-10: a host at the driver's default cap (64) failed every volume
// mount with ADD_DEV EACCES. The daemon raises the cap, and the host pages at
// NearLimitPct before it is reached.
func TestDeviceCapRaisedAndNearLimit(t *testing.T) {
	dir := t.TempDir()
	limitPath, charDir = filepath.Join(dir, "ublks_max"), filepath.Join(dir, "ublk-char")
	t.Cleanup(func() {
		limitPath, charDir = "/sys/module/ublk_drv/parameters/ublks_max", "/sys/class/ublk-char"
	})
	if err := os.WriteFile(limitPath, []byte("64\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(charDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mkdevs := func(n int) {
		for i := range n {
			_ = os.WriteFile(filepath.Join(charDir, fmt.Sprintf("ublkc%d", i)), nil, 0o644)
		}
	}

	mkdevs(52) // 81% of the default cap
	if n, limit, near := NearLimit(); !near || n != 52 || limit != 64 {
		t.Fatalf("at 52/64: n=%d limit=%d near=%v, want a page", n, limit, near)
	}
	if got, err := EnsureLimit(DeviceCap); err != nil || got != DeviceCap {
		t.Fatalf("EnsureLimit = %d, %v; want %d", got, err, DeviceCap)
	}
	if _, _, near := NearLimit(); near {
		t.Fatal("52 devices under the raised cap should not page")
	}
	// A cap an operator set higher stays.
	if err := os.WriteFile(limitPath, []byte("4096"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, _ := EnsureLimit(DeviceCap); got != 4096 {
		t.Fatalf("EnsureLimit lowered a higher cap to %d", got)
	}
}
