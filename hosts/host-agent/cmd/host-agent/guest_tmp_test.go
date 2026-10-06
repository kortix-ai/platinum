package main

import "testing"

func TestGuestTmpStaysOnTmpfsUnlessAsked(t *testing.T) {
	t.Setenv("PT_GUEST_TMP_DISK", "")
	if got := guestTmpArg(); got != " PT_TMP_DEV=/proc/pt-tmp-off" {
		t.Fatalf("default = %q", got)
	}
	t.Setenv("PT_GUEST_TMP_DISK", "1")
	if got := guestTmpArg(); got != "" {
		t.Fatalf("PT_GUEST_TMP_DISK=1 = %q", got)
	}
}
