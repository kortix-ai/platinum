package main

import (
	"net/http"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A step of a stop takes its own time as far as the command can spare it, and a little
// however late it is.
func TestAStopsStepsShareItsCommandsDeadline(t *testing.T) {
	const id = "sbx_onedeadline"
	limit := int64(600)
	with := func(left time.Duration) hostCommand {
		return hostCommand{VisibilityTimeoutS: &limit, receivedAt: time.Now().Add(left - 600*time.Second)}
	}
	commit := func() time.Duration { return stopStep(id, 45*time.Second, 40*time.Second, 5*time.Second) }
	want := func(what string, got, want time.Duration) {
		t.Helper()
		if d := want - got; d < 0 || d > time.Second {
			t.Errorf("%s: %s for the step, want %s", what, got, want)
		}
	}
	for _, c := range []struct {
		what string
		of   hostCommand
		want time.Duration
	}{
		{"time enough", with(10 * time.Minute), 45 * time.Second},
		{"less than all its steps would take", with(time.Minute), 20 * time.Second},
		{"only the time of the steps behind it", with(41 * time.Second), 5 * time.Second},
		{"none left", with(-time.Minute), 5 * time.Second},
		{"no deadline", hostCommand{}, 45 * time.Second},
	} {
		done := noteStopDeadline(id, c.of)
		want(c.what, commit(), c.want)
		done()
		want(c.what+", once it is done", commit(), 45*time.Second)
	}
	// Two at once: the first one's end leaves the second its deadline.
	first, second := noteStopDeadline(id, with(10*time.Minute)), noteStopDeadline(id, with(time.Minute))
	first()
	want("the second of two", commit(), 20*time.Second)
	want("a step that wants less than the least", stopStep(id, time.Second, time.Hour, 5*time.Second), time.Second)
	second()
}

// So does the commit of what a volume took after its VM was paused. It is not the last
// try: the close behind it says whether anything is left.
func TestLateWritesKeepToTheStopsDeadline(t *testing.T) {
	m := openMount("sbx_lateontime", "vm_late", 1)
	m.DirtyBytes = 1
	d := newMountsVold(t, m)
	d.hold = func(r *http.Request, action string) {
		if action == "commit" {
			<-r.Context().Done()
		}
	}
	limit := int64(60)
	defer noteStopDeadline(m.SandboxID, hostCommand{VisibilityTimeoutS: &limit, receivedAt: time.Now().Add(-time.Hour)})()
	begun := time.Now()
	_, late := (&volPauseState{sandboxID: m.SandboxID}).commitLateWrites(volClient(), m, vold.CommitRef{})
	if took := time.Since(begun); !late || took > volLateCommitWait/2 {
		t.Fatalf("late writes=%v, and a stop without time waits %s for their commit", late, took)
	}
	d.wantAsked(t, "vm_late thaw")
}
