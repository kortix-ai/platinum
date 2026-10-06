package main

import (
	"strings"
	"testing"
)

// The embedded script is the one infra/scripts ships (byte parity is enforced
// by infra/test/pt-tmp-migrate.test.sh); here: it is really the migrator.
func TestPtTmpMigrateScriptIsEmbedded(t *testing.T) {
	for _, want := range []string{"# >>> pt-tmp", "pt-init: patched", "sweeper: swept now", "setsid sh -c"} {
		if !strings.Contains(ptTmpMigrateScript, want) {
			t.Fatalf("embedded pt-tmp-migrate.sh lacks %q", want)
		}
	}
}

// Every restore runs the migrator; only a run that changed something, or
// failed, may log. The steady state is silent.
func TestGuestTmpMigrateChanged(t *testing.T) {
	cases := []struct {
		out  string
		want bool
	}{
		{"pt-init: patched; the next cold boot mounts /tmp on disk\nsweeper: swept now, and hourly until the next cold boot\n/tmp: 3 of 1958 MB used", true},
		{"pt-init: already mounts /tmp on disk\nsweeper: swept now, and hourly until the next cold boot", true},
		{"pt-init: already mounts /tmp on disk\n/tmp: 1 of 4931 MB used", false},
		{"pt-init: no tmpfs /tmp line; left alone", false},
	}
	for _, c := range cases {
		if got := guestTmpMigrateChanged(c.out); got != c.want {
			t.Fatalf("guestTmpMigrateChanged(%q) = %v, want %v", c.out, got, c.want)
		}
	}
}

// Every guest boots with /tmp on tmpfs unless the host lets the disk image back.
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
