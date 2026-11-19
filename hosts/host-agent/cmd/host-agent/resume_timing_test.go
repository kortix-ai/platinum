package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
)

// sampleTierStats is a populated MaterializeStats, used wherever a test needs
// a non-zero tier block. Values are arbitrary but internally plausible.
func sampleTierStats() *cas.MaterializeStats {
	return &cas.MaterializeStats{
		Outcome: "materialized", WallMS: 88, Chunks: 20480,
		Zeroed: 14387, L1Clone: 5900, L1Read: 10, L2Hit: 120, S3Hit: 63, TrashHit: 0, Coalesced: 4,
		Cloned: 6231, Copied: 79,
		BytesL2: 120 << 20, BytesS3: 63 << 20, BytesTrash: 0,
		L2Attempts: 179, L2Misses: 55, L2Timeouts: 2, L2Errors: 2, L2Disabled: 0,
		S3Attempts: 66, S3Errors: 3,
		FillOffered: 63, FillAccepted: 60, FillDeclined: 3, FillDisabled: 0,
		SlotWait:       cas.TierLatency{Samples: 20480, WorkerMS: 4100},
		L2Get:          cas.TierLatency{Samples: 179, WorkerMS: 3600},
		S3Get:          cas.TierLatency{Samples: 66, WorkerMS: 9800},
		Fetch:          cas.TierLatency{Samples: 193, WorkerMS: 14200},
		SlotOccupiedMS: 620, FetchOccupiedMS: 4100,
	}
}

