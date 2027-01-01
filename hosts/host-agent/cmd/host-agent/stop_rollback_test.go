package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

// A stop abandoned after the pause resumes the VM and fails, so the CP keeps
// the box running. A VM that will not resume is paused, not running: it must
// be torn down disk-only and the stop must succeed, never fail as "running".
func TestRollBackStopTearsDownAVMThatWillNotResume(t *testing.T) {
	cause := errors.New("stop-meta write: disk full")

	t.Run("resumed", func(t *testing.T) {
		tornDown := false
		err := rollBackStop("sbx_ok", cause, func() error { return nil }, func() error { tornDown = true; return nil })
		if !errors.Is(err, cause) || tornDown {
			t.Fatalf("a resumed VM must fail the stop with its cause and stay up: err=%v tornDown=%v", err, tornDown)
		}
	})
	t.Run("wedged paused", func(t *testing.T) {
		tornDown := false
		err := rollBackStop("sbx_wedged", cause, func() error { return errors.New("resume timed out") }, func() error { tornDown = true; return nil })
		if err != nil || !tornDown {
			t.Fatalf("a VM that will not resume must be torn down and the stop reported done: err=%v tornDown=%v", err, tornDown)
		}
	})
}

// Every post-snapshot failure branch of pauseAndSave goes through the
// rollback that tears a wedged VM down; none returns its error after a failed
// resume (the handler maps that to state "running" for a paused VM).
func TestPauseAndSaveFailureBranchesNeverStrandAPausedVM(t *testing.T) {
	b, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	start := strings.Index(src, "func pauseAndSave(")
	if start < 0 {
		t.Fatal("pauseAndSave not found")
	}
	end := strings.Index(src[start:], "\n}\n")
	if end < 0 {
		t.Fatal("pauseAndSave end not found")
	}
	body := src[start : start+end]
	for _, needle := range []string{
		`abandonStop(fmt.Errorf("strip snapshot fs devices: %w", err)`,
		`abandonStop(err, "the stop metadata write failed")`,
		`abandonStop(fmt.Errorf("write stop capture identity: %w", err)`,
	} {
		if !strings.Contains(body, needle) {
			t.Fatalf("pauseAndSave lost the guarded rollback %q", needle)
		}
	}
	if n := strings.Count(body, "resumeVM(); rerr != nil {"); n != 1 {
		t.Fatalf("pauseAndSave resumes by hand in %d places; only the snapshot-failure branch (which tears down) may", n)
	}
}
