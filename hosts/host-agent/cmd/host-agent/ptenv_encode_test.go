package main

import (
	"encoding/base64"
	"strings"
	"testing"
)

// The bug this guards against: writeEnvIntoOverlay / writeGuestEnv used to
// `continue` (silently drop) any value containing a newline. That ate the
// ~2.8 KB / ~44-line Slack initial prompt (KORTIX_INITIAL_PROMPT) on EVERY
// Slack/trigger/cron session, so the daemon booted with an empty prompt and the
// user's first message loaded forever. Multiline values must now round-trip.

func TestEncodeEnvValue_SingleLineVerbatim(t *testing.T) {
	for _, v := range []string{"", "abc", "pt_live_xyz=padding==", "json {\"a\":1} spaces $()"} {
		if got := encodeEnvValue(v); got != v {
			t.Fatalf("single-line value must pass through verbatim: %q -> %q", v, got)
		}
	}
}

func TestEncodeEnvValue_MultilineEncoded(t *testing.T) {
	v := "You're answering on Slack.\n\nWorkspace: T07\n- **first** load the skill\nx=1 assignment\nEnd."
	got := encodeEnvValue(v)
	if !strings.HasPrefix(got, ptEnvB64Marker) {
		t.Fatalf("multiline value must be marked: %q", got)
	}
	if strings.ContainsAny(got, "\n\x00") {
		t.Fatalf("encoded value must be single-line/NUL-free: %q", got)
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(got, ptEnvB64Marker))
	if err != nil {
		t.Fatalf("marked value must be valid base64: %v", err)
	}
	if string(dec) != v {
		t.Fatalf("round-trip mismatch:\n want %q\n got  %q", v, string(dec))
	}
}

func TestBuildPtEnvFile_KeepsMultilineAndSkipsBadKeys(t *testing.T) {
	env := map[string]string{
		"KORTIX_INITIAL_PROMPT":             "line1\nline2\nline3",
		"KORTIX_BOOTSTRAP_OPENCODE_SESSION": "1",
		"bad key":                           "x", // invalid key → skipped
	}
	out := buildPtEnvFile(env)
	// Every physical line must be a well-formed KEY=VALUE with no stray newline
	// inside a value (the whole point).
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	seen := map[string]string{}
	for _, ln := range lines {
		i := strings.IndexByte(ln, '=')
		if i < 0 {
			t.Fatalf("line without '=': %q (value leaked a newline)", ln)
		}
		seen[ln[:i]] = ln[i+1:]
	}
	if _, ok := seen["bad key"]; ok {
		t.Fatalf("invalid key must be skipped")
	}
	if seen["KORTIX_BOOTSTRAP_OPENCODE_SESSION"] != "1" {
		t.Fatalf("single-line value corrupted: %q", seen["KORTIX_BOOTSTRAP_OPENCODE_SESSION"])
	}
	pv, ok := seen["KORTIX_INITIAL_PROMPT"]
	if !ok || !strings.HasPrefix(pv, ptEnvB64Marker) {
		t.Fatalf("multiline prompt must be present + encoded, got %q", pv)
	}
	dec, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(pv, ptEnvB64Marker))
	if err != nil || string(dec) != "line1\nline2\nline3" {
		t.Fatalf("prompt round-trip failed: err=%v dec=%q", err, string(dec))
	}
}
