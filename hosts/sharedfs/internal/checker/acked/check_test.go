package acked

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
)

// Deterministic checks of CheckAcked on synthetic histories.
func TestCheckAckedFailedOpsAndLosses(t *testing.T) {
	tr := true
	base := []aline{
		{Seq: 1, Ph: "intent", Kind: "create", Dir: 10, Name: "a", Data: "A", T: 100},
		{Seq: 1, Ph: "result", Kind: "create", Dir: 10, Name: "a", Ino: 11, Data: "A", T: 110},
		// failed (ETIMEDOUT) but metad applied it; resolved after a restart
		{Seq: 2, Ph: "intent", Kind: "create", Dir: 10, Name: "b", Data: "B", T: 120},
		{Seq: 2, Ph: "result", Kind: "create", Dir: 10, Name: "b", Data: "B", Errno: 60, T: 130},
		{Seq: 2, Ph: "resolve", Kind: "create", Dir: 10, Name: "b", Apply: &tr, Data: "B", T: 140},
		// failed, never resolved (holder died, run ended): unknown either way
		{Seq: 3, Ph: "intent", Kind: "unlink", Dir: 10, Name: "a", T: 150},
		{Seq: 3, Ph: "result", Kind: "unlink", Dir: 10, Name: "a", Errno: 60, T: 160},
		// acked, then reported lost (with a conflict before the report)
		{Seq: 4, Ph: "intent", Kind: "create", Dir: 10, Name: "c", Data: "C", T: 170},
		{Seq: 4, Ph: "result", Kind: "create", Dir: 10, Name: "c", Ino: 12, Data: "C", T: 180},
		{Ph: "lost", T: 300, Lost: []client2.LostOp{{Lease: 10, Op: "create", Parent: 10, Name: "c", NewIno: 12, AckNs: 175, Time: 300,
			Reason: "lease broken: test"}}},
	}
	cf := []Conflict{{Dir: 10, Name: "cw-1", T: 250}}
	check := func(lines []aline, final map[string]string, conf []Conflict) *AckedReport {
		r := &AckedReport{}
		CheckAcked("h", lines, map[uint64]map[string]string{10: final}, conf, r)
		return r
	}
	for _, final := range []map[string]string{{"a": "A", "b": "B", "cw-1": ""}, {"b": "B", "cw-1": ""}} {
		if r := check(base, final, cf); len(r.Anomalies) != 0 {
			t.Fatalf("clean history flagged: %v", r.Anomalies)
		}
	}
	if r := check(base, map[string]string{"a": "A", "cw-1": ""}, cf); r.UnreportedLost != 1 {
		t.Fatalf("missing resolved-applied b not flagged: %v", r.Anomalies)
	}
	if r := check(base, map[string]string{"a": "A", "b": "B", "c": "C"}, cf); len(r.Anomalies) == 0 {
		t.Fatal("a reported-lost op present in metad not flagged")
	}
	if r := check(base, map[string]string{"a": "A", "b": "B"}, nil); len(r.Anomalies) == 0 {
		t.Fatal("a loss without a conflicting change not flagged")
	}
	// a conflicting create of unknown outcome counts iff metad has it
	maybe := []Conflict{{Dir: 10, Name: "cw-1", T: 250, Maybe: true}}
	if r := check(base, map[string]string{"a": "A", "b": "B", "cw-1": ""}, maybe); len(r.Anomalies) != 0 {
		t.Fatalf("an unknown-outcome conflict that happened: %v", r.Anomalies)
	}
	if r := check(base, map[string]string{"a": "A", "b": "B"}, maybe); len(r.Anomalies) == 0 {
		t.Fatal("an unknown-outcome conflict that did not happen excused a loss")
	}
	// the conflict counts from when it was sent, not when its answer came
	if r := check(base, map[string]string{"a": "A", "b": "B", "cw-1": ""}, []Conflict{{Dir: 10, Name: "cw-1", T: 301}}); len(r.Anomalies) == 0 {
		t.Fatal("a conflict sent after the loss was reported excused it")
	}
	// a fresh unresolved name in metad is unknown, not an anomaly; an
	// unexplained one is an anomaly
	if r := check(base, map[string]string{"a": "A", "b": "B", "zz": "?"}, cf); len(r.Anomalies) != 1 {
		t.Fatalf("unexplained file: %v", r.Anomalies)
	}
}

