package vold

import (
	"context"
	"sync"
	"testing"
	"time"
)

// jobsCP answers each merge job's state from a table, and counts reads.
type jobsCP struct {
	resubmitCP
	jmu    sync.Mutex
	states map[string]HeadResp
	reads  int
}

func (c *jobsCP) AwaitHead(_ context.Context, _ string, job string, _ time.Duration) (HeadResp, error) {
	c.jmu.Lock()
	defer c.jmu.Unlock()
	c.reads++
	return c.states[job], nil
}

func jobsMount(t *testing.T, states map[string]HeadResp, jobs ...string) (*Mount, *jobsCP) {
	m, _, _ := resubmitMount(t, "vc_01M61FCR0MPH0XEH45F3D175HB")
	cp := &jobsCP{states: states}
	m.d.cfg.CP = cp
	for _, j := range jobs {
		m.st.PendingJobs = append(m.st.PendingJobs, pendingJob{JobID: j, CommitID: "vc_01M61FCR0MPH0XEH45F3D175HB", BaseID: "vc_01M61FBSE8J7FHTGTH310H6303"})
	}
	return m, cp
}

func jobIDs(m *Mount) []string {
	var ids []string
	for _, j := range m.pendingJobs() {
		ids = append(ids, j.JobID)
	}
	return ids
}

// settleJobs stops at the oldest job still pending: every job behind it
// stayed listed however long ago it merged, and a closed mount reported
// them all outstanding. The sweep drops the merged ones and keeps the one
// that is not, so the mount stays unsettled for the job that really is.
func TestJobsBehindAPendingOneAreDroppedOnceMerged(t *testing.T) {
	m, cp := jobsMount(t, map[string]HeadResp{
		"vj_1": {JobState: "pending"},
		"vj_2": {JobState: "done"},
		"vj_3": {JobState: "done"},
	}, "vj_1", "vj_2", "vj_3")
	ctx := context.Background()
	if _, err := m.settleJobs(ctx, CommitResult{}, false); err != nil {
		t.Fatal(err)
	}
	if got := jobIDs(m); len(got) != 3 {
		t.Fatalf("settleJobs left %v; it stops at the pending vj_1", got)
	}
	if n := m.sweepJobs(ctx); n != 2 {
		t.Fatalf("sweep dropped %d, want 2", n)
	}
	if got := jobIDs(m); len(got) != 1 || got[0] != "vj_1" {
		t.Fatalf("pending %v, want only vj_1", got)
	}
	if m.settled() {
		t.Fatal("settled with vj_1 still pending")
	}
	if len(cp.subs) != 0 {
		t.Fatalf("the sweep resubmitted %+v", cp.subs)
	}
}

// A job the control plane gave up (an operator abandoned it, or the blocks
// it needed were lost) is never retried there: it is dropped, not
// resubmitted, and does not hold the mount.
func TestGivenUpJobIsDroppedNotResubmitted(t *testing.T) {
	m, cp := jobsMount(t, map[string]HeadResp{
		"vj_1": {JobState: "failed", JobError: "parked; abandoned: by operator", JobSuperseded: true},
		"vj_2": {JobState: "done"},
	}, "vj_1", "vj_2")
	if _, err := m.settleJobs(context.Background(), CommitResult{}, false); err != nil {
		t.Fatal(err)
	}
	if got := jobIDs(m); len(got) != 0 {
		t.Fatalf("pending %v, want none", got)
	}
	if len(cp.subs) != 0 {
		t.Fatalf("resubmitted a given-up job: %+v", cp.subs)
	}
	// A failed job that was not given up is still resubmitted.
	m2, cp2 := jobsMount(t, map[string]HeadResp{"vj_1": {JobState: "failed", JobError: "merge failed"}}, "vj_1")
	if _, err := m2.settleJobs(context.Background(), CommitResult{}, false); err != nil {
		t.Fatal(err)
	}
	if len(cp2.subs) != 1 {
		t.Fatalf("a parked job was not resubmitted: %+v", cp2.subs)
	}
}
