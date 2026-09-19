package main

import (
	"strings"
	"testing"
)

func base() Contract {
	return Contract{
		ConfigID:          "juicefs-s3-writethrough",
		DocRef:            "docs/volumes.md#shared-volumes",
		MaxStalenessMs:    5000,
		LostWritesAllowed: 0,
		TornReadsAllowed:  0,
		ConcurrentWriters: "one-writer",
		AtomicRename:      false,
		FileLocking:       false,
	}
}

func codes(v []Violation) string {
	out := make([]string, 0, len(v))
	for _, x := range v {
		out = append(out, string(x.Severity)+":"+x.Code)
	}
	return strings.Join(out, ",")
}

func TestNoCrashesIsNotAPass(t *testing.T) {
	// The whole point: a run that wrote plenty, crashed nothing, and read nothing back
	// must FAIL rather than report a clean sweep.
	v := Assert(base(), Counts{OpsWritten: 10000, OpsAcknowledged: 10000, OpsVerified: 0})
	if Passed(v) {
		t.Fatal("a run that verified 0 operations must not pass")
	}
	if !strings.Contains(codes(v), "FAIL:nothing_verified") {
		t.Fatalf("want nothing_verified, got %s", codes(v))
	}
}

func TestCleanRunPasses(t *testing.T) {
	v := Assert(base(), Counts{OpsWritten: 100, OpsAcknowledged: 100, OpsVerified: 100})
	if !Passed(v) {
		t.Fatalf("a clean run should pass, got %s", codes(v))
	}
	if len(v) != 0 {
		t.Fatalf("a clean run should report no violations, got %s", codes(v))
	}
}

func TestLostWriteFailsLoudly(t *testing.T) {
	v := Assert(base(), Counts{OpsWritten: 100, OpsAcknowledged: 100, OpsVerified: 99, LostWrites: 1})
	if Passed(v) {
		t.Fatal("a single lost acknowledged write must fail the run")
	}
	if !strings.Contains(codes(v), "FAIL:lost_writes") {
		t.Fatalf("want lost_writes, got %s", codes(v))
	}
	if !strings.Contains(v[0].Detail, "acknowledged") {
		t.Fatalf("the detail must say the write was acknowledged: %q", v[0].Detail)
	}
}

func TestTornReadFails(t *testing.T) {
	v := Assert(base(), Counts{OpsVerified: 50, TornOrPartial: 3})
	if Passed(v) || !strings.Contains(codes(v), "FAIL:torn_or_partial") {
		t.Fatalf("want torn_or_partial failure, got %s", codes(v))
	}
}

func TestStaleBeyondTheDocumentedWindowFails(t *testing.T) {
	c := base()
	c.MaxStalenessMs = 5000
	v := Assert(c, Counts{OpsVerified: 50, StaleReadsBeyondContract: 2, MaxObservedStaleMs: 41000})
	if Passed(v) {
		t.Fatal("staleness past the documented window must fail")
	}
	if !strings.Contains(v[0].Detail, "5000 ms") || !strings.Contains(v[0].Detail, "41000 ms") {
		t.Fatalf("the detail must name both the documented window and the worst observation: %q", v[0].Detail)
	}
}

func TestDuplicateOpsFail(t *testing.T) {
	v := Assert(base(), Counts{OpsVerified: 50, DuplicateOps: 4})
	if Passed(v) || !strings.Contains(codes(v), "FAIL:duplicate_ops") {
		t.Fatalf("want duplicate_ops failure, got %s", codes(v))
	}
}

func TestSilentConflictResolutionFailsOnBothContracts(t *testing.T) {
	one := base()
	v := Assert(one, Counts{OpsVerified: 50, SilentlyResolvedConflicts: 7})
	if Passed(v) {
		t.Fatal("a silently discarded write must fail on a one-writer contract")
	}
	if !strings.Contains(v[0].Detail, "no writer was told") {
		t.Fatalf("the detail must say nobody was told: %q", v[0].Detail)
	}

	multi := base()
	multi.ConcurrentWriters = "multi-writer"
	v2 := Assert(multi, Counts{OpsVerified: 50, SilentlyResolvedConflicts: 7})
	if Passed(v2) {
		t.Fatal("a silently discarded write must fail on a multi-writer contract too")
	}
}

func TestDivergenceIsReportedInBothDirections(t *testing.T) {
	yes, no := true, false

	// Documented as unsupported, observed working: a warning, not a failure, but never
	// silence — code that starts depending on it is the next outage.
	c := base()
	v := Assert(c, Counts{OpsVerified: 10, ObservedAtomicRename: &yes})
	if !Passed(v) {
		t.Fatalf("undocumented capability should warn, not fail: %s", codes(v))
	}
	if !strings.Contains(codes(v), "WARN:undocumented_atomic_rename") {
		t.Fatalf("want a warning about undocumented atomic rename, got %s", codes(v))
	}

	// Documented as supported, observed broken: a failure.
	c2 := base()
	c2.AtomicRename = true
	v2 := Assert(c2, Counts{OpsVerified: 10, ObservedAtomicRename: &no})
	if Passed(v2) || !strings.Contains(codes(v2), "FAIL:missing_atomic_rename") {
		t.Fatalf("want missing_atomic_rename failure, got %s", codes(v2))
	}

	c3 := base()
	c3.FileLocking = true
	v3 := Assert(c3, Counts{OpsVerified: 10, ObservedFileLocking: &no})
	if Passed(v3) || !strings.Contains(codes(v3), "FAIL:missing_file_locking") {
		t.Fatalf("want missing_file_locking failure, got %s", codes(v3))
	}
}

func TestEveryViolationCarriesTheDocReference(t *testing.T) {
	v := Assert(base(), Counts{LostWrites: 1, TornOrPartial: 1, DuplicateOps: 1})
	if len(v) == 0 {
		t.Fatal("want violations")
	}
	for _, x := range v {
		if x.DocRef == "" {
			t.Fatalf("violation %s has no doc reference; a divergence must be settleable against the docs", x.Code)
		}
	}
}

func TestDecodeRecordDetectsTornContent(t *testing.T) {
	rec := encodeRecord(3, 42, []byte("hello world"))
	w, s, intact, ok := DecodeRecord(rec)
	if !ok || !intact || w != 3 || s != 42 {
		t.Fatalf("clean record: ok=%v intact=%v w=%d s=%d", ok, intact, w, s)
	}

	// Truncated body: the header survives, the checksum does not match.
	torn := rec[:len(rec)-4]
	_, _, intact2, ok2 := DecodeRecord(torn)
	if !ok2 {
		t.Fatal("a truncated body should still parse its header")
	}
	if intact2 {
		t.Fatal("a truncated body must not be reported intact")
	}

	// Flipped byte in the body.
	flipped := append([]byte(nil), rec...)
	flipped[len(flipped)-1] ^= 0xff
	if _, _, intact3, _ := DecodeRecord(flipped); intact3 {
		t.Fatal("a corrupted body must not be reported intact")
	}

	// Garbage.
	if _, _, _, ok4 := DecodeRecord([]byte("not a record at all\n")); ok4 {
		t.Fatal("garbage must not parse as a record")
	}
}
