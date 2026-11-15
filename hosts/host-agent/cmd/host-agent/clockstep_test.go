package main

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A host's wall clock steps (an NTP correction, a resume) by hours. The
// elapsed times below are kept on monoclock, so no step moves them.
//
// Each test first puts stamps hours away from time.Now() (clockApart), so a
// site that mixes a time.Now() reading with a stamp reads hours wrong, and
// makes time pass with pass, which a site reading only time.Now() never
// sees: to it, the wall clock has stepped back by that much.

const clockStep = 3 * time.Hour

func clockApart(t *testing.T) { t.Cleanup(monoclock.Advance(5 * time.Hour)) }

func pass(t *testing.T, d time.Duration) { t.Cleanup(monoclock.Advance(d)) }

func stepWall(t *testing.T, d time.Duration) { t.Cleanup(monoclock.StepWall(d)) }

// A step back used to keep the reserve gauge's answer for the step: cache
// writes went on filling a data disk past its reserve, or stayed refused
// after it had room again.
func TestReserveGaugeAcrossAStepBack(t *testing.T) {
	clockApart(t)
	g := &reserveGauge{name: "test line", line: func(int64) int64 { return 0 }}
	g.insideLine()
	first := g.checked.Load()
	g.insideLine()
	if g.checked.Load() != first {
		t.Fatal("statfs read twice inside reserveGaugeTTL")
	}
	pass(t, 2*reserveGaugeTTL)
	stepWall(t, -clockStep)
	g.insideLine()
	if g.checked.Load() == first {
		t.Fatal("a statfs older than reserveGaugeTTL was reused after a step back")
	}
}

// A step back used to keep every volume stream of a host no control plane
// polls for the step; a step forward stopped them under a polling one.
func TestVolSeqIdleAcrossWallSteps(t *testing.T) {
	clockApart(t)
	h := &volSeqHost{reps: map[string]*volSeqRep{}, byRoot: map[string]*volSeqRep{}, wake: make(chan struct{})}
	h.pull(httptest.NewRecorder(), httptest.NewRequest("POST", "/v1/seq/pull", strings.NewReader("{")))
	stepWall(t, clockStep)
	if h.idle() {
		t.Error("polled just now, idle after a step forward")
	}
	pass(t, 2*volSeqIdle)
	stepWall(t, -2*clockStep)
	if !h.idle() {
		t.Error("unpolled for twice volSeqIdle, not idle after a step back")
	}
}

// A step back used to let the heartbeat call a volSave list complete for
// the step after the daemon stopped refreshing it; a step forward called a
// fresh one stale.
func TestVolSaveListFreshAcrossWallSteps(t *testing.T) {
	prev := volSaveAt.Load()
	t.Cleanup(func() { volSaveAt.Store(prev) })
	clockApart(t)
	noteVolSaveFresh()
	stepWall(t, clockStep)
	if !volSaveListFresh() {
		t.Error("a list refreshed just now reads as stale after a step forward")
	}
	pass(t, 2*volSaveFresh)
	stepWall(t, -2*clockStep)
	if volSaveListFresh() {
		t.Error("a list refreshed two minutes ago reads as fresh after a step back")
	}
}

// A step back used to hold the guestfs jail's page for the step on top of
// its ten minutes.
func TestGuestFSJailPageAcrossAStepBack(t *testing.T) {
	prev := guestFSJailLastPage.Load()
	t.Cleanup(func() { guestFSJailLastPage.Store(prev) })
	clockApart(t)
	guestFSJailLastPage.Store(0)
	noteGuestFSJailFailure("e2fsck", errors.New("x"))
	first := guestFSJailLastPage.Load()
	noteGuestFSJailFailure("e2fsck", errors.New("x"))
	if guestFSJailLastPage.Load() != first {
		t.Fatal("paged twice inside ten minutes")
	}
	pass(t, 11*time.Minute)
	stepWall(t, -clockStep)
	noteGuestFSJailFailure("e2fsck", errors.New("x"))
	if guestFSJailLastPage.Load() == first {
		t.Fatal("no page eleven minutes later after a step back")
	}
}
