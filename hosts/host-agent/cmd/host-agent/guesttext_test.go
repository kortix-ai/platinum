package main

import (
	"strings"
	"testing"
)

func TestGuestTextNeutralisesForgedLines(t *testing.T) {
	forged := "x\n2026/11/16 12:00:00 [host-agent] op=sandbox.stop sbx_victim paused\x1b[2K\r‮evil"
	got := guestText(forged)
	if strings.ContainsAny(got, "\n\r\x1b‮") {
		t.Fatalf("control or format characters survived: %q", got)
	}
	if !strings.Contains(got, "op=sandbox.stop") {
		t.Fatalf("plain text was lost: %q", got)
	}
}

func TestGuestTextKeepsWordsAndCaps(t *testing.T) {
	for _, s := range []string{"unknown op fs_freeze", "already frozen", "fsfreeze: /: Operation not supported"} {
		if got := guestText(s); got != s {
			t.Fatalf("%q became %q", s, got)
		}
	}
	long := strings.Repeat("é", 5000)
	got := guestText(long)
	if n := len([]rune(got)); n != guestTextMax+1 || !strings.HasSuffix(got, "…") {
		t.Fatalf("cut to %d runes (%q…)", n, got[:20])
	}
	if got := guestText("bad\xffutf8"); got != "bad?utf8" {
		t.Fatalf("invalid UTF-8 kept: %q", got)
	}
}
