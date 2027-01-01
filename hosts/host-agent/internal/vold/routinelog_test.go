package vold

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// A routine behind job (stored fast, soon after the ack, nothing whole, nothing
// waited on) is folded; anything that says more gets its own line.
func TestBehindPrintsOnlyTheJobsThatSaySomething(t *testing.T) {
	routine := ChunkedResult{Recipes: 7, NewChunks: 7, NewBytes: 49152, UploadedBytes: 10885}
	if behindWorthLogging(routine, 70*time.Millisecond, 160*time.Millisecond, "") {
		t.Fatal("a 70 ms behind job 160 ms after the ack printed its own line")
	}
	for name, c := range map[string]struct {
		res              ChunkedResult
		stored, sinceAck time.Duration
		note             string
	}{
		"slow store":   {routine, behindLogSlow, time.Second, ""},
		"late":         {routine, 100 * time.Millisecond, behindLogLate, ""},
		"stored whole": {ChunkedResult{RawBlocks: 1}, 0, 0, ""},
		"waited":       {ChunkedResult{WaitedChunks: 3}, 0, 0, ""},
		"note":         {routine, 0, 0, " (stored whole after: x)"},
	} {
		if !behindWorthLogging(c.res, c.stored, c.sinceAck, c.note) {
			t.Errorf("%s: folded, want its own line", name)
		}
	}
}

// The fold keeps the totals: one line once a minute has passed since its
// first job, with every job's blocks and bytes, then it starts again.
func TestBehindRollKeepsTheBytesAMinuteAtATime(t *testing.T) {
	var r behindRoll
	t0 := time.Unix(1_700_000_000, 0)
	job := ChunkedResult{Recipes: 2, NewChunks: 3, NewBytes: 1000, UploadedBytes: 400}
	for i := range 5 {
		if line := r.add(4, job, time.Duration(50+i*10)*time.Millisecond, t0.Add(time.Duration(i)*10*time.Second)); line != "" {
			t.Fatalf("job %d printed before a minute: %s", i, line)
		}
	}
	line := r.add(4, job, 300*time.Millisecond, t0.Add(time.Minute))
	for _, want := range []string{"[vold] behind 1m0s:", "6 routine jobs", "blocks=24", "recipes=12", "new=18 (6000 B)", "uploaded=2400 B", "slowest stored in 300ms"} {
		if !strings.Contains(line, want) {
			t.Errorf("roll line %q lacks %q", line, want)
		}
	}
	if line := r.add(1, job, time.Millisecond, t0.Add(61*time.Second)); line != "" {
		t.Fatalf("the roll did not start again after printing: %s", line)
	}
	if r.jobs != 1 || r.blocks != 1 || r.uploaded != 400 || !r.since.Equal(t0.Add(61*time.Second)) {
		t.Fatalf("after printing the roll holds jobs=%d blocks=%d uploaded=%d since=%v, want only the new job", r.jobs, r.blocks, r.uploaded, r.since)
	}
}

// A drive commit's cadence line is printed only when the cadence explains
// something: a hold, a commit kept behind, a slow commit, a failure, or an
// outcome other than fast.
func TestCadencePrintsOnlyWhatTheCommitLineCannotSay(t *testing.T) {
	if cadenceWorthLogging(0, 0, 200*time.Millisecond, "fast", nil) {
		t.Fatal("a routine 200 ms fast commit printed its cadence line")
	}
	for name, ok := range map[string]bool{
		"held":   cadenceWorthLogging(time.Millisecond, 0, 0, "fast", nil),
		"behind": cadenceWorthLogging(0, time.Second, 0, "fast", nil),
		"slow":   cadenceWorthLogging(0, 0, time.Second, "fast", nil),
		"failed": cadenceWorthLogging(0, 0, 0, "", errors.New("x")),
		"merged": cadenceWorthLogging(0, 0, 0, "merged", nil),
	} {
		if !ok {
			t.Errorf("%s: cadence line suppressed", name)
		}
	}
}
