package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestEmitLadderMarksUnobservedRungsNotMeasured(t *testing.T) {
	base := Sample{Schema: "uvbench/sample/v1", RunID: "run1", Op: "write_1024"}
	got := EmitLadder(base, map[Rung]int64{D0: 1_000_000, D1: 9_000_000})

	if len(got) != len(AllRungs) {
		t.Fatalf("want one record per rung (%d), got %d", len(AllRungs), len(got))
	}
	byRung := map[Rung]Sample{}
	for _, s := range got {
		byRung[s.Rung] = s
	}

	if byRung[D0].State != "measured" || byRung[D0].ElapsedMs != 1.0 {
		t.Fatalf("D0: want measured 1.0ms, got %s %v", byRung[D0].State, byRung[D0].ElapsedMs)
	}
	if byRung[D1].State != "measured" || byRung[D1].ElapsedMs != 9.0 {
		t.Fatalf("D1: want measured 9.0ms, got %s %v", byRung[D1].State, byRung[D1].ElapsedMs)
	}
	for _, r := range []Rung{D2, D3, V1, V2} {
		s := byRung[r]
		if s.State != "not_measured" {
			t.Fatalf("%s: want not_measured, got %s", r, s.State)
		}
		if s.ElapsedMs != 0 || s.MonoNs != 0 {
			t.Fatalf("%s: an unobserved rung must carry no timing at all", r)
		}
		if !strings.Contains(s.Reason, "not observable from inside the guest") {
			t.Fatalf("%s: want a reason explaining why, got %q", r, s.Reason)
		}
	}
}

func TestNotMeasuredSerializesWithoutATimingField(t *testing.T) {
	// The JSON must not carry elapsed_ms at all for an unmeasured rung: a downstream
	// reader must never be able to pick up a 0 and treat it as a fast durable write.
	s := NotMeasured(Sample{Schema: "uvbench/sample/v1", RunID: "run1"}, D3, "no object store behind this config")
	var m map[string]any
	if err := json.Unmarshal([]byte(s.JSON()), &m); err != nil {
		t.Fatal(err)
	}
	if _, ok := m["elapsed_ms"]; ok {
		t.Fatalf("not_measured record must omit elapsed_ms, got %v", m["elapsed_ms"])
	}
	if _, ok := m["mono_ns"]; ok {
		t.Fatalf("not_measured record must omit mono_ns, got %v", m["mono_ns"])
	}
	if m["state"] != "not_measured" || m["reason"] == "" {
		t.Fatalf("want state not_measured with a reason, got %v", m)
	}
}

func TestD0NeverExceedsD1WithinAnOperation(t *testing.T) {
	// Both rungs share one t0, so the ladder is monotonic by construction.
	got := EmitLadder(Sample{}, map[Rung]int64{D0: 500_000, D1: 12_000_000})
	var d0, d1 float64
	for _, s := range got {
		switch s.Rung {
		case D0:
			d0 = s.ElapsedMs
		case D1:
			d1 = s.ElapsedMs
		}
	}
	if d0 > d1 {
		t.Fatalf("D0 (%v) must not exceed D1 (%v)", d0, d1)
	}
}

func TestRunDirRequiresAValidRunID(t *testing.T) {
	for _, bad := range []string{"", "ab", "Has-Upper", "has space", "-leading", "a/b"} {
		if _, err := RunDir("/mnt/vol", bad); err == nil {
			t.Fatalf("runid %q should have been refused", bad)
		}
	}
	dir, err := RunDir("/mnt/vol", "run1")
	if err != nil {
		t.Fatal(err)
	}
	if dir != "/mnt/vol/uvbench-run1" {
		t.Fatalf("want /mnt/vol/uvbench-run1, got %s", dir)
	}
}

func TestSafeJoinRefusesEscape(t *testing.T) {
	for _, rel := range []string{"../other", "../../etc/passwd", "w0/../../escape", "/absolute"} {
		if _, err := SafeJoin("/mnt/vol", "run1", rel); !errors.Is(err, ErrOutsideRunDir) {
			t.Fatalf("rel %q should have been refused with ErrOutsideRunDir, got %v", rel, err)
		}
	}
	p, err := SafeJoin("/mnt/vol", "run1", "w0/f1.bin")
	if err != nil {
		t.Fatal(err)
	}
	if p != "/mnt/vol/uvbench-run1/w0/f1.bin" {
		t.Fatalf("unexpected path %s", p)
	}
}

func TestOwnedByRunGatesTeardown(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{"/mnt/vol/uvbench-run1", true},
		{"/mnt/vol/uvbench-run1/w0/f1.bin", true},
		{"/mnt/vol/uvbench-run2/w0/f1.bin", false},
		{"/mnt/vol/uvbench-run10", false}, // prefix lookalike
		{"/mnt/vol/customer-data", false},
		{"/mnt/vol", false},
		{"/", false},
	}
	for _, c := range cases {
		if got := OwnedByRun("/mnt/vol", "run1", c.path); got != c.want {
			t.Fatalf("OwnedByRun(%q) = %v, want %v", c.path, got, c.want)
		}
	}
	if OwnedByRun("/mnt/vol", "", "/mnt/vol/uvbench-") {
		t.Fatal("an empty runid must own nothing")
	}
}

func TestSummarizeReturnsNilRatherThanAZeroedStats(t *testing.T) {
	// The point: with no samples there is no p99. Returning a zeroed Stats would put a
	// 0 ms p99 in the report, which reads as "instant" rather than "not measured".
	if got := Summarize(nil, 0, 10); got != nil {
		t.Fatalf("want nil for an empty sample set, got %+v", got)
	}
	st := Summarize([]float64{5, 1, 3, 2, 4}, 7, 5)
	if st == nil {
		t.Fatal("want stats")
	}
	if st.Count != 5 || st.DiscardedWarmup != 7 {
		t.Fatalf("unexpected count/discard: %+v", st)
	}
	if st.MaxMs != 5 {
		t.Fatalf("want max 5, got %v", st.MaxMs)
	}
	if st.ThroughputOpsS != 1 {
		t.Fatalf("want 1 op/s, got %v", st.ThroughputOpsS)
	}
}

func TestPercentileIsNearestRankNotInterpolated(t *testing.T) {
	s := []float64{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
	if got := Percentile(s, 50); got != 5 {
		t.Fatalf("p50 want 5, got %v", got)
	}
	if got := Percentile(s, 99); got != 10 {
		t.Fatalf("p99 want 10, got %v", got)
	}
	// Every returned value must be a value that was actually observed.
	for _, p := range []float64{1, 25, 50, 75, 95, 99, 100} {
		v := Percentile(s, p)
		found := false
		for _, x := range s {
			if x == v {
				found = true
			}
		}
		if !found {
			t.Fatalf("p%v returned %v, which was never observed", p, v)
		}
	}
}

func TestMakeRecordCarriesWriterSeqAndChecksum(t *testing.T) {
	b := makeRecord("run1", 3, 42, 1024)
	head := string(b[:80])
	if !strings.HasPrefix(head, "uvbench1 run1 3 42 ") {
		t.Fatalf("record header must carry runid, writer and seq: %q", head)
	}
	if len(b) != 1024 {
		t.Fatalf("want 1024 bytes, got %d", len(b))
	}
}
