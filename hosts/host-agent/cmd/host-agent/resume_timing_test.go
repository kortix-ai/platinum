package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"testing"
	"time"
)

func TestResumeTimingEventContainsOnlyBoundedOperationalFields(t *testing.T) {
	event := resumeTimingEvent{
		Event:        "platinum.host_resume_timing",
		Version:      1,
		Operation:    "stop_snapshot_fetch",
		SandboxID:    "sbx_opaque",
		Mode:         "cas_tiered",
		Outcome:      "failure",
		FailurePhase: "memory_materialize",
		TotalMS:      42,
		PhaseMS:      map[string]int64{"sidecar_fetch": 2, "memory_materialize": 40, "memory_pagecache_warm": 3},
		LogicalBytes: map[string]int64{"memory": 8192},
	}
	b, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	got := string(b)
	for _, want := range []string{
		`"event":"platinum.host_resume_timing"`,
		`"operation":"stop_snapshot_fetch"`,
		`"failure_phase":"memory_materialize"`,
		`"total_ms":42`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("event %s does not contain %s", got, want)
		}
	}
	for _, forbidden := range []string{"error", "path", "ip", "org", "tenant", "credential", "secret"} {
		if strings.Contains(got, `"`+forbidden+`"`) {
			t.Fatalf("event unexpectedly exposes %q: %s", forbidden, got)
		}
	}
}

func TestResumePhaseRecorderSeparatesSequentialAndConcurrentPhases(t *testing.T) {
	r := newResumePhaseRecorder("stop_snapshot_fetch", "sbx_test", "preflight")
	r.phaseAt = time.Now().Add(-3 * time.Millisecond)
	r.begin("sidecar_fetch")
	r.phaseAt = time.Now().Add(-5 * time.Millisecond)
	r.begin("")
	r.setPhaseMS("rootfs_materialize", 7*time.Millisecond)
	r.setLogicalBytes("rootfs", 4096)
	r.setLogicalBytes("empty", 0)

	if r.phaseMS["preflight"] < 2 {
		t.Fatalf("preflight phase was not recorded: %#v", r.phaseMS)
	}
	if r.phaseMS["sidecar_fetch"] < 4 {
		t.Fatalf("sidecar phase was not recorded: %#v", r.phaseMS)
	}
	if got := r.phaseMS["rootfs_materialize"]; got != 7 {
		t.Fatalf("rootfs materialize = %dms, want 7ms", got)
	}
	if _, ok := r.logicalB["empty"]; ok {
		t.Fatal("zero-byte dimensions must be omitted")
	}
}

func TestNonNegativeMilliseconds(t *testing.T) {
	if got := nonNegativeMilliseconds(-time.Second); got != 0 {
		t.Fatalf("negative duration = %dms, want 0", got)
	}
	if got := nonNegativeMilliseconds(2500 * time.Microsecond); got != 2 {
		t.Fatalf("duration = %dms, want 2", got)
	}
}

func TestConcurrentFailurePhaseDoesNotDoubleCountWallTime(t *testing.T) {
	r := newResumePhaseRecorder("stop_snapshot_fetch", "sbx_test", "")
	r.setPhaseMS("memory_materialize", 8*time.Millisecond)
	r.phaseAt = time.Now().Add(-50 * time.Millisecond)
	r.markFailurePhase("memory_materialize")
	r.recordActive(time.Now())

	if got := r.phaseMS["memory_materialize"]; got != 8 {
		t.Fatalf("memory materialize = %dms, want 8ms", got)
	}
	if r.failurePhase != "memory_materialize" {
		t.Fatalf("failure phase = %q", r.failurePhase)
	}
}

func TestResumeTimingLogNeverIncludesRawError(t *testing.T) {
	var out bytes.Buffer
	oldWriter := log.Writer()
	oldFlags := log.Flags()
	log.SetOutput(&out)
	log.SetFlags(0)
	defer func() {
		log.SetOutput(oldWriter)
		log.SetFlags(oldFlags)
	}()

	r := newResumePhaseRecorder("stop_snapshot_resume", "sbx_opaque", "guest_ready")
	r.emit(errors.New("secret tenant payload must never be logged"))
	got := out.String()
	if strings.Contains(got, "secret tenant payload") {
		t.Fatalf("raw error leaked into timing event: %s", got)
	}
	if !strings.Contains(got, `"failure_phase":"guest_ready"`) {
		t.Fatalf("fixed failure phase missing from timing event: %s", got)
	}
}