// the durable-loss self-check can inject when every loss is a publish
func TestSelfCheckInjectsOnPublishLoss(t *testing.T) {
	lines := []aline{
		{Seq: 1, Ph: "intent", Kind: "create", Dir: 10, Name: "a", Data: "A", T: 100},
		{Seq: 1, Ph: "result", Kind: "create", Dir: 10, Name: "a", Ino: 11, Data: "A", T: 110},
		{Seq: 2, Ph: "intent", Kind: "write", Dir: 10, Name: "a", Ino: 11, Data: "B", T: 120},
		{Seq: 2, Ph: "result", Kind: "write", Dir: 10, Name: "a", Ino: 11, Data: "B", T: 130},
		{Ph: "lost", T: 300, Lost: []client2.LostOp{{Lease: 10, Op: "publish", Ino: 11, AckNs: 125, Time: 300, Reason: "lease broken: test"}}},
	}
	a, ok := lostAckedOp(lines)
	if !ok || a.Seq != 2 {
		t.Fatalf("no injectable op: %+v %v", a, ok)
	}
	final := map[uint64]map[string]string{10: {"a": "A", "cw-1": ""}}
	cf := []Conflict{{Dir: 10, Name: "cw-1", T: 250}}
	r := &AckedReport{}
	CheckAcked("h", lines, final, cf, r)
	if len(r.Anomalies) != 0 {
		t.Fatalf("clean history flagged: %v", r.Anomalies)
	}
	fake := uint64(1) << 60
	inj := append(append([]aline(nil), lines...), aline{Ph: "intent", Kind: "fsync", Dir: 10, T: a.T + 1, Seq: fake},
		aline{Ph: "result", Kind: "fsync", Dir: 10, Upto: a.Seq, T: a.T + 2, Seq: fake})
	r = &AckedReport{}
	CheckAcked("h", inj, final, cf, r)
	if len(r.Anomalies) == 0 {
		t.Fatal("a lost publish covered by an fsync was not flagged")
	}
}

// a create whose content alone was lost: injectable, and a durable claim on
// it is flagged
func TestSelfCheckInjectsOnLostCreateContent(t *testing.T) {
	lines := []aline{
		{Seq: 1, Ph: "intent", Kind: "create", Dir: 10, Name: "a", Data: "A", T: 100},
		{Seq: 1, Ph: "result", Kind: "create", Dir: 10, Name: "a", Ino: 11, Data: "A", T: 110},
		{Ph: "lost", T: 300, Lost: []client2.LostOp{{Lease: 10, Op: "publish", Ino: 11, AckNs: 105, Time: 300, Reason: "lease broken: test"}}},
	}
	a, ok := lostAckedOp(lines)
	if !ok || a.Seq != 1 {
		t.Fatalf("no injectable op: %+v %v", a, ok)
	}
	final := map[uint64]map[string]string{10: {"a": "", "cw-1": ""}}
	cf := []Conflict{{Dir: 10, Name: "cw-1", T: 250}}
	r := &AckedReport{}
	CheckAcked("h", lines, final, cf, r)
	if len(r.Anomalies) != 0 {
		t.Fatalf("clean history flagged: %v", r.Anomalies)
	}
	fake := uint64(1) << 60
	inj := append(append([]aline(nil), lines...), aline{Ph: "intent", Kind: "fsync", Dir: 10, T: a.T + 1, Seq: fake},
		aline{Ph: "result", Kind: "fsync", Dir: 10, Upto: a.Seq, T: a.T + 2, Seq: fake})
	r = &AckedReport{}
	CheckAcked("h", inj, final, cf, r)
	if len(r.Anomalies) == 0 {
		t.Fatal("a durable create whose content was lost was not flagged")
	}
}

// a work dir with holder logs of an earlier run is refused (they would be
// checked against this run's volume: its dirs "missing", its losses
// "without a conflicting change")
func TestRunAckedRefusesUsedWorkDir(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "h0.jsonl"), []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := RunAcked(AckedConfig{Addr: "127.0.0.1:1", HTTP: "127.0.0.1:1", Vol: "x", Holders: 1, Dir: dir}); err == nil || !strings.Contains(err.Error(), "earlier run") {
		t.Fatalf("RunAcked on a used work dir: %v", err)
	}
}
