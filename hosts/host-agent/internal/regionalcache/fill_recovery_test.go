package regionalcache

import (
	"testing"
	"time"
)

// Producer fills must recover from an expired read circuit WITHOUT waiting for
// a foreground read. PROD 2026-08-21 (ams-3): a network outage opened the read
// circuit; after the network was fixed, every fill stayed suppressed for the
// rest of the agent's life because availableForFill demanded a zeroed
// openUntil and only a successful foreground read zeroes it — and on a
// producer-heavy host that read never came. The whole L2 warm path was dead
// until the next agent restart.

func openedEndpoint(t *testing.T, now time.Time) *endpointState {
	t.Helper()
	e := &endpointState{}
	for i := 0; i < 3; i++ {
		e.failure(now, 3, 30*time.Second)
	}
	return e
}

func TestFillsRecoverAfterTheReadWindowWithoutAForegroundRead(t *testing.T) {
	now := time.Now()
	e := openedEndpoint(t, now)
	if e.availableForFill(now.Add(31*time.Second)) != true {
		t.Fatal("fills still suppressed after the read window expired with no read traffic — " +
			"the producer path can only heal via an agent restart, which is the 2026-08-21 dead-path shape")
	}
}

func TestFillsStaySuppressedWhileTheReadWindowIsGenuinelyOpen(t *testing.T) {
	now := time.Now()
	e := openedEndpoint(t, now)
	if e.availableForFill(now.Add(5 * time.Second)) {
		t.Fatal("a fill was admitted inside an open read window — that burns a timeout per chunk on a node that just failed")
	}
}

func TestFillsDoNotConsumeTheHalfOpenReadProbe(t *testing.T) {
	now := time.Now()
	e := openedEndpoint(t, now)
	after := now.Add(31 * time.Second)
	if !e.acquireRead(after) {
		t.Fatal("the half-open probe was not admitted")
	}
	if e.availableForFill(after) {
		t.Fatal("a fill was admitted while the recovery probe is in flight — the reservation availableForFill exists for")
	}
	e.success() // probe succeeded
	if !e.availableForFill(after) {
		t.Fatal("fills still suppressed after a successful probe")
	}
}

func TestFillOwnCircuitStillSuppressesIndependently(t *testing.T) {
	now := time.Now()
	e := &endpointState{}
	e.fillFailure(now, fillFailureCapacity, 3, func(d time.Duration) time.Duration { return d })
	if e.availableForFill(now.Add(time.Second)) {
		t.Fatal("the fill's own suppression window was ignored")
	}
	if !e.availableForFill(now.Add(31 * time.Second)) {
		t.Fatal("the fill window never expired")
	}
}
