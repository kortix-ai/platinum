package regionalcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// The producer-deadness alarm. PROD 2026-08-21: one host was missing its
// private-network VLAN, so 100% of its producer fills failed for hours — the
// L2 cache never received that host's chunks — and nothing alerted, because
// the only evidence was a counter inside a per-upload log line. These tests
// pin the detector's contract: fire ONCE per continuous breakage, re-arm on
// the first success, never count "L2 is off for this host" as breakage, and
// never page on a run that is merely many suppressed fills in a short window.

// detectorManager pins the detector's clock; advance moves it forward.
func detectorManager(t *testing.T) (*Manager, *int, func(time.Duration)) {
	t.Helper()
	fired := 0
	now := time.Date(2026, 9, 16, 4, 31, 0, 0, time.UTC)
	m := NewManager(nil)
	m.now = func() time.Time { return now }
	m.SetAlertFunc(func(err error) { fired++ })
	return m, &fired, func(d time.Duration) { now = now.Add(d) }
}

// failEvery records n failures, advancing the clock by step before each.
func failEvery(m *Manager, advance func(time.Duration), n int, step time.Duration) {
	for i := 0; i < n; i++ {
		advance(step)
		m.noteProducerOutcome(ErrUnavailable)
	}
}

func TestProducerDeadFiresOnceAcrossAContinuousBreakage(t *testing.T) {
	m, fired, advance := detectorManager(t)
	// A dead path fails every fill: suppressed fills (circuit already open)
	// arrive alongside attempted-and-failed ones, and both must count.
	for i := 0; i < producerDeadAfter*3; i++ {
		err := ErrUnavailable
		if i%2 == 1 {
			err = errFillSuppressed
		}
		advance(time.Second)
		m.noteProducerOutcome(err)
	}
	if *fired != 1 {
		t.Fatalf("continuous breakage fired %d alert(s), want exactly 1 — more is the alert storm, fewer is the silent dead path", *fired)
	}
}

func TestProducerDeadNeverFiresAtAFewPercentErrorRate(t *testing.T) {
	m, fired, _ := detectorManager(t)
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
	m, fired, advance := detectorManager(t)
	failEvery(m, advance, producerDeadAfter, time.Second)
	m.noteProducerOutcome(nil) // path recovered
	failEvery(m, advance, producerDeadAfter, time.Second)
	if *fired != 2 {
		t.Fatalf("break→recover→break fired %d alert(s), want 2 — a path that dies again after recovery must page again", *fired)
	}
}

