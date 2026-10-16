package main

import (
	"os/exec"
	"strings"
	"testing"
)

func TestFstrimBytesReadsBothImplementations(t *testing.T) {
	for out, want := range map[string]int64{
		"/: 19.6 GiB (21002960896 bytes) trimmed\n":         21002960896, // util-linux
		"/: 21002960896 bytes trimmed\n":                    21002960896, // busybox
		"/: 0 B (0 bytes) trimmed":                          0,
		"fstrim: /: the discard operation is not supported": 0,
		"": 0,
	} {
		if got := fstrimBytes(out); got != want {
			t.Errorf("fstrimBytes(%q) = %d, want %d", out, got, want)
		}
	}
}

// The script runs in arbitrary images: it must try util-linux, then busybox,
// and succeed quietly in an image that has neither.
func TestGuestTrimScriptIsHarmlessWithoutFstrim(t *testing.T) {
	cmd := exec.Command("sh", "-c", guestTrimScript)
	cmd.Env = []string{"PATH=/nonexistent"}
	out, err := cmd.CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "" {
		t.Fatalf("no fstrim, no busybox: err=%v out=%q", err, out)
	}
	if !strings.Contains(guestTrimScript, "fstrim -v /") || !strings.Contains(guestTrimScript, "busybox fstrim -v /") {
		t.Fatal("the script must trim the root with util-linux or busybox")
	}
}
