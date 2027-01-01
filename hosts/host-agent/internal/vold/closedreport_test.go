package vold

import (
	"context"
	"sync"
	"testing"
	"time"
)

// flakyReportCP answers the first fail mount reports with err.
type flakyReportCP struct {
	fastCP
	rmu  sync.Mutex
	fail int
	err  error
	got  []string
}

func (c *flakyReportCP) ReportMount(_ context.Context, _ string, r MountReport) error {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	c.got = append(c.got, r.State)
	if len(c.got) <= c.fail {
		return c.err
	}
	return nil
}

func (c *flakyReportCP) reports() []string {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	return append([]string(nil), c.got...)
}

// A closed mount's drain commit is the only thing that tells the control
// plane the mount is done. A control plane that is failing when it lands is
// asked again; lost, the row stayed unflushed for good. A refusal is final.
func TestClosedMountDrainReportIsRetried(t *testing.T) {
	prevDelays, prevBudget := closedReportRetry, closedReportBudget
	closedReportRetry, closedReportBudget = []time.Duration{10 * time.Millisecond, 10 * time.Millisecond}, 5*time.Second
	t.Cleanup(func() { closedReportRetry, closedReportBudget = prevDelays, prevBudget })

	for _, c := range []struct {
		name string
		fail int
		err  error
		want []string
	}{
		{"503 twice, then landed", 2, statusErr(503), []string{"unmounted", "unmounted", "unmounted"}},
		{"timeout, then landed", 1, context.DeadlineExceeded, []string{"unmounted", "unmounted"}},
		{"403 is final", 5, statusErr(403), []string{"unmounted"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			m, _, _ := newFastMount(t, 4*BlockSize, false)
			cp := &flakyReportCP{fastCP: *newFastCP(), fail: c.fail, err: c.err}
			m.d.cfg.CP = cp
			if err := m.writeAt(context.Background(), []byte("drained after the close"), 3*UnitSize); err != nil {
				t.Fatal(err)
			}
			e := takeEpoch(t, m)
			m.closed.Store(true)
			m.st.Closed = true
			if _, err := m.commitEpoch(context.Background(), e); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(3 * time.Second)
			for len(cp.reports()) < len(c.want) && time.Now().Before(deadline) {
				time.Sleep(5 * time.Millisecond)
			}
			time.Sleep(100 * time.Millisecond) // nothing more follows
			if got := cp.reports(); len(got) != len(c.want) || got[len(got)-1] != "unmounted" {
				t.Fatalf("reports = %v, want %v", got, c.want)
			}
		})
	}
}

// stateCP records the state and dirty bytes of each mount report.
type stateCP struct {
	fastCP
	rmu sync.Mutex
	got []MountReport
}

func (c *stateCP) ReportMount(_ context.Context, _ string, r MountReport) error {
	c.rmu.Lock()
	defer c.rmu.Unlock()
	c.got = append(c.got, r)
	return nil
}

func (c *stateCP) wait(t *testing.T, n int) []MountReport {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		c.rmu.Lock()
		got := append([]MountReport(nil), c.got...)
		c.rmu.Unlock()
		if len(got) >= n {
			time.Sleep(50 * time.Millisecond) // nothing more follows
			c.rmu.Lock()
			defer c.rmu.Unlock()
			return append([]MountReport(nil), c.got...)
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("got %d reports, want %d", len(c.got), n)
	return nil
}

// A closed mount with two frozen epochs: the first landing leaves the second
// still to upload, so the mount is unflushed, not unmounted. Reported
// unmounted, the control plane ended the row while its data was still
// uploading, and the volume read as settled (and deletable) under it.
func TestClosedMountWithQueuedEpochsReportsUnflushed(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &stateCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("first epoch"), 1*BlockSize); err != nil {
		t.Fatal(err)
	}
	e1 := takeEpoch(t, m)
	if err := m.writeAt(ctx, []byte("second epoch"), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e2 := takeEpoch(t, m)
	m.closed.Store(true)
	m.st.Closed = true

	if _, err := m.commitEpoch(ctx, e1); err != nil {
		t.Fatal(err)
	}
	got := cp.wait(t, 1)
	if len(got) != 1 || got[0].State != "unflushed" || got[0].DirtyBytes <= 0 {
		t.Fatalf("after the first landing: reports = %+v, want one unflushed with its dirty bytes", got)
	}
	if _, err := m.commitEpoch(ctx, e2); err != nil {
		t.Fatal(err)
	}
	got = cp.wait(t, 2)
	if len(got) != 2 || got[1].State != "unmounted" || got[1].DirtyBytes != 0 {
		t.Fatalf("after the last landing: reports = %+v, want unmounted with no dirty bytes", got)
	}
}

// A closed mount whose last queued epoch is empty (Recover freezes the older
// of two actives, which can hold nothing): the first landing reports it
// unflushed, and the empty epoch merges down without a landing. That merge
// must still say the mount is done, or the row stays unflushed for good.
func TestClosedMountEndingInEmptyEpochReportsUnmounted(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &stateCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("first epoch"), 1*BlockSize); err != nil {
		t.Fatal(err)
	}
	e1 := takeEpoch(t, m)
	if err := m.writeAt(ctx, []byte("cleared below"), 2*BlockSize); err != nil {
		t.Fatal(err)
	}
	e2 := takeEpoch(t, m)
	for u := int64(0); u < e2.bm.nUnits; u++ {
		if w, z := e2.bm.words(u); w != nil {
			*w, *z = 0, 0
		}
	}
	for i := range e2.bm.top {
		if d := e2.bm.top[i].Load(); d != nil {
			for j := range d.touched {
				d.touched[j].Store(0)
			}
		}
	}
	e2.bm.setUnits.Store(0)
	m.closed.Store(true)
	m.st.Closed = true

	if _, err := m.commitEpoch(ctx, e1); err != nil {
		t.Fatal(err)
	}
	if got := cp.wait(t, 1); got[0].State != "unflushed" {
		t.Fatalf("after the landing: reports = %+v, want unflushed", got)
	}
	res, err := m.commitEpoch(ctx, e2)
	if err != nil || res.Outcome != "noop" {
		t.Fatalf("empty epoch: %+v %v, want noop", res, err)
	}
	got := cp.wait(t, 2)
	if len(got) != 2 || got[1].State != "unmounted" || got[1].DirtyBytes != 0 {
		t.Fatalf("after the empty epoch: reports = %+v, want unmounted with no dirty bytes", got)
	}
}
