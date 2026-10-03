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
	mu   sync.Mutex
	reqs []DriveLogReq
	fail int // answers that fail before one succeeds
}

func (c *logCP) AppendDriveLog(_ context.Context, _ string, r DriveLogReq) error {
	c.mu.Lock()
	defer c.mu.Unlock()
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
// nothing is appended.
func TestDriveLogAppendsEachCommitInOrder(t *testing.T) {
	for _, on := range []bool{true, false} {
		m, fcp, _ := newFastMount(t, 8*BlockSize, false)
		cp := &logCP{fastCP: fcp, fail: 1}
		m.d.cfg.CP, m.d.cfg.Index = cp, logIndex{fakeIndex{pageBytes: 64}}
		m.st.Policy.DriveLog = on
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
				t.Fatalf("policy off: appended %d", len(got))
			}
			continue
		}
		if len(got) != 3 {
			t.Fatalf("appended %d commits, want 3", len(got))
		}
		for i, r := range got {
			if r.Commit.CommitID != ids[i] || len(r.Entries) != 1 || r.Entries[0].Vid != ids[i] {
				t.Errorf("append %d = %+v, want commit %s", i, r, ids[i])
			}
		}
	}
}
