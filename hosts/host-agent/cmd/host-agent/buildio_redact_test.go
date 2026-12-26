package main

// Phase-5 log-hygiene fence (2026-07-23): the incremental build-log streamer
// redacts secrets, but redaction runs per shipped chunk. The two MID-LINE cut
// paths — force-shipping a >=maxIncompleteLine unbroken line, and resuming after
// the bounded ring dropped front bytes — could slice a credential across two
// chunks so NEITHER half matched its redactionPatterns and the raw fragment
// shipped in the clear. redactCarry + logStreamer close that; these tests fence it.

import (
	"encoding/base64"
	"strings"
	"testing"
)

// TestRedactCarryStraddleForceShipCut: a credential split across a mid-line
// force-ship cut is redacted WHOLE once its rest arrives, and no fragment of it is
// ever emitted in the clear. Uses the URL-userinfo pattern, whose two halves match
// NEITHER on their own ("https://u:secre" has no '@'; "tpw@host" has no "://u:") —
// the exact leak class per-chunk redaction had.
func TestRedactCarryStraddleForceShipCut(t *testing.T) {
	var rc redactCarry
	var got strings.Builder

	// Chunk 1: a long unbroken line (mid-line force-ship, holdTail=true) that ENDS
	// mid-secret — only the "https://deployer:secretpw" head, no closing '@host'.
	chunk1 := strings.Repeat("x", 70_000) + "fetch https://deployer:secretpw"
	got.Write(rc.push([]byte(chunk1), true))

	// Chunk 2: the continuation completes the credential and the line.
	chunk2 := "@registry.internal/image done\n"
	got.Write(rc.push([]byte(chunk2), false))

	all := got.String()
	if strings.Contains(all, "secretpw") {
		t.Fatalf("credential fragment 'secretpw' leaked in the clear across the force-ship cut")
	}
	if strings.Contains(all, "deployer:secretpw") {
		t.Fatal("raw userinfo leaked across the cut")
	}
	if !strings.Contains(all, "<REDACTED>") {
		t.Fatal("the straddling credential was never redacted at all")
	}
	// Sanity: the surrounding non-secret output is preserved (we didn't drop the world).
	if !strings.Contains(all, "registry.internal/image done") {
		t.Fatal("non-secret output around the credential was lost")
	}
}

// TestRedactCarryWholeLineRedactsPromptly: a whole-line (holdTail=false) chunk is
// redacted and shipped IMMEDIATELY — no withholding — so the fix doesn't add log
// latency to the common newline-terminated path.
func TestRedactCarryWholeLineRedactsPromptly(t *testing.T) {
	var rc redactCarry
	out := rc.push([]byte("pull https://user:p4ssw0rd@registry.io/base:latest\n"), false)
	if len(out) == 0 {
		t.Fatal("a whole newline-terminated line must ship immediately, not be withheld")
	}
	s := string(out)
	if strings.Contains(s, "p4ssw0rd") {
		t.Fatalf("password leaked in a whole-line chunk: %q", s)
	}
	if !strings.Contains(s, "<REDACTED>") {
		t.Fatalf("whole-line credential not redacted: %q", s)
	}
	if rc.carry != nil {
		t.Fatal("a safe (newline) cut must not leave a carry withheld")
	}
}

// TestLogStreamerDropGapDiscardsMidSecretLine: after the ring drops front bytes,
// the resumed snapshot starts MID-LINE. The streamer must RESYNC to the next line
// boundary and discard the partial leading line — so a credential whose prefix was
// dropped (leaving only an unmatched tail like "TAILSECRET@host") is never shipped
// in the clear. Constructs the post-drop syncBuffer state directly for determinism.
func TestLogStreamerDropGapDiscardsMidSecretLine(t *testing.T) {
	// Retained tail begins MID-SECRET: the "https://user:" prefix was dropped, so
	// only "TAILSECRET@registry.internal" survives — which matches no pattern and
	// would leak if shipped. A newline then a clean line follow.
	retained := "TAILSECRET@registry.internal\nSAFE-LINE\n"
	buf := &syncBuffer{cap: 4096}
	buf.buf = []byte(retained)
	buf.total = 10_000 // pretend ~10 KB was written; only the tail is retained

	var got strings.Builder
	ls := &logStreamer{buf: buf, sink: func(b []byte) { got.Write(b) }}
	ls.sent = 5_000 // cursor far behind the retained window → a drop-gap resume

	ls.flush(false)
	ls.flush(true) // terminal drain (belt-and-braces; nothing should be withheld)

	all := got.String()
	if strings.Contains(all, "TAILSECRET") {
		t.Fatalf("mid-secret fragment leaked after a drop-gap resume: %q", all)
	}
	if !strings.Contains(all, "SAFE-LINE") {
		t.Fatalf("the clean line after the resync was lost: %q", all)
	}
}

