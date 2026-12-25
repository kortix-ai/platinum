package main

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// rustStringLiteral matches one Rust string literal on a line, escapes included.
var rustStringLiteral = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

// The agent's probe must sit inside ONE string literal of CH 0018 that has no format placeholder: Rust
// splits a format string at every {}, and a probe spanning two literals is never found in the binary
// (every host would log off(ch cannot)). The literal must also be on an added line of the patch.
func TestFlushDatasyncProbeIsOneLiteralOfPatch0018(t *testing.T) {
	matches, _ := filepath.Glob(filepath.Join("..", "..", "..", "..", "infra", "ch", "patches", "0018-*.patch"))
	if len(matches) != 1 {
		t.Fatalf("patch 0018: %v", matches)
	}
	b, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.ContainsAny(chFlushDatasyncProbe, "{}\"\\") {
		t.Fatal("the probe may not contain a format placeholder, a quote or an escape")
	}
	var whole []string
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.HasPrefix(line, "+") || strings.HasPrefix(line, "+++") {
			continue
		}
		for _, lit := range rustStringLiteral.FindAllString(line, -1) {
			if strings.Contains(lit, chFlushDatasyncProbe) && !strings.ContainsAny(lit, "{}") {
				whole = append(whole, line)
			}
		}
	}
	if len(whole) == 0 {
		t.Fatalf("patch 0018 has no added line whose string literal holds %q whole with no {} in it", chFlushDatasyncProbe)
	}
}

// build-patched-ch.sh refuses a built binary that lacks the agent's probe literal: the same string.
func TestBuildRefusesABinaryWithoutTheProbe(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "infra", "ch", "build-patched-ch.sh"))
	if err != nil {
		t.Fatal(err)
	}
	script := string(b)
	if !strings.Contains(script, `CH_0018_PROBE="`+chFlushDatasyncProbe+`"`) {
		t.Fatalf("build-patched-ch.sh's CH_0018_PROBE is not the agent's probe %q", chFlushDatasyncProbe)
	}
	if !strings.Contains(script, `grep -aqF "$CH_0018_PROBE" "$BIN"`) {
		t.Fatal("build-patched-ch.sh no longer checks the built binary for 0018's literal")
	}
}

// The probe finds a binary that holds the literal and not one that does not.
func TestFlushDatasyncProbeReadsTheBinary(t *testing.T) {
	dir := t.TempDir()
	with := filepath.Join(dir, "ch-0018")
	without := filepath.Join(dir, "ch-0017")
	if err := os.WriteFile(with, []byte("\x7fELF...block::raw_disk\x00"+chFlushDatasyncProbe+"Failed creating EventFd"), 0o755); err != nil {
		t.Fatal(err)
	}
	// What a split format string would leave: the two halves, apart.
	half := len(chFlushDatasyncProbe) / 2
	if err := os.WriteFile(without, []byte("\x7fELF..."+chFlushDatasyncProbe[:half]+"\x00"+chFlushDatasyncProbe[half:]), 0o755); err != nil {
		t.Fatal(err)
	}
	if !chBinaryHas(with, chFlushDatasyncProbe) {
		t.Fatal("a CH holding the literal was not found to carry 0018")
	}
	if chBinaryHas(without, chFlushDatasyncProbe) {
		t.Fatal("a CH holding only the probe's halves was taken to carry 0018")
	}
}

// CH gets PT_CH_FLUSH_DATASYNC (patches/0018) when the host sets it, and still none of the agent's
// credentials; unset on the host, CH gets no such key and flushes with fsync as before.
func TestCHChildEnvCarriesFlushDatasyncAndNoSecrets(t *testing.T) {
	t.Setenv("PT_CH_FLUSH_DATASYNC", "1")
	t.Setenv("PT_CP_TOKEN", "do-not-pass")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "do-not-pass")
	env := sandboxChildProcessEnv()
	if !slices.Contains(env, "PT_CH_FLUSH_DATASYNC=1") {
		t.Fatalf("PT_CH_FLUSH_DATASYNC=1 missing from %q", env)
	}
	for _, e := range env {
		if strings.HasPrefix(e, "PT_CP_TOKEN=") || strings.HasPrefix(e, "AWS_SECRET_ACCESS_KEY=") {
			t.Fatalf("a credential reached CH: %q", e)
		}
	}
	os.Unsetenv("PT_CH_FLUSH_DATASYNC")
	for _, e := range sandboxChildProcessEnv() {
		if strings.HasPrefix(e, "PT_CH_FLUSH_DATASYNC=") {
			t.Fatalf("PT_CH_FLUSH_DATASYNC passed although the host does not set it: %q", e)
		}
	}
}

func withCHFlushDatasync(t *testing.T, can bool) {
	t.Helper()
	old := chHasFlushDatasync
	chHasFlushDatasync = func() bool { return can }
	t.Cleanup(func() { chHasFlushDatasync = old })
}

// The state follows CH's own reading of the key (exactly 1) and whether the binary carries 0018.
func TestFlushDatasyncStateFollowsTheHostAndItsCH(t *testing.T) {
	for _, c := range []struct {
		env  string
		can  bool
		want string
	}{
		{"1", true, "on"},
		{" 1\n", true, "on"},
		{"1", false, "off(ch cannot)"},
		{"", true, ""},
		{"0", true, ""},
		{"true", true, ""},
		{"on", true, ""},
	} {
		t.Setenv("PT_CH_FLUSH_DATASYNC", c.env)
		withCHFlushDatasync(t, c.can)
		if got := flushDatasyncState(); got != c.want {
			t.Errorf("PT_CH_FLUSH_DATASYNC=%q, CH has 0018=%v: state %q, want %q", c.env, c.can, got, c.want)
		}
	}
}
