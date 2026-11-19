//go:build linux

package vold

import (
	"bytes"
	"context"
	"sync"
	"testing"
	"time"
)

type logCP struct {
	*fastCP
	mu     sync.Mutex
	reqs   []DriveLogReq
	fail   int // answers that fail before one succeeds
	calls  int
	status int // every answer is refused with this status
}

type statusErr int

func (e statusErr) Error() string   { return "refused" }
func (e statusErr) HTTPStatus() int { return int(e) }

func (c *logCP) AppendDriveLog(_ context.Context, _ string, r DriveLogReq) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls++
	if c.status != 0 {
		return statusErr(c.status)
	}
	if c.fail > 0 {
		c.fail--
		return context.DeadlineExceeded
	}
	c.reqs = append(c.reqs, r)
	return nil
}

func (c *logCP) appended() []DriveLogReq {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]DriveLogReq(nil), c.reqs...)
}

type logIndex struct{ fakeIndex }

func (x logIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	if r.DriveLog {
		res.LogChanges = []LogChange{{Path: "f-" + r.CommitID, Op: "put", Vid: r.CommitID}}
	}
	return res, err
}

// A drive mount's commits reach the change log after the control plane took
// them, in commit order, retried through a lost answer; without the policy
// nothing is appended. A sub_path mount is no different: the policy alone
// decides (the control plane grants it from vol_v 7).
func TestDriveLogAppendsEachCommitInOrder(t *testing.T) {
	for _, c := range []struct {
		on  bool
		sub string
	}{{true, ""}, {false, ""}, {true, "children/c1"}, {false, "children/c1"}} {
		on := c.on
		m, fcp, _ := newFastMount(t, 8*BlockSize, false)
		cp := &logCP{fastCP: fcp, fail: 1}
		m.d.cfg.CP, m.d.cfg.Index = cp, logIndex{fakeIndex{pageBytes: 64}}
		m.st.Policy.DriveLog = on
		m.st.SubPath = c.sub
		driveLogRetry = []time.Duration{time.Millisecond, time.Millisecond}
		ctx := context.Background()
		var ids []string
		for i := 0; i < 3; i++ {
			if err := m.writeAt(ctx, bytes.Repeat([]byte{byte('a' + i)}, 4096), int64(i)*BlockSize); err != nil {
				t.Fatal(err)
			}
			res, err := m.commitEpoch(ctx, takeEpoch(t, m))
			if err != nil {
				t.Fatal(err)
			}
			ids = append(ids, res.Ref.CommitID)
		}
		deadline := time.Now().Add(5 * time.Second)
		for on && len(cp.appended()) < 3 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		got := cp.appended()
		if !on {
			time.Sleep(50 * time.Millisecond)
			if got = cp.appended(); len(got) != 0 {
				t.Fatalf("policy off (subPath %q): appended %d", c.sub, len(got))
			}
			continue
		}
		if len(got) != 3 {
			t.Fatalf("subPath %q: appended %d commits, want 3", c.sub, len(got))
		}
		for i, r := range got {
			if r.Commit.CommitID != ids[i] || len(r.Entries) != 1 || r.Entries[0].Vid != ids[i] {
				t.Errorf("append %d = %+v, want commit %s", i, r, ids[i])
			}
		}
	}
}

