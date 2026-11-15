package main

import "testing"

// The guard refuses guest :25 unless the host's operator opts out with exactly
// PT_GUEST_SMTP=allow (any case, spaces trimmed); every other value keeps it.
func TestGuestSMTPBlockedByDefault(t *testing.T) {
	for _, tc := range []struct {
		env     string
		blocked bool
	}{
		{"", true}, {"deny", true}, {"0", true}, {"allowed", true},
		{"allow", false}, {" ALLOW ", false},
	} {
		t.Setenv("PT_GUEST_SMTP", tc.env)
		if got := guestSMTPBlocked(); got != tc.blocked {
			t.Errorf("PT_GUEST_SMTP=%q: blocked=%v, want %v", tc.env, got, tc.blocked)
		}
	}
}