func TestProducerDisabledDoesNotCountTowardDeadness(t *testing.T) {
	m, fired, _ := detectorManager(t)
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

func TestProducerDeadIgnoresASingleSuppressionWindow(t *testing.T) {
	m, fired, advance := detectorManager(t)
	// One 30 s window at stop-snapshot burst rate: thousands of suppressed
	// fills back to back, then (39 s later, the longest jittered window)
	// another burst. A few seconds of suppression is not a dead path.
	for i := 0; i < producerDeadAfter*4; i++ {
		m.noteProducerOutcome(errFillSuppressed)
	}
	advance(39 * time.Second)
	for i := 0; i < producerDeadAfter*4; i++ {
		m.noteProducerOutcome(errFillSuppressed)
	}
	if *fired != 0 {
		t.Fatalf("one suppression window fired %d alert(s)", *fired)
	}
}

// A healthy node that stalls for three fills opens one fill-suppression
// window; every fill inside it fails, and the very next fill after it
// succeeds. That must not page "every fill is failing".
func TestProducerDeadIgnoresABriefHiccupOnAHealthyNode(t *testing.T) {
	var puts, stored atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if puts.Add(1) <= 3 {
			time.Sleep(300 * time.Millisecond) // > FillTimeout: 3 timeouts open the window
		}
		stored.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c, err := NewClient(Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "tok",
		FillTimeout: 100 * time.Millisecond, FillWorkers: 1, FillQueue: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	m, fired, _ := detectorManager(t)
	m.now = nil // real clock: the hiccup and the window take real time
	m.static = c
	t.Cleanup(m.Close)

	put := func(i int) error {
		blob := []byte(fmt.Sprintf("chunk-%d", i))
		sum := sha256.Sum256(blob)
		return m.PutProducer(context.Background(), hex.EncodeToString(sum[:]), blob)
	}
	errs := 0
	for i := 0; i < producerDeadAfter+100; i++ {
		if put(i) != nil {
			errs++
		}
	}
	if errs < producerDeadAfter {
		t.Fatalf("setup: only %d failed fills, want >= %d inside the window", errs, producerDeadAfter)
	}
	m.static.endpoints[0].mu.Lock()
	m.static.endpoints[0].fillOpenUntil = time.Time{}
	m.static.endpoints[0].mu.Unlock()
	if err := put(1 << 20); err != nil {
		t.Fatalf("post-window fill failed: %v (path should be healthy)", err)
	}
	if *fired != 0 {
		t.Fatalf("one brief hiccup on a healthy node fired %d alert(s) (failed=%d node PUTs=%d stored=%d)", *fired, errs, puts.Load(), stored.Load())
	}
}

func TestProducerDeadFiresAfterSustainedBreakage(t *testing.T) {
	m, fired, advance := detectorManager(t)
	failEvery(m, advance, producerDeadAfter, 0)
	advance(4*time.Minute + 59*time.Second)
	m.noteProducerOutcome(ErrUnavailable)
	if *fired != 0 {
		t.Fatalf("a run spanning 4m59s fired %d alert(s), want 0", *fired)
	}
	advance(time.Second)
	m.noteProducerOutcome(ErrUnavailable)
	if *fired != 1 {
		t.Fatalf("a run of %d failures spanning 5 min fired %d alert(s), want 1", producerDeadAfter+2, *fired)
	}
	failEvery(m, advance, 1000, 100*time.Millisecond)
	if *fired != 1 {
		t.Fatalf("a continuing breakage fired %d alert(s), want exactly 1", *fired)
	}
}

func TestProducerDeadRunSurvivesAGrantLapse(t *testing.T) {
	m, fired, advance := detectorManager(t)
	failEvery(m, advance, producerDeadAfter, 0)
	// The grant lapses: PutProducer short-circuits with ErrDisabled, which is
	// neither a failure nor a success. It must not hide a dead path.
	for i := 0; i < 100; i++ {
		if err := m.PutProducer(context.Background(), "aa", []byte("x")); !errors.Is(err, ErrDisabled) {
			t.Fatalf("grantless PutProducer = %v, want ErrDisabled", err)
		}
	}
	advance(4 * time.Minute)
	failEvery(m, advance, producerDeadAfter, time.Minute/producerDeadAfter)
	if *fired != 1 {
		t.Fatalf("a dead path across a grant lapse fired %d alert(s), want 1", *fired)
	}
}

func TestProducerDeadSilenceStartsANewRun(t *testing.T) {
	m, fired, advance := detectorManager(t)
	// An upload that ended inside a window leaves a run open; the next upload
	// minutes later must not be stitched onto it.
	failEvery(m, advance, producerDeadAfter, 0)
	advance(5*time.Minute + time.Second)
	m.noteProducerOutcome(errFillSuppressed)
	if *fired != 0 {
		t.Fatalf("a failure after >5 min of silence fired %d alert(s), want 0 (fresh run)", *fired)
	}
	failEvery(m, advance, producerDeadAfter-1, 0)
	if *fired != 0 {
		t.Fatalf("a fresh run spanning 0 s fired %d alert(s), want 0", *fired)
	}
	advance(5 * time.Minute)
	m.noteProducerOutcome(ErrUnavailable)
	if *fired != 1 {
		t.Fatalf("the fresh run after spanning 5 min fired %d alert(s), want 1", *fired)
	}
}

func TestProducerDeadSilenceDoesNotReArm(t *testing.T) {
	m, fired, advance := detectorManager(t)
	failEvery(m, advance, producerDeadAfter, time.Second) // spans 8.5 min
	if *fired != 1 {
		t.Fatalf("sustained breakage fired %d alert(s), want 1", *fired)
	}
	// A long outage with sparse uploads: silence starts a new run but only a
	// success re-arms, so it pages once, not once per gap.
	advance(10 * time.Minute)
	failEvery(m, advance, producerDeadAfter, time.Second)
	if *fired != 1 {
		t.Fatalf("the same outage after a silence fired %d alert(s), want still 1", *fired)
	}
	m.noteProducerOutcome(nil)
	failEvery(m, advance, producerDeadAfter, time.Second)
	if *fired != 2 {
		t.Fatalf("a new breakage after a success fired %d alert(s), want 2", *fired)
	}
}