// An append the control plane refused (too large, malformed) is sent once:
// a retry gets the same answer. A timeout or a 5xx is still retried.
func TestDriveLogRefusedAppendIsNotRetried(t *testing.T) {
	driveLogRetry = []time.Duration{time.Millisecond, time.Millisecond}
	for _, tc := range []struct{ status, want int }{{413, 1}, {400, 1}, {503, 3}} {
		m, fcp, _ := newFastMount(t, 8*BlockSize, false)
		cp := &logCP{fastCP: fcp, status: tc.status}
		m.d.cfg.CP = cp
		m.d.queueDriveLog("vm_x", DriveLogReq{Commit: CommitRef{CommitID: "vc_x"}, Entries: []LogChange{{Path: "f", Op: "put"}}})
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			q := m.d.driveLogQ("vm_x")
			q.mu.Lock()
			idle := !q.running
			q.mu.Unlock()
			if idle {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		cp.mu.Lock()
		got := cp.calls
		cp.mu.Unlock()
		if got != tc.want {
			t.Errorf("status %d: %d calls, want %d", tc.status, got, tc.want)
		}
	}
}

type inlineIndex struct{ fakeIndex }

func (x inlineIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	res, err := x.fakeIndex.Build(ctx, r)
	res.LogChanges = []LogChange{
		{Path: "small", Op: "put", Vid: r.CommitID, Size: 2, Inline: true, Mode: 0o100644, MtimeNs: 1, Data: []byte("hi")},
		{Path: "big", Op: "put", Vid: r.CommitID, Size: 1 << 20},
	}
	return res, err
}

// earlyCP answers the first SubmitCommit with an error, after noting
// whether the early append had reached it by then.
type earlyCP struct {
	*logCP
	submits     int
	sawEarly    bool
	submitFails int
}

func (c *earlyCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	deadline := time.Now().Add(2 * time.Second)
	for len(c.appended()) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	c.submits++
	if c.submits == 1 {
		c.sawEarly = len(c.appended()) == 1
	}
	if c.submitFails > 0 {
		c.submitFails--
		return CommitResp{}, context.DeadlineExceeded
	}
	return c.logCP.SubmitCommit(ctx, r)
}

// A small file's bytes reach the log while the commit is still uploading,
// before the control plane has answered it; a commit that failed and is
// retried with the same image does not send them again, and once it lands
// every entry goes again without data. The same for a sub_path mount.
func TestDriveLogInlineAppendGoesBeforeTheCommit(t *testing.T) {
	for _, sub := range []string{"", "children/c1"} {
		t.Run("subPath="+sub, func(t *testing.T) { testDriveLogInlineEarly(t, sub) })
	}
}

func testDriveLogInlineEarly(t *testing.T, sub string) {
	m, fcp, _ := newFastMount(t, 8*BlockSize, false)
	cp := &earlyCP{logCP: &logCP{fastCP: fcp}, submitFails: 1}
	m.d.cfg.CP, m.d.cfg.Index = cp, inlineIndex{fakeIndex{pageBytes: 64}}
	m.st.Policy.DriveLog = true
	m.st.SubPath = sub
	ctx := context.Background()
	if err := m.writeAt(ctx, bytes.Repeat([]byte{'a'}, 4096), 0); err != nil {
		t.Fatal(err)
	}
	e := takeEpoch(t, m)
	if _, err := m.commitEpoch(ctx, e); err == nil {
		t.Fatal("first attempt: want the submit's error")
	}
	if !cp.sawEarly {
		t.Fatal("the inline entries were not appended before SubmitCommit answered")
	}
	res, err := m.commitEpoch(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for len(cp.appended()) < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	got := cp.appended()
	if len(got) != 2 {
		t.Fatalf("appended %d times, want 2 (early once, then after the commit): %+v", len(got), got)
	}
	first, late := got[0], got[1]
	if first.Commit.CommitID != res.Ref.CommitID || first.Commit.IndexSha != res.Ref.IndexSha || first.Commit.ImageSha != res.Ref.ImageSha {
		t.Errorf("early append names %+v, want the commit %+v", first.Commit, *res.Ref)
	}
	if len(first.Entries) != 1 || first.Entries[0].Path != "small" || string(first.Entries[0].Data) != "hi" {
		t.Errorf("early append = %+v, want the inline file alone", first.Entries)
	}
	if len(late.Entries) != 2 {
		t.Fatalf("late append = %+v, want both entries", late.Entries)
	}
	for _, c := range late.Entries {
		if c.Inline || c.Data != nil {
			t.Errorf("late append carries inline data: %+v", c)
		}
	}
}
