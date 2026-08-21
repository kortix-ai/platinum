package regionalcache

import (
	"context"
	"errors"
	"testing"
)

// The producer-deadness alarm. PROD 2026-08-21: one host was missing its
// private-network VLAN, so 100% of its producer fills failed for hours — the
// L2 cache never received that host's chunks — and nothing alerted, because
// the only evidence was a counter inside a per-upload log line. These tests
// pin the detector's contract: fire ONCE per continuous breakage, re-arm on
// the first success, never count "L2 is off for this host" as breakage.

func detectorManager(t *testing.T) (*Manager, *int) {
	t.Helper()
	fired := 0
	m := NewManager(nil)
	m.SetAlertFunc(func(err error) { fired++ })
	return m, &fired
}

func TestProducerDeadFiresOnceAcrossAContinuousBreakage(t *testing.T) {
	m, fired := detectorManager(t)
	// A dead path fails every fill: suppressed fills (circuit already open)
	// arrive alongside attempted-and-failed ones, and both must count.
	for i := 0; i < producerDeadAfter*3; i++ {
		err := ErrUnavailable
		if i%2 == 1 {
			err = errFillSuppressed
		}
		m.noteProducerOutcome(err)
	}
	if *fired != 1 {
		t.Fatalf("continuous breakage fired %d alert(s), want exactly 1 — more is the alert storm, fewer is the silent dead path", *fired)
	}
}

func TestProducerDeadNeverFiresAtAFewPercentErrorRate(t *testing.T) {
	m, fired := detectorManager(t)
	// The healthy prod shape: ~1% errors, successes constantly resetting the
	// run. 100× the threshold volume must produce zero alerts.
	for i := 0; i < producerDeadAfter*100; i++ {
		if i%64 == 0 {
			m.noteProducerOutcome(errors.New("one unlucky reset"))
			continue
		}
		m.noteProducerOutcome(nil)
	}
	if *fired != 0 {
		t.Fatalf("a healthy error rate fired %d alert(s) — paging on healthy behaviour is how the channel gets muted", *fired)
	}
}

func TestProducerDeadReArmsAfterRecovery(t *testing.T) {
	m, fired := detectorManager(t)
	for i := 0; i < producerDeadAfter; i++ {
		m.noteProducerOutcome(ErrUnavailable)
	}
	m.noteProducerOutcome(nil) // path recovered
	for i := 0; i < producerDeadAfter; i++ {
		m.noteProducerOutcome(ErrUnavailable)
	}
	if *fired != 2 {
		t.Fatalf("break→recover→break fired %d alert(s), want 2 — a path that dies again after recovery must page again", *fired)
	}
}

func TestProducerDisabledDoesNotCountTowardDeadness(t *testing.T) {
	m, fired := detectorManager(t)
	// No grant → PutProducer returns ErrDisabled before the detector. The CP
	// turning L2 off is a decision, not a failure.
	for i := 0; i < producerDeadAfter*2; i++ {
		if err := m.PutProducer(context.Background(), "aa", []byte("x")); !errors.Is(err, ErrDisabled) {
			t.Fatalf("grantless PutProducer = %v, want ErrDisabled", err)
		}
	}
	if *fired != 0 {
		t.Fatalf("a host with L2 turned off fired %d alert(s) — off is not broken", *fired)
	}
}
