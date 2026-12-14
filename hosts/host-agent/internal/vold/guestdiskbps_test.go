package vold

import (
	"os"
	"strings"
	"testing"
)

// A sandbox whose org has its own disk rate gets backpressure's usable floor
// from it; every other sandbox from the host's GuestDiskBps.
func TestGuestDiskBpsIsPerSandbox(t *testing.T) {
	c := Config{GuestDiskBps: 200_000_000, GuestDiskBpsFor: func(id string) int64 {
		if id == "sbx_fast" {
			return 2_000_000_000
		}
		return 0
	}}
	if got := c.guestDiskBps("sbx_fast"); got != 2_000_000_000 {
		t.Errorf("sbx_fast = %d", got)
	}
	if got := c.guestDiskBps("sbx_other"); got != 200_000_000 {
		t.Errorf("sbx_other = %d, want the host's", got)
	}
	if got := (Config{GuestDiskBps: 200_000_000}).guestDiskBps("sbx_fast"); got != 200_000_000 {
		t.Errorf("no per-sandbox function = %d, want the host's", got)
	}
	if bpUsable(c.guestDiskBps("sbx_fast")) <= bpUsable(c.guestDiskBps("sbx_other")) {
		t.Error("the faster sandbox's usable floor is not higher")
	}
	b, err := os.ReadFile("backpressure.go")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "bpUsable(m.d.cfg.guestDiskBps(m.SandboxID()))") {
		t.Error("the backpressure check does not use the mount's sandbox rate")
	}
}
