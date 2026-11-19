package main

import (
	"encoding/json"
	"log"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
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
	event        string // "platinum.host_resume_timing" or "platinum.host_stop_timing"
	logTag       string // the log line's [tag]
	operation    string
	sandboxID    string
	mode         string
	startedAt    time.Time
	phaseAt      time.Time
	activePhase  string
	failurePhase string
	phaseMS      map[string]int64
	logicalB     map[string]int64
	// tiers holds at most one entry per fixed object name ("rootfs",
	// "memory") — see setTierStats. Only stop_snapshot_fetch ever populates
	// it; loadAndResume's timing event (stop_snapshot_resume) reads
	// already-local files and never calls setTierStats, so its event omits
	// the block entirely (see the emit omitempty below).
	tiers map[string]*cas.MaterializeStats
}

// resumeTierBlock carries per-object storage-tier attribution. Fixed object
// names only — never a sha, key, or path. hist_le_ms describes the shared
// histogram bucket edges once per event instead of every consumer
// hardcoding cas's bucket boundaries.
type resumeTierBlock struct {
	HistLEMS []int64               `json:"hist_le_ms"`
	Rootfs   *cas.MaterializeStats `json:"rootfs,omitempty"`
	Memory   *cas.MaterializeStats `json:"memory,omitempty"`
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
	Tiers        *resumeTierBlock `json:"tiers,omitempty"`
}

func newResumePhaseRecorder(operation, sandboxID, firstPhase string) *resumePhaseRecorder {
	now := time.Now()
	return &resumePhaseRecorder{
		event:       "platinum.host_resume_timing",
		logTag:      "resume-timing",
		operation:   operation,
		sandboxID:   sandboxID,
		startedAt:   now,
		phaseAt:     now,
		activePhase: firstPhase,
		phaseMS:     make(map[string]int64),
		logicalB:    make(map[string]int64),
		tiers:       make(map[string]*cas.MaterializeStats),
	}
}

// newStopPhaseRecorder times one stop the same way: fixed phase names and
// durations, one "[stop-timing]" event per pauseAndSave whatever it returns.
// Mode starts "disk_only" and becomes "memory_snapshot" once the hypervisor is
// asked for the memory image.
func newStopPhaseRecorder(sandboxID, firstPhase string) *resumePhaseRecorder {
	r := newResumePhaseRecorder("stop_snapshot", sandboxID, firstPhase)
	r.event = "platinum.host_stop_timing"
	r.logTag = "stop-timing"
	r.mode = "disk_only"
	return r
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

// setTierStats records one object's tier attribution. name must be a fixed
// object label ("rootfs" or "memory") — anything else is ignored rather than
// grown into an open-ended key, the same bounded-cardinality contract every
// other field on this event already holds. Stores a value copy: the caller's
// MaterializeStats is a stack local that goes out of scope right after this
// call, and doMaterialize's own snapshot has already finished by the time a
// caller can see it (see cas.MaterializeStats).
func (r *resumePhaseRecorder) setTierStats(name string, s *cas.MaterializeStats) {
	if s == nil {
		return
	}
	switch name {
	case "rootfs", "memory":
	default:
		return
	}
	cp := *s
	r.tiers[name] = &cp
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
		Event:        r.event,
		Version:      2,
		Operation:    r.operation,
		SandboxID:    r.sandboxID,
		Mode:         r.mode,
		Outcome:      outcome,
		FailurePhase: failurePhase,
		TotalMS:      nonNegativeMilliseconds(now.Sub(r.startedAt)),
		PhaseMS:      r.phaseMS,
		LogicalBytes: r.logicalB,
	}
	if len(r.tiers) > 0 {
		event.Tiers = &resumeTierBlock{
			HistLEMS: cas.LatencyBucketLE(),
			Rootfs:   r.tiers["rootfs"],
			Memory:   r.tiers["memory"],
		}
	}
	b, marshalErr := json.Marshal(event)
	if marshalErr != nil {
		log.Printf("[%s] marshal failed operation=%s", r.logTag, r.operation)
		return
	}
	log.Printf("[%s] %s", r.logTag, b)
}

func nonNegativeMilliseconds(d time.Duration) int64 {
	if d <= 0 {
		return 0
	}
	return d.Milliseconds()
}
