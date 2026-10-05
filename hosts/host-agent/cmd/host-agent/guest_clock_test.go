package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fakeBusyboxDate stands in for an Alpine guest's /bin/date: the clock lives
// in $CLOCK_FILE, and with $REFUSE set it behaves like busybox without
// CAP_SYS_TIME — complains on stderr, leaves the clock alone, and still exits 0.
const fakeBusyboxDate = `#!/bin/sh
case "$*" in
  "-u +%s") cat "$CLOCK_FILE" ;;
  "-u -s @"*)
    if [ -n "$REFUSE" ]; then
      echo "date: can't set date: Operation not permitted" >&2
    else
      echo "${3#@}" > "$CLOCK_FILE"
    fi
    echo "Sun Oct  5 07:40:00 UTC 2025" ;;
  *) echo "fake date: unexpected args: $*" >&2; exit 1 ;;
esac
exit 0
`

// runClockSyncScript runs clockSyncScript in a guest whose only date is the
// fake above, at a path that is not /usr/bin/date — the Alpine layout.
func runClockSyncScript(t *testing.T, frozen, now int64, refuse bool) (stdout, stderr string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "date"), []byte(fakeBusyboxDate), 0o755); err != nil {
		t.Fatal(err)
	}
	clock := filepath.Join(dir, "clock")
	if err := os.WriteFile(clock, []byte(strconv.FormatInt(frozen, 10)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", clockSyncScript(now))
	cmd.Env = []string{"PATH=" + dir, "CLOCK_FILE=" + clock}
	if refuse {
		cmd.Env = append(cmd.Env, "REFUSE=1")
	}
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		t.Fatalf("script: %v (stderr %q)", err, errb.String())
	}
	return out.String(), errb.String()
}

// The 2026-10-05 report: an Alpine app resumed 16h19m behind because the set
// called /usr/bin/date, which Alpine does not have.
func TestClockSyncScriptSetsAnAlpineGuest(t *testing.T) {
	now := time.Now().Unix()
	frozen := now - 58733
	stdout, stderr := runClockSyncScript(t, frozen, now, false)
	before, after, ok := parseClockSync(stdout)
	if !ok {
		t.Fatalf("unparseable stdout %q (stderr %q)", stdout, stderr)
	}
	if before != frozen {
		t.Fatalf("before = %d, want the frozen clock %d", before, frozen)
	}
	if !clockSynced(now, after) {
		t.Fatalf("after = %d, host now = %d: the set did not land (stderr %q)", after, now, stderr)
	}
}

// A refused set exits 0, exactly as the old log's exit=0 lines did. Only the
// after-reading can tell, and it must say FAILED.
func TestClockSyncScriptRefusedSetIsNotSynced(t *testing.T) {
	now := time.Now().Unix()
	frozen := now - 58733
	stdout, stderr := runClockSyncScript(t, frozen, now, true)
	_, after, ok := parseClockSync(stdout)
	if !ok {
		t.Fatalf("unparseable stdout %q", stdout)
	}
	if clockSynced(now, after) {
		t.Fatalf("after = %d counted as synced, but the guest refused the set", after)
	}
	if !strings.Contains(stderr, "Operation not permitted") {
		t.Fatalf("stderr %q: the refusal reason must reach the log", stderr)
	}
}

func TestParseClockSync(t *testing.T) {
	for _, tc := range []struct {
		in            string
		before, after int64
		ok            bool
	}{
		{"1759650000 1759708733", 1759650000, 1759708733, true},
		{"  1759650000 1759708733\n", 1759650000, 1759708733, true},
		{"", 0, 0, false},
		{"1759650000", 0, 0, false},
		{"1759650000 ", 0, 0, false},
		{"x 1759708733", 0, 0, false},
		{"1 2 3", 0, 0, false},
	} {
		b, a, ok := parseClockSync(tc.in)
		if b != tc.before || a != tc.after || ok != tc.ok {
			t.Errorf("parseClockSync(%q) = %d, %d, %t; want %d, %d, %t", tc.in, b, a, ok, tc.before, tc.after, tc.ok)
		}
	}
}

func TestClockSynced(t *testing.T) {
	const now = 1759650000
	for _, tc := range []struct {
		after int64
		want  bool
	}{
		{now, true},
		{now + clockSyncTolerance, true},
		{now - clockSyncTolerance, true},
		{now - clockSyncTolerance - 1, false},
		{now + clockSyncTolerance + 1, false},
		{now - 58733, false},
	} {
		if got := clockSynced(now, tc.after); got != tc.want {
			t.Errorf("clockSynced(%d, %d) = %t, want %t", now, tc.after, got, tc.want)
		}
	}
}
