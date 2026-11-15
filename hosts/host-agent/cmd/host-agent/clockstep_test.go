package main

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A host's wall clock steps (an NTP correction, a resume) by hours. The
// elapsed times below are kept on monoclock, so no step moves them.

const clockStep = 3 * time.Hour

func stepWall(t *testing.T, d time.Duration) { t.Cleanup(monoclock.StepWall(d)) }

// A step back used to keep the reserve gauge's answer for the step: cache
// writes went on filling a data disk past its reserve, or stayed refused
// after it had room again.
func TestReserveGaugeAcrossAStepBack(t *testing.T) {
	g := &reserveGauge{name: "test line", line: func(int64) int64 { return 0 }}
	old := monoclock.Now() - int64(2*reserveGaugeTTL)
	g.checked.Store(old)
	stepWall(t, -clockStep)
	g.insideLine()
	if g.checked.Load() == old {
		t.Fatal("a statfs older than reserveGaugeTTL was reused after a step back")
	}
}

// A step back used to keep every volume stream of a host no control plane
// polls for the step; a step forward stopped them under a polling one.
func TestVolSeqIdleAcrossWallSteps(t *testing.T) {
	h := &volSeqHost{}
	h.lastPull.Store(monoclock.Now() - int64(2*volSeqIdle))
	undo := monoclock.StepWall(-clockStep)
	if !h.idle() {
		t.Error("unpolled for twice volSeqIdle, not idle after a step back")
	}
	undo()
	h.lastPull.Store(monoclock.Now())
	stepWall(t, clockStep)
	if h.idle() {
		t.Error("polled just now, idle after a step forward")
	}
}

// A step back used to let the heartbeat call a volSave list complete for
// the step after the daemon stopped refreshing it; a step forward called a
// fresh one stale.
func TestVolSaveListFreshAcrossWallSteps(t *testing.T) {
	prev := volSaveAt.Load()
	t.Cleanup(func() { volSaveAt.Store(prev) })
	volSaveAt.Store(monoclock.Now() - int64(2*volSaveFresh))
	undo := monoclock.StepWall(-clockStep)
	if volSaveListFresh() {
		t.Error("a list refreshed two minutes ago reads as fresh after a step back")
	}
	undo()
	volSaveAt.Store(monoclock.Now())
	stepWall(t, clockStep)
	if !volSaveListFresh() {
		t.Error("a list refreshed just now reads as stale after a step forward")
	}
}
