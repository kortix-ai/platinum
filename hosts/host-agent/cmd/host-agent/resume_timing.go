package main

import (
	"encoding/json"
	"log"
	"time"
)

// resumePhaseRecorder emits one bounded, machine-readable timing event for a
// restore operation. It intentionally carries only an opaque sandbox id,
// fixed phase names, durations, and logical byte counts: never paths, IPs,
// tenant metadata, credentials, or raw error strings.
//
// The existing human-readable breadcrumbs stay in place. This event is the
// stable surface used to compare cold fetch and resume phases across storage
// tiers without changing the restore path itself.
type resumePhaseRecorder struct {
	operation    string
	sandboxID    string
	mode         string
	startedAt    time.Time
	phaseAt      time.Time
	activePhase  string
	failurePhase string
	phaseMS      map[string]int64
	logicalB     map[string]int64
}

type resumeTimingEvent struct {
	Event        string           `json:"event"`
	Version      int              `json:"version"`
	Operation    string           `json:"operation"`
	SandboxID    string           `json:"sandbox_id"`
	Mode         string           `json:"mode,omitempty"`
	Outcome      string           `json:"outcome"`
	FailurePhase string           `json:"failure_phase,omitempty"`
	TotalMS      int64            `json:"total_ms"`
	PhaseMS      map[string]int64 `json:"phase_ms"`
	LogicalBytes map[string]int64 `json:"logical_bytes,omitempty"`
}

func newResumePhaseRecorder(operation, sandboxID, firstPhase string) *resumePhaseRecorder {
	now := time.Now()
	return &resumePhaseRecorder{
		operation:   operation,
		sandboxID:   sandboxID,
		startedAt:   now,
		phaseAt:     now,
		activePhase: firstPhase,
		phaseMS:     make(map[string]int64),
		logicalB:    make(map[string]int64),
	}
}

func (r *resumePhaseRecorder) begin(phase string) {
	now := time.Now()
	r.recordActive(now)
	r.activePhase = phase
	r.phaseAt = now
}

func (r *resumePhaseRecorder) recordActive(now time.Time) {
	if r.activePhase == "" {
		return
	}
	r.phaseMS[r.activePhase] += nonNegativeMilliseconds(now.Sub(r.phaseAt))
}

func (r *resumePhaseRecorder) setPhaseMS(phase string, d time.Duration) {
	r.phaseMS[phase] = nonNegativeMilliseconds(d)
}

func (r *resumePhaseRecorder) setLogicalBytes(name string, n int64) {
	if n > 0 {
		r.logicalB[name] = n
	}
}

// markFailurePhase attributes a concurrent failure without charging the
// operation's whole wall time to that phase a second time. Concurrent phase
// durations are recorded explicitly with setPhaseMS.
func (r *resumePhaseRecorder) markFailurePhase(phase string) {
	r.activePhase = ""
	r.failurePhase = phase
}

func (r *resumePhaseRecorder) emit(err error) {
	now := time.Now()
	r.recordActive(now)
	outcome := "success"
	failurePhase := ""
	if err != nil {
		outcome = "failure"
		failurePhase = r.failurePhase
		if failurePhase == "" {
			failurePhase = r.activePhase
		}
	}
	event := resumeTimingEvent{
		Event:        "platinum.host_resume_timing",
		Version:      1,
		Operation:    r.operation,
		SandboxID:    r.sandboxID,
		Mode:         r.mode,
		Outcome:      outcome,
		FailurePhase: failurePhase,
		TotalMS:      nonNegativeMilliseconds(now.Sub(r.startedAt)),
		PhaseMS:      r.phaseMS,
		LogicalBytes: r.logicalB,
	}
	b, marshalErr := json.Marshal(event)
	if marshalErr != nil {
		log.Printf("[resume-timing] marshal failed operation=%s", r.operation)
		return
	}
	log.Printf("[resume-timing] %s", b)
}

func nonNegativeMilliseconds(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return d.Milliseconds()
}
