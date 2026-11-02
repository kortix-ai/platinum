package main

import (
	"os"
	"strings"
	"testing"
)

func TestStartCompletionResultCarriesRestore(t *testing.T) {
	cases := []struct {
		restore     string
		wantRAM     any
		wantPresent bool
	}{
		{startRestoreMemory, true, true},
		{startRestoreDiskOnly, false, true},
		{startRestoreRunning, true, true},
		{"", nil, false},
	}
	for _, c := range cases {
		got := snapshotStartCompletionResult(snapshotStartLifecycleResult{IP: "10.42.0.40", Restore: c.restore})
		if !c.wantPresent {
			if _, ok := got["restore"]; ok {
				t.Fatalf("no restore noted must report none: %v", got)
			}
			if _, ok := got["ramRestored"]; ok {
				t.Fatalf("no restore noted must report no ramRestored: %v", got)
			}
			continue
		}
		if got["restore"] != c.restore || got["ramRestored"] != c.wantRAM {
			t.Fatalf("restore=%q: result=%v, want restore=%q ramRestored=%v", c.restore, got, c.restore, c.wantRAM)
		}
	}
}

func TestStartLifecycleReportsWhatTheResumeRestored(t *testing.T) {
	id := "sbx-start-restore-report"
	jail := t.TempDir()
	t.Cleanup(func() { takeResumeRestore(id) })
	for _, c := range []struct {
		mode string
		want string
	}{
		{"memory_snapshot", startRestoreMemory},
		{"disk_only", startRestoreDiskOnly},
		{"cas_tiered", ""}, // not a stop-snapshot resume mode: nothing claimed
		{"", ""},
	} {
		resume := func() (string, error) {
			noteResumeRestore(id, c.mode)
			return "10.42.0.41", nil
		}
		result, err := runSnapshotStartLifecycle(id, jail, nil, nil, resume)
		if err != nil {
			t.Fatal(err)
		}
		result.releaseLifecycle()
		if result.Restore != c.want {
			t.Fatalf("mode %q: Restore=%q want %q", c.mode, result.Restore, c.want)
		}
	}
}

func TestStartLifecycleNeverReportsAnEarlierStartsRestore(t *testing.T) {
	id := "sbx-start-restore-stale"
	jail := t.TempDir()
	noteResumeRestore(id, "disk_only") // left by an earlier start that never read it
	result, err := runSnapshotStartLifecycle(id, jail, nil, nil, func() (string, error) { return "10.42.0.42", nil })
	if err != nil {
		t.Fatal(err)
	}
	result.releaseLifecycle()
	if result.Restore != "" {
		t.Fatalf("an earlier start's restore leaked into this one: %q", result.Restore)
	}
}

func TestAlreadyRunningStartReportsRunning(t *testing.T) {
	id := "sbx-start-restore-running"
	vmsMu.Lock()
	vms[id] = &vmEntry{ip: "10.42.0.43"}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
	})
	result, err := runSnapshotStartLifecycle(id, t.TempDir(), nil, nil, func() (string, error) {
		t.Fatal("an already-running box must not be resumed")
		return "", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	result.releaseLifecycle()
	if !result.AlreadyRunning || result.Restore != startRestoreRunning {
		t.Fatalf("already running: %+v", result)
	}
}

// loadAndResumeLocked is where the mode is decided; it must note it on success,
// and only then (a failed resume restored nothing).
func TestLoadAndResumeNotesItsRestoreOnSuccess(t *testing.T) {
	b, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	start := strings.Index(src, "func loadAndResumeLocked(")
	if start < 0 {
		t.Fatal("loadAndResumeLocked not found")
	}
	body := src[start:]
	if end := strings.Index(body[1:], "\nfunc "); end > 0 {
		body = body[:end+1]
	}
	note := strings.Index(body, "noteResumeRestore(sandboxID, timing.mode)")
	guard := strings.Index(body, "if retErr == nil {")
	if note < 0 || guard < 0 || guard > note {
		t.Fatal("loadAndResumeLocked no longer notes what it restored on success")
	}
}
