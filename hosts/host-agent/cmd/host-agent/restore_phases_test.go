package main

import (
	"strings"
	"testing"
)

// The restore's TOTAL line breaks ch= into its steps. On a busy prod host
// (us-east EPYC, 2026-12-11) ch= was 460 ms with clone= 150 ms, and the other
// ~300 ms (jail and chown, TAP, config, hot-page prepare, CH's systemd scope)
// had no number. clone= stays right after ch= for the parsers that expect it.
func TestRestoreTotalLineBreaksDownCh(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	want := "restoreClone TOTAL=%dms ch=%dms clone=%dms warm=%dms(%s) jail=%dms tapup=%dms cfg=%dms hot=%dms launch=%dms resume=%dms"
	if !strings.Contains(fn, want) {
		t.Fatalf("restoreCloneFrom's TOTAL line does not break ch= into jail/tapup/cfg/hot/launch (want %q)", want)
	}
	for _, mark := range []string{"tJail := time.Now()", "tCloned := time.Now()", "tTap := time.Now()", "tLaunch := time.Now()"} {
		if !strings.Contains(fn, mark) {
			t.Fatalf("restoreCloneFrom lacks %q", mark)
		}
	}
}
