package main

import (
	"bytes"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Every CH resume hands back a guest whose clock stood still for as long as
// the VM was paused or snapshotted: CH restores the KVM clock on resume. So
// every function that resumes a VM must also resync it. The fork snapshot and
// the abandoned-stop rollback were missing it, and each one's pause can hold
// for minutes on a fragmented rootfs.
func TestEveryResumeResyncsTheGuestClock(t *testing.T) {
	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, ".", func(fi os.FileInfo) bool {
		return !strings.HasSuffix(fi.Name(), "_test.go")
	}, 0)
	if err != nil {
		t.Fatal(err)
	}
	resumers := 0
	for _, pkg := range pkgs {
		for _, f := range pkg.Files {
			for _, d := range f.Decls {
				fn, ok := d.(*ast.FuncDecl)
				if !ok || fn.Body == nil || fn.Name.Name == "guestSyncClock" {
					continue
				}
				resumes, syncs := false, false
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					switch n := n.(type) {
					case *ast.BasicLit:
						if n.Kind == token.STRING && n.Value == `"resume"` {
							resumes = true
						}
					case *ast.Ident:
						if n.Name == "guestSyncClock" {
							syncs = true
						}
					}
					return true
				})
				if !resumes {
					continue
				}
				resumers++
				if !syncs {
					t.Errorf("%s resumes a VM but never calls guestSyncClock: its guest comes back with the clock it had when paused",
						fset.Position(fn.Pos()))
				}
			}
		}
	}
	// A refactor that renames the resume call must not turn this into a test of nothing.
	if resumers < 4 {
		t.Fatalf("found %d functions that resume a VM, want at least 4 (snapshot, stop rollback, restore, clone, stop-snap resume)", resumers)
	}
}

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
func runClockSyncScript(t *testing.T, frozen, now, minDrift int64, refuse bool) (stdout, stderr string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "date"), []byte(fakeBusyboxDate), 0o755); err != nil {
		t.Fatal(err)
	}
	clock := filepath.Join(dir, "clock")
	if err := os.WriteFile(clock, []byte(strconv.FormatInt(frozen, 10)+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", clockSyncScript(now, minDrift))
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
	stdout, stderr := runClockSyncScript(t, frozen, now, 0, false)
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
	stdout, stderr := runClockSyncScript(t, frozen, now, 0, true)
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

// The periodic pass steps a drifted guest and leaves an in-sync one alone:
// `date -s` takes whole seconds, so resetting a guest that is already within
// a second would knock its clock backward on every pass.
func TestClockSyncScriptDriftThreshold(t *testing.T) {
	now := time.Now().Unix()
	for _, tc := range []struct {
		name    string
		offset  int64 // guest minus host
		stepped bool
	}{
		{"in sync", 0, false},
		{"a second slow", -1, false},
		{"a second fast", 1, false},
		{"at the threshold, slow", -guestClockDriftMax, true},
		{"a minute slow (prod, 53 days up)", -63, true},
		{"fast past the threshold", guestClockDriftMax + 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stdout, stderr := runClockSyncScript(t, now+tc.offset, now, guestClockDriftMax, false)
			before, after, ok := parseClockSync(stdout)
			if !ok {
				t.Fatalf("unparseable stdout %q (stderr %q)", stdout, stderr)
			}
			if before != now+tc.offset {
				t.Fatalf("before = %d, want %d", before, now+tc.offset)
			}
			if stepped := after != before; stepped != tc.stepped {
				t.Fatalf("stepped = %t (before %d after %d), want %t", stepped, before, after, tc.stepped)
			}
			if tc.stepped && after != now {
				t.Fatalf("after = %d, want host now %d", after, now)
			}
		})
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
