package main

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// The relay follows pt_guest_in: no vsock path to the cache for guests the
// bridge path keeps out.
func TestRcRelayGuestsAllowed(t *testing.T) {
	for _, c := range []struct {
		name  string
		g     l2iso.GuestInput
		port  int
		allow bool
	}{
		{"enforce, nothing opened", l2iso.GuestInput{Mode: l2iso.ModeEnforce}, 7470, false},
		{"enforce, other ports only", l2iso.GuestInput{Mode: l2iso.ModeEnforce, ExtraTCP: []string{"5000", "9000-9010"}}, 7470, false},
		{"enforce, the cache port", l2iso.GuestInput{Mode: l2iso.ModeEnforce, ExtraTCP: []string{"5000", "7470"}}, 7470, true},
		{"enforce, a range holding it", l2iso.GuestInput{Mode: l2iso.ModeEnforce, ExtraTCP: []string{"7000-8000"}}, 7470, true},
		{"enforce, a moved cache port", l2iso.GuestInput{Mode: l2iso.ModeEnforce, ExtraTCP: []string{"7470"}}, 7471, false},
		{"audit", l2iso.GuestInput{Mode: l2iso.ModeAudit}, 7470, true},
	} {
		if got := rcRelayGuestsAllowed(c.g, c.port); got != c.allow {
			t.Errorf("%s: got %v, want %v", c.name, got, c.allow)
		}
	}
}