// TestLogStreamerForceShipStraddleEndToEnd: drives the full logStreamer. The
// streamer force-ships an over-long UNBROKEN line (>=maxIncompleteLine, no '\n')
// mid-line; a credential straddling that cut must still be redacted whole. Written
// in two steps so the first flush genuinely takes the force-ship path (newline-free
// and over the cap) — the leak the fix closes.
func TestLogStreamerForceShipStraddleEndToEnd(t *testing.T) {
	buf := &syncBuffer{cap: buildOutputRingBytes}
	var got strings.Builder
	ls := &logStreamer{buf: buf, sink: func(b []byte) { got.Write(b) }}

	// Part 1: >64 KiB with NO newline, ENDING mid-credential (userinfo prefix + the
	// password head "squirrelSEC" — no closing '@host' yet).
	part1 := strings.Repeat("a", maxIncompleteLine) + "log https://deployer:squirrelSEC"
	buf.Write([]byte(part1))
	ls.flush(false) // force-ship: ships the head, withholds the mid-credential tail

	// Part 2: completes the credential and the line.
	part2 := "RET@registry.internal/image done\n"
	buf.Write([]byte(part2))
	ls.flush(false) // whole-line cut: drains carry+part2, credential now redacted whole
	ls.flush(true)

	all := got.String()
	for _, frag := range []string{"squirrelSECRET", "squirrelSEC", "deployer:squirrelSEC"} {
		if strings.Contains(all, frag) {
			t.Fatalf("credential fragment %q leaked in the clear across the force-ship cut", frag)
		}
	}
	if !strings.Contains(all, "<REDACTED>") {
		t.Fatal("the straddling credential was never redacted")
	}
	if !strings.Contains(all, "registry.internal/image done") {
		t.Fatal("non-secret output around the credential was lost")
	}
}

// fakeInstallationToken is a made-up GitHub App installation token of n
// characters, as GitHub mints them since October 2026: ghs_<app id>_<JWT>.
func fakeInstallationToken(n int) string {
	head := "ghs_4242_" + base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`)) + ".eyJpc3MiOiJ4In0."
	return head + strings.Repeat("S1g-_", n)[:n-len(head)]
}

// The app id and the dots of the JWT cut the token into runs the old pattern
// was too long for, so a build that printed one streamed it in the clear.
func TestRedactSecrets_GitHubInstallationToken(t *testing.T) {
	for _, token := range []string{fakeInstallationToken(520), "ghs_" + strings.Repeat("a", 36), "ghp_" + strings.Repeat("B", 36)} {
		for in, want := range map[string]string{
			"using " + token + " now":                    "using <REDACTED> now",
			"clone https://" + token + "@github.com/a/b": "clone https://<REDACTED>@github.com/a/b",
			"TOKEN='" + token + "'":                      "TOKEN='<REDACTED>'",
		} {
			if got := redactSecrets(in); got != want {
				t.Errorf("redactSecrets(%q) = %q, want %q", in, got, want)
			}
		}
	}
	for _, s := range []string{"ghs_short", "highs_and_lows", "gh_2.40.0_linux_amd64.tar.gz"} {
		if got := redactSecrets(s); got != s {
			t.Errorf("redactSecrets(%q) = %q: not a token", s, got)
		}
	}
}

// The longest git token a build is given (control plane GIT_TOKEN_MAX_CHARS), cut anywhere by a force-ship.
func TestRedactCarryLongestTokenAcrossForceShipCut(t *testing.T) {
	token := fakeInstallationToken(4096)
	for _, cut := range []int{5, 40, 1030, 2048, 4090} {
		var rc redactCarry
		var got strings.Builder
		got.Write(rc.push([]byte(strings.Repeat("x", 70_000)+" "+token[:cut]), true))
		got.Write(rc.push([]byte(token[cut:]+" done\n"), false))
		if want := strings.Repeat("x", 70_000) + " <REDACTED> done\n"; got.String() != want {
			t.Errorf("cut at %d: %d bytes shipped, want %d with the token redacted whole", cut, got.Len(), len(want))
		}
	}
}
