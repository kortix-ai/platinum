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
