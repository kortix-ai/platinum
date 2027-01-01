package main

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// guestTextMax is the most of a guest-supplied string that reaches a host log
// line or a command error.
const guestTextMax = 200

// guestText makes a string the guest wrote (its agent's error, an exec's
// stderr) safe to put in a host log line or a command error: control and
// format characters (newlines, ANSI escapes, bidi overrides) become '?' and it
// is cut at guestTextMax runes. A guest is root in its own VM and can answer
// fs_freeze with `{"error":"x\n<a line that looks like the host agent's>"}`;
// guestSendRaw wrapped it verbatim, the stop and backup paths logged it with
// %v, and the scrub failure reached the CP as the command error, so a tenant
// could write lines into the host journal that operators and alert greps read
// (review 2026-11-16). The CP already scrubs guest text (hosts.ts
// sanitizeGuestText); this is the host side. Plain words survive, so callers'
// substring checks ("unknown op", "already frozen") still match.
func guestText(s string) string {
	var b strings.Builder
	n := 0
	for _, r := range s {
		if n == guestTextMax {
			b.WriteString("…")
			break
		}
		if r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			r = '?'
		}
		b.WriteRune(r)
		n++
	}
	return b.String()
}
