package main

import "testing"

// The host may raise the warm builder's RAM cap (burst VMs snapshot a 16 GiB image), never past the ceiling;
// unset, empty, zero or junk keep the default.
func TestWarmCaptureMaxRamFollowsTheHostSetting(t *testing.T) {
	for _, c := range []struct {
		env  string
		want int
	}{
		{"", warmCaptureMaxRamMb},
		{"0", warmCaptureMaxRamMb},
		{"junk", warmCaptureMaxRamMb},
		{"-5", warmCaptureMaxRamMb},
		{"16384", 16384},
		{"999999", warmCaptureMaxRamCeilMb},
	} {
		t.Setenv("PT_SNAPSHOT_WARM_MAX_RAM_MB", c.env)
		if got := warmCaptureMaxRam(); got != c.want {
			t.Errorf("PT_SNAPSHOT_WARM_MAX_RAM_MB=%q: %d, want %d", c.env, got, c.want)
		}
	}
}

// A 16 GiB burst-VM snapshot is skipped at the default cap and captured past the size gate when the host
// raises it (the capture then goes on to its MemAvailable check and slot as before).
func TestWarmCaptureSizeGateUsesTheHostCap(t *testing.T) {
	t.Setenv("PT_SNAPSHOT_WARM_MAX_RAM_MB", "")
	if 16384 <= warmCaptureMaxRam() {
		t.Fatalf("the default cap admits a 16 GiB guest")
	}
	t.Setenv("PT_SNAPSHOT_WARM_MAX_RAM_MB", "16384")
	if 16384 > warmCaptureMaxRam() {
		t.Fatalf("a host cap of 16384 still refuses a 16 GiB guest")
	}
}