func TestResumeTimingEventContainsOnlyBoundedOperationalFields(t *testing.T) {
	event := resumeTimingEvent{
		Event:        "platinum.host_resume_timing",
		Version:      2,
		Operation:    "stop_snapshot_fetch",
		SandboxID:    "sbx_opaque",
		Mode:         "cas_tiered",
		Outcome:      "failure",
		FailurePhase: "memory_materialize",
		TotalMS:      42,
		PhaseMS:      map[string]int64{"sidecar_fetch": 2, "memory_materialize": 40, "memory_pagecache_warm": 3},
		LogicalBytes: map[string]int64{"memory": 8192},
		Tiers: &resumeTierBlock{
			HistLEMS: cas.LatencyBucketLE(),
			Memory:   sampleTierStats(),
		},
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
		`"hist_le_ms":`,
		`"outcome":"materialized"`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("event %s does not contain %s", got, want)
		}
	}
	for _, forbidden := range []string{"error", "path", "ip", "org", "tenant", "credential", "secret", "sha", "key", "template"} {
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

// TestResumeTimingTierBlockHasFixedKeys pins the tier block's cardinality: a
// consumer parsing this event should never see a key it didn't already know
// about, and the histogram arrays must always be the shared, fixed width.
func TestResumeTimingTierBlockHasFixedKeys(t *testing.T) {
	block := resumeTierBlock{
		HistLEMS: cas.LatencyBucketLE(),
		Rootfs:   sampleTierStats(),
	}
	b, err := json.Marshal(block)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(b, &decoded); err != nil {
		t.Fatal(err)
	}
	rootfs, ok := decoded["rootfs"].(map[string]any)
	if !ok {
		t.Fatalf("decoded tiers.rootfs is not an object: %#v", decoded["rootfs"])
	}
	wantKeys := map[string]bool{
		"outcome": true, "wall_ms": true, "chunks": true,
		"zeroed": true, "l1_clone": true, "l1_read": true, "l2_hit": true, "s3_hit": true, "trash_hit": true, "coalesced": true,
		"cloned": true, "copied": true,
		"bytes_l2": true, "bytes_s3": true, "bytes_trash": true,
		"l2_attempts": true, "l2_misses": true, "l2_timeouts": true, "l2_errors": true, "l2_disabled": true,
		"s3_attempts": true, "s3_errors": true, "s3_hedges": true, "s3_hedge_wins": true,
		"fill_offered": true, "fill_accepted": true, "fill_declined": true, "fill_disabled": true,
		"slot_wait": true, "l2_get": true, "s3_get": true, "fetch": true,
		"decode": true, "publish": true, "place": true,
		"slot_occupied_ms": true, "fetch_occupied_ms": true,
	}
	if len(rootfs) != len(wantKeys) {
		t.Fatalf("tiers.rootfs has %d keys, want %d: %v", len(rootfs), len(wantKeys), rootfs)
	}
	for k := range rootfs {
		if !wantKeys[k] {
			t.Fatalf("tiers.rootfs has an unexpected key %q — bounded cardinality has drifted", k)
		}
	}

	fetch, ok := rootfs["fetch"].(map[string]any)
	if !ok {
		t.Fatalf("tiers.rootfs.fetch is not an object: %#v", rootfs["fetch"])
	}
	hist, ok := fetch["hist"].([]any)
	if !ok || len(hist) != cas.LatencyBuckets {
		t.Fatalf("tiers.rootfs.fetch.hist has %d entries, want %d", len(hist), cas.LatencyBuckets)
	}
	histLE, ok := decoded["hist_le_ms"].([]any)
	if !ok || len(histLE) != cas.LatencyBuckets-1 {
		t.Fatalf("hist_le_ms has %d entries, want %d", len(histLE), cas.LatencyBuckets-1)
	}
}

// TestResumeTimingOmitsTiersWhenNoneRecorded is finding 0.1: loadAndResume's
// timing event (stop_snapshot_resume) reads already-local files and never
// materializes anything, so it must never carry a tiers block at all — and a
// caller passing an unrecognized object name must be silently ignored rather
// than growing the event an open-ended key.
func TestResumeTimingOmitsTiersWhenNoneRecorded(t *testing.T) {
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
	r.setTierStats("sidecar", sampleTierStats()) // not a recognized object name
	r.emit(nil)

	got := out.String()
	if strings.Contains(got, `"tiers"`) {
		t.Fatalf("stop_snapshot_resume must never emit a tiers block: %s", got)
	}
	if len(r.tiers) != 0 {
		t.Fatalf(`setTierStats("sidecar", ...) was accepted — only rootfs/memory are valid object names, got %v`, r.tiers)
	}
}

func TestStopTimingIsItsOwnEventAndStartsDiskOnly(t *testing.T) {
	var out bytes.Buffer
	oldWriter := log.Writer()
	oldFlags := log.Flags()
	log.SetOutput(&out)
	log.SetFlags(0)
	defer func() {
		log.SetOutput(oldWriter)
		log.SetFlags(oldFlags)
	}()

	r := newStopPhaseRecorder("sbx_opaque", "upload_lock")
	r.begin("quiesce")
	r.emit(nil)
	got := out.String()
	if !strings.HasPrefix(got, "[stop-timing] ") {
		t.Fatalf("stop event not tagged [stop-timing]: %s", got)
	}
	for _, want := range []string{`"event":"platinum.host_stop_timing"`, `"operation":"stop_snapshot"`, `"mode":"disk_only"`, `"upload_lock":`, `"quiesce":`} {
		if !strings.Contains(got, want) {
			t.Fatalf("stop event lacks %s: %s", want, got)
		}
	}

	out.Reset()
	r = newStopPhaseRecorder("sbx_opaque", "upload_lock")
	r.begin("hypervisor_snapshot")
	r.mode = "memory_snapshot"
	r.emit(errors.New("secret tenant payload must never be logged"))
	got = out.String()
	if strings.Contains(got, "secret tenant payload") || !strings.Contains(got, `"failure_phase":"hypervisor_snapshot"`) || !strings.Contains(got, `"mode":"memory_snapshot"`) {
		t.Fatalf("failed stop event wrong: %s", got)
	}

	out.Reset()
	newResumePhaseRecorder("stop_snapshot_resume", "sbx_opaque", "guest_ready").emit(nil)
	if got := out.String(); !strings.HasPrefix(got, "[resume-timing] ") || !strings.Contains(got, `"event":"platinum.host_resume_timing"`) {
		t.Fatalf("resume event changed: %s", got)
	}
}
