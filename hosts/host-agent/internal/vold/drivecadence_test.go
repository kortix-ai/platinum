//go:build linux

package vold

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

// A drive-log mount's guest is asked for its page cache while the device is
// clean, so a closed file nobody fsyncs commits within about a second instead
// of the guest's own writeback. Any other mount is not asked.
func TestDriveLogProbeCommitsUnsyncedWrites(t *testing.T) {
	for _, drive := range []bool{false, true} {
		m, cp, _ := newFastMount(t, 4*BlockSize, true)
		g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
		var once sync.Once
		g.onSync = func() {
			once.Do(func() {
				if err := m.writeAt(context.Background(), []byte("a write nobody fsynced"), 9*UnitSize); err != nil {
					t.Error(err)
				}
			})
		}
		m.d.cfg.Guest = g
		m.st.Policy.DriveLog = drive
		m.startLoop()
		deadline := time.Now().Add(1500 * time.Millisecond)
		n := 0
		for time.Now().Before(deadline) && n == 0 {
			time.Sleep(20 * time.Millisecond)
			cp.mu.Lock()
			n = len(cp.reqs)
			cp.mu.Unlock()
		}
		m.stopLoop()
		if drive && n == 0 {
			t.Fatal("the probe never brought the guest's write to a commit")
		}
		if !drive && n != 0 {
			t.Fatalf("not a drive-log mount, yet %d commits", n)
		}
	}
}

// queueCP queues every commit for a merge that lands only when released.
type queueCP struct {
	*fastCP
	release chan struct{}
	jobs    int
}

func (c *queueCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	resp, err := c.fastCP.SubmitCommit(ctx, r)
	if err != nil {
		return resp, err
	}
	c.mu.Lock()
	c.jobs++
	id := fmt.Sprintf("vmj_%d", c.jobs)
	c.mu.Unlock()
	return CommitResp{Outcome: "queued", HeadCommitID: "vc_head", MergeJobID: id}, nil
}

func (c *queueCP) AwaitHead(ctx context.Context, _ string, job string, wait time.Duration) (HeadResp, error) {
	released := c.release
	if job != "vmj_1" {
		released = nil // only the first job's merge ever lands
	}
	select {
	case <-released:
		return HeadResp{JobState: "done", Head: CommitRef{CommitID: "vc_merged"}}, nil
	case <-time.After(min(wait, 50*time.Millisecond)):
		return HeadResp{JobState: "pending"}, nil
	case <-ctx.Done():
		return HeadResp{}, ctx.Err()
	}
}

// A commit that waits for its merge (a drive sync's) waits outside the
// commit loop: the guest's next write still commits meanwhile, and the
// waiter returns once its own merge lands, not after the newer one's.
func TestMergeWaitDoesNotHoldBackCommits(t *testing.T) {
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	cp := &queueCP{fastCP: fcp, release: make(chan struct{})}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("the sync's commit"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.startLoop()
	defer m.stopLoop()
	type out struct {
		res CommitResult
		err error
	}
	waited := make(chan out, 1)
	go func() {
		res, err := m.Commit(ctx, nil, CommitOpts{Reason: "sync", WaitMerge: true})
		waited <- out{res, err}
	}()
	// The first commit is queued and its waiter is waiting on the merge.
	waitFor(t, "the first commit", func() bool { cp.mu.Lock(); defer cp.mu.Unlock(); return len(cp.reqs) == 1 })
	if err := m.writeAt(ctx, []byte("the guest's next write"), 7*UnitSize); err != nil {
		t.Fatal(err)
	}
	select {
	case m.flushCh <- struct{}{}:
	default:
	}
	waitFor(t, "a commit while the first one's merge is pending", func() bool { cp.mu.Lock(); defer cp.mu.Unlock(); return len(cp.reqs) == 2 })
	select {
	case o := <-waited:
		t.Fatalf("the waiter returned before its merge landed: %+v %v", o.res, o.err)
	default:
	}
	// Both jobs are the mount's before anything lands. cp.reqs only proves
	// vmj_2 was submitted; the mount records it pending a moment later, and
	// the check at the end must not race that.
	waitFor(t, "both merge jobs pending", func() bool {
		ids := map[string]bool{}
		for _, j := range m.pendingJobs() {
			ids[j.JobID] = true
		}
		return ids["vmj_1"] && ids["vmj_2"]
	})
	// Only the waiter's own job (vmj_1) is what it waits for: one release
	// (queueCP's AwaitHead lands vmj_1 alone).
	close(cp.release)
	select {
	case o := <-waited:
		if o.err != nil || o.res.Outcome != "merged" || o.res.MergeJobID != "vmj_1" {
			t.Fatalf("waiter: %+v %v", o.res, o.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the waiter never saw its merge")
	}
	// vmj_1 leaves the list once its merge lands; vmj_2 stays.
	waitFor(t, "only vmj_2 pending", func() bool {
		jobs := m.pendingJobs()
		return len(jobs) == 1 && jobs[0].JobID == "vmj_2"
	})
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}
